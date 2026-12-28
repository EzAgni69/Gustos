/**
 * Gusto API Gateway — Outlet Routes
 *
 * GET    /api/v1/outlets     — List outlets (tenant-scoped, optional franchiseId filter)
 * POST   /api/v1/outlets     — Create outlet
 * GET    /api/v1/outlets/:id — Get outlet
 * PUT    /api/v1/outlets/:id — Update outlet
 * DELETE /api/v1/outlets/:id — Delete outlet (only one that was never used; close it with isActive=false otherwise)
 * POST   /api/v1/outlets/:id/pos-key — Issue this branch's own POS key (owner; shown once)
 * DELETE /api/v1/outlets/:id/pos-key — Withdraw it (owner)
 *
 * A branch user only ever sees their own branch.
 */

import type { FastifyInstance } from "fastify";
import { createHash, randomBytes } from "node:crypto";
import { eq, and, count, like, isNull, notInArray, sql } from "drizzle-orm";
import {
  createOutletSchema,
  updateOutletSchema,
  listOutletsQuerySchema,
} from "@gusto/api-contracts";
import { reconnectTills } from "../socket/cloud-events.js";
import * as cloudSchema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import { requireMinRole, getOrganizationId } from "../middleware/auth.js";
import { success, paginated, error } from "../utils/response.js";
import { publishSyncUpdate } from "../utils/sync-publisher.js";
import { inBranch, requireAllBranches } from "../utils/branch-scope.js";
import { forgetOutletPosKey } from "../utils/pos-auth.js";
import { copyMenu, type MenuCopySummary } from "../services/menu-copy.service.js";
import { HEAD_OFFICE_POS_ROLES } from "../utils/branch-staff.js";
import { userChanged } from "../plugins/auth.js";
import { isUniqueViolation } from "../utils/pg-errors.js";
import { HttpError } from "../utils/http-error.js";
import { lockFor, type Tx } from "../utils/locks.js";

type OutletRow = typeof cloudSchema.outlets.$inferSelect;

/** Never send the POS key hash to the browser. */
function formatOutlet<T extends OutletRow>(outlet: T) {
  const { posKeyHash, ...rest } = outlet;
  return { ...rest, hasPosKey: !!posKeyHash };
}

/** Next free "B<n>" prefix for a new branch. Hold the organization's branch lock. */
async function nextBillPrefix(tx: Tx, orgId: string): Promise<string> {
  const rows = await tx
    .select({ prefix: cloudSchema.outlets.billPrefix })
    .from(cloudSchema.outlets)
    .where(and(eq(cloudSchema.outlets.organizationId, orgId), like(cloudSchema.outlets.billPrefix, "B%")));
  const used = new Set(rows.map((r) => r.prefix));
  let n = 1;
  while (used.has(`B${n}`)) n++;
  return `B${n}`;
}

/**
 * What a branch has done that must not disappear with it. Deleting a branch
 * deletes everything that belongs to it, so only an unused one may go.
 */
async function branchHistory(tx: Tx, outletId: string): Promise<string | null> {
  const records = [
    ["orders", cloudSchema.orders],
    ["online orders", cloudSchema.onlineOrders],
    ["stock movements", cloudSchema.stockTransactions],
    ["purchase orders", cloudSchema.purchaseOrders],
    ["goods received", cloudSchema.goodsReceivedNotes],
    ["salaries", cloudSchema.payrolls],
    ["attendance", cloudSchema.attendances],
    ["deletion requests", cloudSchema.deletionRequests],
  ] as const;
  for (const [label, table] of records) {
    const found = await tx.select({ one: sql`1` }).from(table).where(eq(table.outletId, outletId)).limit(1);
    if (found.length > 0) return label;
  }
  return null;
}

const isOwnerRole = (role: string) => role === "OWNER" || role === "SUPER_ADMIN";

