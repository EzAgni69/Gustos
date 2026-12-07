/**
 * Gusto API Gateway — Menu Add-on Routes
 *
 * An add-on group ("Regular Veg Add-ons", "Cheese Upgrades", ...) holds the
 * options a captain or cashier can add to an item, and is offered on every item
 * in its categories plus any individually linked items. Changes reach POS
 * terminals and captain apps through the normal menu sync (MENU_UPDATED).
 *
 *   GET    /api/v1/menu/addon-groups?outletId=  — List groups with their options
 *   POST   /api/v1/menu/addon-groups            — Create a group (with options)
 *   PUT    /api/v1/menu/addon-groups/:id        — Update a group; `options` replaces the list
 *   DELETE /api/v1/menu/addon-groups/:id        — Delete a group and its options
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { eq, and, inArray } from "drizzle-orm";
import {
  createAddOnGroupSchema,
  updateAddOnGroupSchema,
  listMenuCategoriesQuerySchema,
  type AddOnOptionInput,
} from "@gusto/api-contracts";
import * as cloudSchema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import { requireMinRole, getOrganizationId } from "../middleware/auth.js";
import { inBranch } from "../utils/branch-scope.js";
import { success, error } from "../utils/response.js";
import { publishSyncUpdate } from "../utils/sync-publisher.js";
import { loadAddOnGroups, replaceAddOnOptions } from "../services/addon.service.js";

function assertUniqueOptionNames(options: AddOnOptionInput[]): string | null {
  const seen = new Set<string>();
  for (const o of options) {
    const key = o.name.trim().toLowerCase();
    if (seen.has(key)) return `Add-on "${o.name.trim()}" is listed twice in this group`;
    seen.add(key);
  }
  return null;
}

async function findOutlet(request: FastifyRequest, outletId: string) {
  const orgId = getOrganizationId(request);
  return db.query.outlets.findFirst({
    where: and(
      eq(cloudSchema.outlets.id, outletId),
      eq(cloudSchema.outlets.organizationId, orgId),
      inBranch(request, cloudSchema.outlets.id)
    ),
  });
}

/** Rejects category / item ids that are not on this outlet's menu. */
async function checkLinks(outletId: string, categoryIds: string[] | undefined, menuItemIds: string[] | undefined): Promise<string | null> {
  const cats = [...new Set(categoryIds ?? [])];
  if (cats.length > 0) {
    const found = await db
      .select({ id: cloudSchema.menuCategories.id })
      .from(cloudSchema.menuCategories)
      .where(and(eq(cloudSchema.menuCategories.outletId, outletId), inArray(cloudSchema.menuCategories.id, cats)));
    if (found.length !== cats.length) return "One or more categories are not on this outlet's menu";
  }
  const items = [...new Set(menuItemIds ?? [])];
  if (items.length > 0) {
    const found = await db
      .select({ id: cloudSchema.menuItems.id })
      .from(cloudSchema.menuItems)
      .where(and(eq(cloudSchema.menuItems.outletId, outletId), inArray(cloudSchema.menuItems.id, items)));
    if (found.length !== items.length) return "One or more items are not on this outlet's menu";
  }
  return null;
}

