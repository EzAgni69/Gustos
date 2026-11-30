/**
 * Gusto API Gateway — Inventory Routes
 *
 * Inventory items are one catalogue per organization (name, unit, cost — what
 * recipes use). Each branch keeps its own stock of them.
 *
 * GET    /api/v1/inventory           — List items with stock (?outletId= one branch, or all branches with a per-branch breakdown)
 * POST   /api/v1/inventory           — Create item (opening stock goes to body.outletId)
 * GET    /api/v1/inventory/:id       — Get item (?outletId=)
 * PUT    /api/v1/inventory/:id       — Update item; currentStock / minimumStock need body.outletId
 * DELETE /api/v1/inventory/:id       — Delete item (owner / head office)
 * POST   /api/v1/inventory/transfer  — Move stock from one branch to another
 *
 * A branch user only sees and changes their own branch's stock (their
 * `outletId` is filled in for them), and may send stock to another branch
 * but never take it from one.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { eq, and, count, ilike, inArray, sql } from "drizzle-orm";
import {
  createInventoryItemSchema,
  updateInventoryItemSchema,
  listInventoryQuerySchema,
  stockTransferSchema,
} from "@gusto/api-contracts";
import * as cloudSchema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import { getOrganizationId, requireMinRole } from "../middleware/auth.js";
import { success, paginated, error } from "../utils/response.js";
import { branchScope, requireAllBranches } from "../utils/branch-scope.js";
import { branchBalance, moveStock, setMinimumStock } from "../utils/stock.js";

type ItemRow = typeof cloudSchema.inventoryItems.$inferSelect;

const isBranchId = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

async function outletInOrg(orgId: string, outletId: string) {
  return db.query.outlets.findFirst({
    where: and(eq(cloudSchema.outlets.id, outletId), eq(cloudSchema.outlets.organizationId, orgId)),
    columns: { id: true, name: true },
  });
}

/**
 * Attach stock to catalogue items: one branch's numbers, or the total over
 * all branches plus a per-branch breakdown.
 */