export async function outletRoutes(fastify: FastifyInstance) {
  fastify.addHook("preHandler", fastify.authenticate);

  // ─── List Outlets ───
  fastify.get("/api/v1/outlets", async (request, reply) => {
    const orgId = getOrganizationId(request);
    const query = listOutletsQuerySchema.parse(request.query);

    const conditions = [eq(cloudSchema.outlets.organizationId, orgId), inBranch(request, cloudSchema.outlets.id)];

    if (query.franchiseId) {
      conditions.push(eq(cloudSchema.outlets.franchiseId, query.franchiseId));
    }
    if (query.isActive !== undefined) {
      conditions.push(eq(cloudSchema.outlets.isActive, query.isActive));
    }

    const where = and(...conditions);

    const [outlets, totalResult] = await Promise.all([
      db.query.outlets.findMany({
        where,
        limit: query.limit,
        offset: (query.page - 1) * query.limit,
        orderBy: (o, { asc }) => [asc(o.name), asc(o.id)],
      }),
      db.select({ count: count() }).from(cloudSchema.outlets).where(where),
    ]);

    const total = totalResult[0]?.count ?? 0;
    return reply.send(paginated(outlets.map(formatOutlet), total, query.page, query.limit));
  });

  // ─── Create Outlet ───
  fastify.post(
    "/api/v1/outlets",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      if (requireAllBranches(request, reply)) return;
      const orgId = getOrganizationId(request);
      const body = createOutletSchema.parse(request.body);

      // Verify franchise belongs to this org
      const franchise = await db.query.franchises.findFirst({
        where: and(
          eq(cloudSchema.franchises.id, body.franchiseId),
          eq(cloudSchema.franchises.organizationId, orgId)
        ),
      });

      if (!franchise) {
        return reply.status(400).send(error("Franchise not found in your organization"));
      }

      if (body.copyMenuFromOutletId) {
        const source = await db.query.outlets.findFirst({
          where: and(
            eq(cloudSchema.outlets.id, body.copyMenuFromOutletId),
            eq(cloudSchema.outlets.organizationId, orgId)
          ),
        });
        if (!source) {
          return reply.status(400).send(error("The branch to copy the menu from is not in your organization"));
        }
      }

      let outlet: OutletRow;
      let menuCopied: MenuCopySummary | null = null;
      let staffAssigned: string[] = [];
      let firstBranchId: string | null = null;
      try {
        // The branch and its copied menu are created together or not at all
        outlet = await db.transaction(async (tx) => {
          // One new branch at a time per organization: the next free bill prefix
          // and "is this the second branch?" both depend on the others
          await lockFor(tx, "branches", orgId);
          const billPrefix = body.billPrefix ?? (await nextBillPrefix(tx, orgId));
          const [created] = await tx
            .insert(cloudSchema.outlets)
            .values({
              franchiseId: body.franchiseId,
              organizationId: orgId,
              name: body.name,
              address: body.address,
              phone: body.phone,
              gstNumber: body.gstNumber,
              fssaiLicenseNo: body.fssaiLicenseNo || null,
              billPrefix,
            })
            .returning();
          if (body.copyMenuFromOutletId) {
            menuCopied = await copyMenu(tx, body.copyMenuFromOutletId, created!.id);
          }
          // Going from one branch to two: floor staff with no branch have only
          // ever worked at the first one. Assign them to it, or the POS sync
          // (which now sends a branch only its own floor staff) would lock them out.
          const branches = await tx
            .select({ id: cloudSchema.outlets.id })
            .from(cloudSchema.outlets)
            .where(eq(cloudSchema.outlets.organizationId, orgId));
          if (branches.length === 2) {
            const first = branches.find((b) => b.id !== created!.id)!;
            const moved = await tx
              .update(cloudSchema.users)
              .set({ outletId: first.id, updatedAt: new Date() })
              .where(
                and(
                  eq(cloudSchema.users.organizationId, orgId),
                  isNull(cloudSchema.users.outletId),
                  notInArray(cloudSchema.users.role, [...HEAD_OFFICE_POS_ROLES])
                )
              )
              .returning({ id: cloudSchema.users.id });
            staffAssigned = moved.map((u) => u.id);
            firstBranchId = first.id;
          }
          return created!;
        });
        for (const id of staffAssigned) await userChanged(id);
        if (firstBranchId && staffAssigned.length > 0) await publishSyncUpdate(orgId, firstBranchId, "USER_UPDATED");
      } catch (err) {
        if (isUniqueViolation(err)) return reply.status(409).send(error("Another branch already uses this bill prefix"));
        throw err;
      }

      return reply
        .status(201)
        .send(success({ ...formatOutlet(outlet), menuCopied, staffAssignedToFirstBranch: staffAssigned.length }, "Outlet created"));
    }
  );

  // ─── Get Outlet ───
  fastify.get("/api/v1/outlets/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const orgId = getOrganizationId(request);

    const outlet = await db.query.outlets.findFirst({
      where: and(
        eq(cloudSchema.outlets.id, id),
        eq(cloudSchema.outlets.organizationId, orgId),
        inBranch(request, cloudSchema.outlets.id)
      ),
      with: {
        franchise: true,
        menuCategories: true,
        diningTables: true,
      },
    });

    if (!outlet) {
      return reply.status(404).send(error("Outlet not found"));
    }

    return reply.send(success(formatOutlet(outlet)));
  });

  // ─── Update Outlet ───
  fastify.put(
    "/api/v1/outlets/:id",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);
      const body = updateOutletSchema.parse(request.body);

      // Only the owner may lock or unlock a branch's deletions — a branch
      // manager must not be able to switch off the check on their own branch.
      if (body.requireDeletionApproval !== undefined && request.user.role !== "OWNER" && request.user.role !== "SUPER_ADMIN") {
        return reply.status(403).send(error("Only the owner can change deletion approval for a branch"));
      }
      // Bill numbers must stay unique across branches; a branch can't rename its own series
      if (body.billPrefix !== undefined && requireAllBranches(request, reply)) return;

      // Closing or reopening a branch is not the branch's own decision
      if (body.isActive !== undefined && requireAllBranches(request, reply)) return;

      let results: OutletRow[];
      try {
        results = await db
          .update(cloudSchema.outlets)
          .set({ ...body, updatedAt: new Date() })
          .where(
            and(
              eq(cloudSchema.outlets.id, id),
              eq(cloudSchema.outlets.organizationId, orgId),
              inBranch(request, cloudSchema.outlets.id)
            )
          )
          .returning();
      } catch (err) {
        if (isUniqueViolation(err)) return reply.status(409).send(error("Another branch already uses this bill prefix"));
        throw err;
      }

      const updated = results[0];
      if (!updated) {
        return reply.status(404).send(error("Outlet not found"));
      }

      await publishSyncUpdate(orgId, id, "CONFIG_UPDATED");

      return reply.send(success(formatOutlet(updated), "Outlet updated"));
    }
  );

  // ─── Delete Outlet ───
  fastify.delete(
    "/api/v1/outlets/:id",
    { preHandler: [requireMinRole("OWNER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);

      await db.transaction(async (tx) => {
        await lockFor(tx, "branches", orgId);
        // Locked, so no order or staff member can be added while we look
        const [outlet] = await tx
          .select({ id: cloudSchema.outlets.id, name: cloudSchema.outlets.name })
          .from(cloudSchema.outlets)
          .where(and(eq(cloudSchema.outlets.id, id), eq(cloudSchema.outlets.organizationId, orgId)))
          .for("update");
        if (!outlet) throw new HttpError(404, "Outlet not found");

        const history = await branchHistory(tx, id);
        if (history) {
          throw new HttpError(409, `${outlet.name} has ${history} on record, which would be lost. Deactivate the branch instead: it keeps its history and takes no new orders.`);
        }
        // Someone without a branch counts as head office and sees every branch
        const staff = await tx.$count(cloudSchema.users, eq(cloudSchema.users.outletId, id));
        if (staff > 0) {
          throw new HttpError(409, `${staff} staff ${staff === 1 ? "member belongs" : "members belong"} to ${outlet.name}. Move them to another branch first, or deactivate the branch.`);
        }
        await tx.delete(cloudSchema.outlets).where(eq(cloudSchema.outlets.id, id));
      });
      forgetOutletPosKey(id);
      reconnectTills(id);

      return reply.send(success(null, "Outlet deleted"));
    }
  );

  // ─── Branch POS key ───
  // The key is shown once; only its SHA-256 is stored. Once a branch has its
  // own key, the shared POS_API_KEY no longer works for that branch.
  fastify.post(
    "/api/v1/outlets/:id/pos-key",
    { preHandler: [requireMinRole("OWNER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);
      if (!isOwnerRole(request.user.role)) return reply.status(403).send(error("Only the owner can issue POS keys"));

      const key = `gpk_${randomBytes(32).toString("hex")}`;
      const [updated] = await db
        .update(cloudSchema.outlets)
        .set({
          posKeyHash: createHash("sha256").update(key).digest("hex"),
          posKeyCreatedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(cloudSchema.outlets.id, id), eq(cloudSchema.outlets.organizationId, orgId)))
        .returning({ id: cloudSchema.outlets.id, name: cloudSchema.outlets.name });
      if (!updated) return reply.status(404).send(error("Outlet not found"));
      forgetOutletPosKey(updated.id);
      reconnectTills(updated.id);

      return reply.send(
        success(
          { outletId: updated.id, outletName: updated.name, posApiKey: key },
          "New POS key issued. Put it in this branch's POS .env as POS_API_KEY — the old key stops working now."
        )
      );
    }
  );

  fastify.delete(
    "/api/v1/outlets/:id/pos-key",
    { preHandler: [requireMinRole("OWNER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);
      if (!isOwnerRole(request.user.role)) return reply.status(403).send(error("Only the owner can withdraw POS keys"));

      const [updated] = await db
        .update(cloudSchema.outlets)
        .set({ posKeyHash: null, posKeyCreatedAt: null, updatedAt: new Date() })
        .where(and(eq(cloudSchema.outlets.id, id), eq(cloudSchema.outlets.organizationId, orgId)))
        .returning({ id: cloudSchema.outlets.id });
      if (!updated) return reply.status(404).send(error("Outlet not found"));
      forgetOutletPosKey(updated.id);
      reconnectTills(updated.id);

      return reply.send(success(null, "Branch POS key withdrawn"));
    }
  );
}