export async function addOnRoutes(fastify: FastifyInstance) {
  fastify.addHook("preHandler", fastify.authenticate);

  // ─── List ───
  fastify.get("/api/v1/menu/addon-groups", async (request, reply) => {
    const query = listMenuCategoriesQuerySchema.parse(request.query);
    const outlet = await findOutlet(request, query.outletId);
    if (!outlet) return reply.status(404).send(error("Outlet not found"));
    return reply.send(success(await loadAddOnGroups(query.outletId)));
  });

  // ─── Create ───
  fastify.post(
    "/api/v1/menu/addon-groups",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const body = createAddOnGroupSchema.parse(request.body);

      const outlet = await findOutlet(request, body.outletId);
      if (!outlet) return reply.status(400).send(error("Outlet not found in your organization"));

      const problem = assertUniqueOptionNames(body.options) ?? (await checkLinks(body.outletId, body.categoryIds, body.menuItemIds));
      if (problem) return reply.status(400).send(error(problem));

      const groupId = await db.transaction(async (tx) => {
        const [group] = await tx
          .insert(cloudSchema.addOnGroups)
          .values({
            outletId: body.outletId,
            name: body.name.trim(),
            categoryIds: JSON.stringify([...new Set(body.categoryIds)]),
            menuItemIds: JSON.stringify([...new Set(body.menuItemIds)]),
            variantNames: JSON.stringify([...new Set(body.variantNames)]),
            maxSelections: body.maxSelections,
            sortOrder: body.sortOrder,
            isActive: body.isActive,
          })
          .returning({ id: cloudSchema.addOnGroups.id });
        await replaceAddOnOptions(tx, group!.id, body.options);
        return group!.id;
      });

      await publishSyncUpdate(orgId, body.outletId, "MENU_UPDATED");
      const created = (await loadAddOnGroups(body.outletId)).find((g) => g.id === groupId);
      return reply.status(201).send(success(created, "Add-on group created"));
    }
  );

  // ─── Update ───
  fastify.put(
    "/api/v1/menu/addon-groups/:id",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);
      const body = updateAddOnGroupSchema.parse(request.body);

      const group = await db.query.addOnGroups.findFirst({ where: eq(cloudSchema.addOnGroups.id, id) });
      if (!group) return reply.status(404).send(error("Add-on group not found"));
      const outlet = await findOutlet(request, group.outletId);
      if (!outlet) return reply.status(403).send(error("Access denied"));

      const problem =
        (body.options ? assertUniqueOptionNames(body.options) : null) ??
        (await checkLinks(group.outletId, body.categoryIds, body.menuItemIds));
      if (problem) return reply.status(400).send(error(problem));

      await db.transaction(async (tx) => {
        const set: Partial<typeof cloudSchema.addOnGroups.$inferInsert> = { updatedAt: new Date() };
        if (body.name !== undefined) set.name = body.name.trim();
        if (body.categoryIds !== undefined) set.categoryIds = JSON.stringify([...new Set(body.categoryIds)]);
        if (body.menuItemIds !== undefined) set.menuItemIds = JSON.stringify([...new Set(body.menuItemIds)]);
        if (body.variantNames !== undefined) set.variantNames = JSON.stringify([...new Set(body.variantNames)]);
        if (body.maxSelections !== undefined) set.maxSelections = body.maxSelections;
        if (body.sortOrder !== undefined) set.sortOrder = body.sortOrder;
        if (body.isActive !== undefined) set.isActive = body.isActive;
        await tx.update(cloudSchema.addOnGroups).set(set).where(eq(cloudSchema.addOnGroups.id, id));
        if (body.options) await replaceAddOnOptions(tx, id, body.options);
      });

      await publishSyncUpdate(orgId, group.outletId, "MENU_UPDATED");
      const updated = (await loadAddOnGroups(group.outletId)).find((g) => g.id === id);
      return reply.send(success(updated, "Add-on group updated"));
    }
  );

  // ─── Delete ───
  fastify.delete(
    "/api/v1/menu/addon-groups/:id",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);

      const group = await db.query.addOnGroups.findFirst({ where: eq(cloudSchema.addOnGroups.id, id) });
      if (!group) return reply.status(404).send(error("Add-on group not found"));
      const outlet = await findOutlet(request, group.outletId);
      if (!outlet) return reply.status(403).send(error("Access denied"));

      // Options go with the group (ON DELETE CASCADE)
      await db.delete(cloudSchema.addOnGroups).where(eq(cloudSchema.addOnGroups.id, id));

      await publishSyncUpdate(orgId, group.outletId, "MENU_UPDATED");
      return reply.send(success(null, "Add-on group deleted"));
    }
  );
}