async function withStock(orgId: string, items: ItemRow[], outletId: string | null) {
  const ids = items.map((i) => i.id);
  const rows = ids.length
    ? await db
        .select({
          inventoryItemId: cloudSchema.outletStock.inventoryItemId,
          outletId: cloudSchema.outletStock.outletId,
          outletName: cloudSchema.outlets.name,
          currentStock: cloudSchema.outletStock.currentStock,
          minimumStock: cloudSchema.outletStock.minimumStock,
        })
        .from(cloudSchema.outletStock)
        .innerJoin(cloudSchema.outlets, eq(cloudSchema.outlets.id, cloudSchema.outletStock.outletId))
        .where(
          and(
            eq(cloudSchema.outletStock.organizationId, orgId),
            inArray(cloudSchema.outletStock.inventoryItemId, ids),
            outletId ? eq(cloudSchema.outletStock.outletId, outletId) : undefined
          )
        )
    : [];

  return items.map((item) => {
    const mine = rows.filter((r) => r.inventoryItemId === item.id);
    const base = {
      id: item.id,
      organizationId: item.organizationId,
      name: item.name,
      unit: item.unit,
      costPerUnit: Number(item.costPerUnit),
      expiryDate: item.expiryDate,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
    if (outletId) {
      const row = mine[0];
      return {
        ...base,
        outletId,
        currentStock: Number(row?.currentStock ?? 0),
        // a branch that never held the item uses the catalogue's reorder level
        minimumStock: Number(row?.minimumStock ?? item.minimumStock),
      };
    }
    const byOutlet = mine
      .map((r) => ({
        outletId: r.outletId,
        outletName: r.outletName,
        currentStock: Number(r.currentStock),
        minimumStock: Number(r.minimumStock),
      }))
      .sort((a, b) => a.outletName.localeCompare(b.outletName));
    return {
      ...base,
      outletId: null,
      currentStock: byOutlet.reduce((sum, r) => sum + r.currentStock, 0),
      minimumStock: byOutlet.reduce((sum, r) => sum + r.minimumStock, 0),
      byOutlet,
    };
  });
}

function queryOutlet(request: FastifyRequest): string | null {
  const { outletId } = (request.query ?? {}) as { outletId?: string };
  return isBranchId(outletId) ? outletId : null;
}

export async function inventoryRoutes(fastify: FastifyInstance) {
  fastify.addHook("preHandler", fastify.authenticate);

  // ─── List Inventory ───
  fastify.get("/api/v1/inventory", { preHandler: [requireMinRole("MANAGER")] }, async (request, reply) => {
    const orgId = getOrganizationId(request);
    const query = listInventoryQuerySchema.parse(request.query);
    const outletId = isBranchId(query.outletId) ? query.outletId : null;
    if (outletId && !(await outletInOrg(orgId, outletId))) return reply.status(404).send(error("Outlet not found"));

    const conditions = [eq(cloudSchema.inventoryItems.organizationId, orgId)];
    if (query.search) conditions.push(ilike(cloudSchema.inventoryItems.name, `%${query.search}%`));
    const where = and(...conditions);

    const [items, totalResult] = await Promise.all([
      db.query.inventoryItems.findMany({
        where,
        limit: query.limit,
        offset: (query.page - 1) * query.limit,
        orderBy: (i, { asc }) => [asc(i.name)],
      }),
      db.select({ count: count() }).from(cloudSchema.inventoryItems).where(where),
    ]);

    const total = totalResult[0]?.count ?? 0;
    return reply.send(paginated(await withStock(orgId, items, outletId), total, query.page, query.limit));
  });

  // ─── Create Inventory Item ───
  fastify.post("/api/v1/inventory", { preHandler: [requireMinRole("MANAGER")] }, async (request, reply) => {
    const orgId = getOrganizationId(request);
    const parsed = createInventoryItemSchema.parse(request.body);
    // A branch user's stock is always their own branch's
    const body = { ...parsed, outletId: parsed.outletId ?? branchScope(request) ?? undefined };

    if (body.currentStock !== 0 && !body.outletId) {
      return reply.status(400).send(error("Choose the branch that holds the opening stock"));
    }
    if (body.outletId && !(await outletInOrg(orgId, body.outletId))) {
      return reply.status(400).send(error("Outlet not found in your organization"));
    }

    const item = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(cloudSchema.inventoryItems)
        .values({
          organizationId: orgId,
          name: body.name,
          unit: body.unit,
          // catalogue reorder level: the default for branches that start stocking it
          minimumStock: body.minimumStock.toString(),
          costPerUnit: body.costPerUnit.toString(),
          expiryDate: body.expiryDate || null,
        })
        .returning();
      if (body.outletId) {
        await setMinimumStock(tx, orgId, body.outletId, created!.id, body.minimumStock);
        if (body.currentStock !== 0) {
          await moveStock(tx, {
            organizationId: orgId,
            outletId: body.outletId,
            inventoryItemId: created!.id,
            delta: body.currentStock,
            type: body.currentStock > 0 ? "MANUAL_ADD" : "MANUAL_REMOVE",
            notes: "Opening stock",
          });
        }
      }
      return created!;
    });

    const [formatted] = await withStock(orgId, [item], body.outletId ?? null);
    return reply.status(201).send(success(formatted, "Inventory item created"));
  });

  // ─── Stock transfer between branches ───
  fastify.post("/api/v1/inventory/transfer", { preHandler: [requireMinRole("MANAGER")] }, async (request, reply) => {
    const orgId = getOrganizationId(request);
    const body = stockTransferSchema.parse(request.body);

    const [from, to, item] = await Promise.all([
      outletInOrg(orgId, body.fromOutletId),
      outletInOrg(orgId, body.toOutletId),
      db.query.inventoryItems.findFirst({
        where: and(eq(cloudSchema.inventoryItems.id, body.inventoryItemId), eq(cloudSchema.inventoryItems.organizationId, orgId)),
      }),
    ]);
    if (!from || !to) return reply.status(400).send(error("Outlet not found in your organization"));
    if (!item) return reply.status(404).send(error("Inventory item not found"));

    const qty = Math.round(body.quantity * 1000) / 1000;
    const note = body.notes?.trim() ? ` — ${body.notes.trim()}` : "";
    try {
      const result = await db.transaction(async (tx) => {
        // Lock the sending branch's row so two transfers cannot overdraw it
        await tx.execute(
          sql`select 1 from ${cloudSchema.outletStock} where ${cloudSchema.outletStock.outletId} = ${from.id} and ${cloudSchema.outletStock.inventoryItemId} = ${item.id} for update`
        );
        const available = await branchBalance(tx, from.id, item.id);
        if (available + 0.0005 < qty) {
          throw Object.assign(new Error(`${from.name} only has ${available} ${item.unit} of ${item.name}`), { statusCode: 400 });
        }
        const out = await moveStock(tx, {
          organizationId: orgId,
          outletId: from.id,
          inventoryItemId: item.id,
          delta: -qty,
          type: "MANUAL_REMOVE",
          notes: `Transfer to ${to.name}${note}`,
        });
        const into = await moveStock(tx, {
          organizationId: orgId,
          outletId: to.id,
          inventoryItemId: item.id,
          delta: qty,
          type: "MANUAL_ADD",
          notes: `Transfer from ${from.name}${note}`,
        });
        return { from: out.currentStock, to: into.currentStock };
      });
      return reply.send(
        success(
          {
            inventoryItemId: item.id,
            quantity: qty,
            from: { outletId: from.id, outletName: from.name, currentStock: result.from },
            to: { outletId: to.id, outletName: to.name, currentStock: result.to },
          },
          `Moved ${qty} ${item.unit} of ${item.name} from ${from.name} to ${to.name}`
        )
      );
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status && status < 500) return reply.status(status).send(error((err as Error).message));
      throw err;
    }
  });

  // ─── Get Inventory Item ───
  fastify.get("/api/v1/inventory/:id", { preHandler: [requireMinRole("MANAGER")] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const orgId = getOrganizationId(request);

    const item = await db.query.inventoryItems.findFirst({
      where: and(eq(cloudSchema.inventoryItems.id, id), eq(cloudSchema.inventoryItems.organizationId, orgId)),
    });
    if (!item) return reply.status(404).send(error("Inventory item not found"));

    const [formatted] = await withStock(orgId, [item], queryOutlet(request));
    return reply.send(success(formatted));
  });

  // ─── Update Inventory Item ───
  fastify.put("/api/v1/inventory/:id", { preHandler: [requireMinRole("MANAGER")] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const orgId = getOrganizationId(request);
    const parsed = updateInventoryItemSchema.parse(request.body);
    const body = { ...parsed, outletId: parsed.outletId ?? branchScope(request) ?? undefined };

    const existing = await db.query.inventoryItems.findFirst({
      where: and(eq(cloudSchema.inventoryItems.id, id), eq(cloudSchema.inventoryItems.organizationId, orgId)),
    });
    if (!existing) return reply.status(404).send(error("Inventory item not found"));

    const changesStock = body.currentStock !== undefined || body.minimumStock !== undefined;
    if (changesStock && !body.outletId) {
      return reply.status(400).send(error("Choose the branch whose stock you are changing"));
    }
    if (body.outletId && !(await outletInOrg(orgId, body.outletId))) {
      return reply.status(400).send(error("Outlet not found in your organization"));
    }
    // The catalogue is shared by every branch, so only the owner / head office renames or re-prices it
    const changesCatalogue =
      body.name !== undefined || body.unit !== undefined || body.costPerUnit !== undefined || body.expiryDate !== undefined;
    if (changesCatalogue && requireAllBranches(request, reply)) return;

    await db.transaction(async (tx) => {
      if (changesCatalogue) {
        const updateData: Partial<typeof cloudSchema.inventoryItems.$inferInsert> = { updatedAt: new Date() };
        if (body.name !== undefined) updateData.name = body.name;
        if (body.unit !== undefined) updateData.unit = body.unit;
        if (body.costPerUnit !== undefined) updateData.costPerUnit = body.costPerUnit.toString();
        if (body.expiryDate !== undefined) updateData.expiryDate = body.expiryDate || null;
        await tx.update(cloudSchema.inventoryItems).set(updateData).where(eq(cloudSchema.inventoryItems.id, id));
      }
      if (body.outletId && body.minimumStock !== undefined) {
        await setMinimumStock(tx, orgId, body.outletId, id, body.minimumStock);
      }
      if (body.outletId && body.currentStock !== undefined) {
        // A stock count: book the difference so the history adds up
        await tx.execute(
          sql`select 1 from ${cloudSchema.outletStock} where ${cloudSchema.outletStock.outletId} = ${body.outletId} and ${cloudSchema.outletStock.inventoryItemId} = ${id} for update`
        );
        const before = await branchBalance(tx, body.outletId, id);
        const delta = Math.round((body.currentStock - before) * 1000) / 1000;
        if (delta !== 0) {
          await moveStock(tx, {
            organizationId: orgId,
            outletId: body.outletId,
            inventoryItemId: id,
            delta,
            type: "ADJUSTMENT",
            notes: `Stock count: ${before} → ${body.currentStock} ${existing.unit}`,
          });
        }
      }
    });

    const updated = await db.query.inventoryItems.findFirst({ where: eq(cloudSchema.inventoryItems.id, id) });
    const [formatted] = await withStock(orgId, [updated!], body.outletId ?? queryOutlet(request));
    return reply.send(success(formatted, "Inventory item updated"));
  });

  // ─── Delete Inventory Item ───
  fastify.delete("/api/v1/inventory/:id", { preHandler: [requireMinRole("MANAGER")] }, async (request, reply) => {
    // Removing a catalogue item removes it (and its stock) from every branch
    if (requireAllBranches(request, reply)) return;
    const { id } = request.params as { id: string };
    const orgId = getOrganizationId(request);

    const results = await db
      .delete(cloudSchema.inventoryItems)
      .where(and(eq(cloudSchema.inventoryItems.id, id), eq(cloudSchema.inventoryItems.organizationId, orgId)))
      .returning();

    if (results.length === 0) return reply.status(404).send(error("Inventory item not found"));
    return reply.send(success(null, "Inventory item deleted"));
  });
}
