/**
 * Gusto API Gateway — Table Routes
 *
 * GET    /api/v1/tables            — List tables (outletId required)
 * POST   /api/v1/tables            — Create table
 * PUT    /api/v1/tables/:id        — Update table
 * DELETE /api/v1/tables/:id        — Delete table
 * PATCH  /api/v1/tables/:id/status — Update table status
 * PUT    /api/v1/tables/sections   — Rename a section, or move all its tables to another one
 * PUT    /api/v1/tables/layout     — Save an outlet's floor plan (positions, sizes, shapes)
 */

import type { FastifyInstance } from "fastify";
import { eq, and, inArray, isNotNull } from "drizzle-orm";
import {
  createDiningTableSchema,
  updateDiningTableSchema,
  updateTableStatusSchema,
  listTablesQuerySchema,
  saveTableLayoutSchema,
  renameTableSectionSchema,
} from "@gusto/api-contracts";
import * as cloudSchema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import { requireMinRole, getOrganizationId } from "../middleware/auth.js";
import { inBranch } from "../utils/branch-scope.js";
import { success, error } from "../utils/response.js";
import { publishSyncUpdate } from "../utils/sync-publisher.js";

export async function tableRoutes(fastify: FastifyInstance) {
  fastify.addHook("preHandler", fastify.authenticate);

  // ─── List Tables ───
  fastify.get("/api/v1/tables", async (request, reply) => {
    const orgId = getOrganizationId(request);
    const query = listTablesQuerySchema.parse(request.query);

    const outlet = await db.query.outlets.findFirst({
      where: and(
        eq(cloudSchema.outlets.id, query.outletId),
        eq(cloudSchema.outlets.organizationId, orgId), inBranch(request, cloudSchema.outlets.id)
      ),
    });

    if (!outlet) {
      return reply.status(404).send(error("Outlet not found"));
    }

    const conditions = [eq(cloudSchema.diningTables.outletId, query.outletId)];

    if (query.status) {
      conditions.push(eq(cloudSchema.diningTables.status, query.status));
    }

    const tables = await db.query.diningTables.findMany({
      where: and(...conditions),
      orderBy: (t, { asc }) => [asc(t.sortOrder), asc(t.name)],
    });

    // Check if any table currently has an active order in the cloud DB
    const activeOrders = await db
      .selectDistinct({ tableId: cloudSchema.orders.tableId })
      .from(cloudSchema.orders)
      .where(
        and(
          eq(cloudSchema.orders.outletId, query.outletId),
          isNotNull(cloudSchema.orders.tableId),
          inArray(cloudSchema.orders.status, ["DRAFT", "PLACED", "IN_PROGRESS", "READY", "SERVED"])
        )
      );

    const occupiedTableIds = new Set(
      activeOrders.map((o) => o.tableId).filter(Boolean) as string[]
    );

    const enrichedTables = tables.map((t) => ({
      ...t,
      status: occupiedTableIds.has(t.id) ? "OCCUPIED" : t.status,
    }));

    return reply.send(success(enrichedTables));
  });

  // ─── Create Table ───
  fastify.post(
    "/api/v1/tables",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const body = createDiningTableSchema.parse(request.body);

      const outlet = await db.query.outlets.findFirst({
        where: and(
          eq(cloudSchema.outlets.id, body.outletId),
          eq(cloudSchema.outlets.organizationId, orgId), inBranch(request, cloudSchema.outlets.id)
        ),
      });

      if (!outlet) {
        return reply.status(400).send(error("Outlet not found in your organization"));
      }

      const results = await db
        .insert(cloudSchema.diningTables)
        .values({
          outletId: body.outletId,
          name: body.name,
          capacity: body.capacity,
          section: body.section,
          sortOrder: body.sortOrder,
          width: body.width,
          height: body.height,
          shape: body.shape,
        })
        .returning();
      const table = results[0]!;

      await publishSyncUpdate(orgId, body.outletId, "TABLE_UPDATED");

      return reply.status(201).send(success(table, "Table created"));
    }
  );

  // ─── Save Floor Plan ───
  // One request for the whole outlet, so the editor saves every move at once
  // and the POS pulls the new map once.
  fastify.put(
    "/api/v1/tables/layout",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const body = saveTableLayoutSchema.parse(request.body);

      const outlet = await db.query.outlets.findFirst({
        where: and(
          eq(cloudSchema.outlets.id, body.outletId),
          eq(cloudSchema.outlets.organizationId, orgId), inBranch(request, cloudSchema.outlets.id)
        ),
      });

      if (!outlet) {
        return reply.status(404).send(error("Outlet not found"));
      }

      if (body.tables.length === 0) {
        return reply.send(success([], "Floor plan saved"));
      }

      const ids = body.tables.map((t) => t.id);
      const owned = await db.query.diningTables.findMany({
        where: and(
          eq(cloudSchema.diningTables.outletId, body.outletId),
          inArray(cloudSchema.diningTables.id, ids)
        ),
        columns: { id: true },
      });
      if (owned.length !== new Set(ids).size) {
        return reply.status(400).send(error("Some tables do not belong to this outlet"));
      }

      const updated = await db.transaction(async (tx) => {
        const rows = [];
        for (const t of body.tables) {
          const [row] = await tx
            .update(cloudSchema.diningTables)
            .set({ posX: t.posX, posY: t.posY, width: t.width, height: t.height, shape: t.shape })
            .where(eq(cloudSchema.diningTables.id, t.id))
            .returning();
          if (row) rows.push(row);
        }
        return rows;
      });

      await publishSyncUpdate(orgId, body.outletId, "TABLE_UPDATED");

      return reply.send(success(updated, "Floor plan saved"));
    }
  );

  // ─── Rename or Remove a Section ───
  // A section is only a name its tables carry. Changed for all of them at once,
  // so the tills never pull a room that is half renamed.
  fastify.put(
    "/api/v1/tables/sections",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const { outletId, from, to } = renameTableSectionSchema.parse(request.body);
      const { diningTables, outlets } = cloudSchema;

      const outlet = await db.query.outlets.findFirst({
        where: and(eq(outlets.id, outletId), eq(outlets.organizationId, orgId), inBranch(request, outlets.id)),
      });
      if (!outlet) {
        return reply.status(404).send(error("Outlet not found"));
      }

      const moved = await db.transaction(async (tx) => {
        // Locked, so two managers renaming at once do not split a section
        const tables = await tx
          .select({ id: diningTables.id, section: diningTables.section })
          .from(diningTables)
          .where(eq(diningTables.outletId, outletId))
          .orderBy(diningTables.id)
          .for("update");
        const isFrom = (section: string | null) => (section || null) === (from || null);
        const ids = tables.filter((t) => isFrom(t.section)).map((t) => t.id);
        if (ids.length === 0) return null;

        // "terrace" joins an existing "Terrace" instead of making a second one
        const others = tables.filter((t) => !isFrom(t.section)).map((t) => t.section || null);
        const target = others.find((s) => (s?.toLowerCase() ?? null) === (to?.toLowerCase() ?? null));
        const joins = target !== undefined;

        // The room keeps its layout under the new name. Joining another room,
        // the tables are placed in free space there.
        return tx
          .update(diningTables)
          .set({ section: joins ? target : to, ...(joins ? { posX: null, posY: null } : {}) })
          .where(inArray(diningTables.id, ids))
          .returning();
      });
      if (!moved) {
        return reply.status(404).send(error("This section no longer exists. Reload the page."));
      }

      await publishSyncUpdate(orgId, outletId, "TABLE_UPDATED");

      return reply.send(success(moved, "Section updated"));
    }
  );

  // ─── Update Table ───
  fastify.put(
    "/api/v1/tables/:id",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);
      const body = updateDiningTableSchema.parse(request.body);

      const table = await db.query.diningTables.findFirst({
        where: eq(cloudSchema.diningTables.id, id),
      });

      if (!table) {
        return reply.status(404).send(error("Table not found"));
      }

      const outlet = await db.query.outlets.findFirst({
        where: and(
          eq(cloudSchema.outlets.id, table.outletId),
          eq(cloudSchema.outlets.organizationId, orgId), inBranch(request, cloudSchema.outlets.id)
        ),
      });

      if (!outlet) {
        return reply.status(403).send(error("Access denied"));
      }

      // A table moved to another section keeps no position from the old room;
      // it is auto-placed in free space there until someone places it.
      const sectionChanged =
        body.section !== undefined && (body.section ?? null) !== (table.section ?? null);

      const results = await db
        .update(cloudSchema.diningTables)
        .set(sectionChanged ? { ...body, posX: null, posY: null } : body)
        .where(eq(cloudSchema.diningTables.id, id))
        .returning();
      const updated = results[0]!;

      await publishSyncUpdate(orgId, table.outletId, "TABLE_UPDATED");

      return reply.send(success(updated, "Table updated"));
    }
  );

  // ─── Delete Table ───
  fastify.delete(
    "/api/v1/tables/:id",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);

      const table = await db.query.diningTables.findFirst({
        where: eq(cloudSchema.diningTables.id, id),
      });

      if (!table) {
        return reply.status(404).send(error("Table not found"));
      }

      const outlet = await db.query.outlets.findFirst({
        where: and(
          eq(cloudSchema.outlets.id, table.outletId),
          eq(cloudSchema.outlets.organizationId, orgId), inBranch(request, cloudSchema.outlets.id)
        ),
      });

      if (!outlet) {
        return reply.status(403).send(error("Access denied"));
      }

      await db
        .delete(cloudSchema.diningTables)
        .where(eq(cloudSchema.diningTables.id, id));

      await publishSyncUpdate(orgId, table.outletId, "TABLE_UPDATED");

      return reply.send(success(null, "Table deleted"));
    }
  );

  // ─── Update Table Status ───
  fastify.patch("/api/v1/tables/:id/status", { preHandler: [requireMinRole("WAITER")] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const orgId = getOrganizationId(request);
    const body = updateTableStatusSchema.parse(request.body);

    const table = await db.query.diningTables.findFirst({
      where: eq(cloudSchema.diningTables.id, id),
    });

    if (!table) {
      return reply.status(404).send(error("Table not found"));
    }

    const outlet = await db.query.outlets.findFirst({
      where: and(
        eq(cloudSchema.outlets.id, table.outletId),
        eq(cloudSchema.outlets.organizationId, orgId), inBranch(request, cloudSchema.outlets.id)
      ),
    });

    if (!outlet) {
      return reply.status(403).send(error("Access denied"));
    }

    const results = await db
      .update(cloudSchema.diningTables)
      .set({ status: body.status })
      .where(eq(cloudSchema.diningTables.id, id))
      .returning();
    const updated = results[0]!;

    await publishSyncUpdate(orgId, table.outletId, "TABLE_UPDATED");

    return reply.send(success(updated, "Table status updated"));
  });
}
