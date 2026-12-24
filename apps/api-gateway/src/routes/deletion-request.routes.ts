/**
 * Gusto API Gateway — Deletion approvals (branch → main branch)
 *
 * A branch whose outlet has `requireDeletionApproval` cannot cancel fired
 * orders, void fired items / KOTs or void paid bills on its own. Its POS files
 * a request (DELETION_REQUESTED, stored by the sync worker); the owner decides
 * here, and the decision is sent to the POS as a DELETION_DECISION command.
 *
 * GET  /api/v1/deletion-requests               — list (?status=&outletId=&page=&limit=)  MANAGER+
 * GET  /api/v1/deletion-requests/summary       — { pending, unauthorized }               MANAGER+
 * POST /api/v1/deletion-requests/:id/approve   — approve  { note? }                       OWNER
 * POST /api/v1/deletion-requests/:id/reject    — reject   { note? }                       OWNER
 *
 * UNAUTHORIZED rows are removals the cloud refused because nobody approved
 * them. Approving one accepts the removal (the POS re-sends the order);
 * rejecting it keeps the sale in the ERP.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, count, desc, eq, inArray } from "drizzle-orm";
import {
  listDeletionRequestsQuerySchema,
  decideDeletionRequestSchema,
  type DeletionRequest,
} from "@gusto/api-contracts";
import * as schema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import { getOrganizationId, requireMinRole, requireRole } from "../middleware/auth.js";
import { success, paginated, error } from "../utils/response.js";
import { publishSyncUpdate } from "../utils/sync-publisher.js";
import { ORDER_COMMAND_EVENT } from "../utils/order-commands.js";
import { inBranch } from "../utils/branch-scope.js";
import type { Tx } from "../utils/locks.js";

type Row = typeof schema.deletionRequests.$inferSelect;

function format(row: Row, outletName: string | null): DeletionRequest {
  return {
    id: row.id,
    outletId: row.outletId,
    outletName,
    orderId: row.orderId,
    orderNumber: row.orderNumber,
    action: row.action as DeletionRequest["action"],
    targetLabel: row.targetLabel,
    quantity: row.quantity,
    amount: Number(row.amount),
    paymentMode: row.paymentMode,
    reason: row.reason,
    requestedByName: row.requestedByName,
    requestedByRole: row.requestedByRole,
    requestedAt: row.requestedAt.toISOString(),
    status: row.status as DeletionRequest["status"],
    decidedByName: row.decidedByName,
    decisionNote: row.decisionNote,
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
    executionStatus: (row.executionStatus as DeletionRequest["executionStatus"]) ?? null,
    executionMessage: row.executionMessage,
  };
}

async function deciderName(request: FastifyRequest): Promise<string> {
  const user = await db.query.users.findFirst({
    where: eq(schema.users.id, request.user.id),
    columns: { name: true },
  });
  return user?.name ?? request.user.email ?? "Owner";
}

/** Queue the decision for the branch's POS (in the transaction that records it). */
async function queueDecision(tx: Pick<Tx, "insert">, row: Row, decision: "APPROVED" | "REJECTED", note: string | null, decidedByName: string) {
  await tx.insert(schema.syncQueue).values({
    outletId: row.outletId,
    eventType: "DELETION_DECISION",
    payload: JSON.stringify({
      requestId: row.localRequestId,
      orderId: row.orderId,
      orderNumber: row.orderNumber,
      decision,
      note,
      decidedByName,
      issuedAt: new Date().toISOString(),
    }),
    localTimestamp: new Date(),
    status: "PENDING",
  });
}

export async function deletionRequestRoutes(fastify: FastifyInstance) {
  fastify.addHook("preHandler", fastify.authenticate);

  fastify.get(
    "/api/v1/deletion-requests",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const query = listDeletionRequestsQuerySchema.parse(request.query);

      const conditions = [eq(schema.deletionRequests.organizationId, orgId)];
      if (query.status) conditions.push(eq(schema.deletionRequests.status, query.status));
      if (query.outletId) conditions.push(eq(schema.deletionRequests.outletId, query.outletId));
      const where = and(...conditions);

      const [rows, [totalRow]] = await Promise.all([
        db
          .select({ row: schema.deletionRequests, outletName: schema.outlets.name })
          .from(schema.deletionRequests)
          .leftJoin(schema.outlets, eq(schema.outlets.id, schema.deletionRequests.outletId))
          .where(where)
          .orderBy(desc(schema.deletionRequests.requestedAt), desc(schema.deletionRequests.id))
          .limit(query.limit)
          .offset((query.page - 1) * query.limit),
        db.select({ total: count() }).from(schema.deletionRequests).where(where),
      ]);

      return reply.send(
        paginated(rows.map((r) => format(r.row, r.outletName)), Number(totalRow?.total ?? 0), query.page, query.limit)
      );
    }
  );

  fastify.get(
    "/api/v1/deletion-requests/summary",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const rows = await db
        .select({ status: schema.deletionRequests.status, n: count() })
        .from(schema.deletionRequests)
        .where(
          and(
            eq(schema.deletionRequests.organizationId, orgId),
            inBranch(request, schema.deletionRequests.outletId),
            inArray(schema.deletionRequests.status, ["PENDING", "UNAUTHORIZED"])
          )
        )
        .groupBy(schema.deletionRequests.status);
      const by = new Map(rows.map((r) => [r.status, Number(r.n)]));
      return reply.send(success({ pending: by.get("PENDING") ?? 0, unauthorized: by.get("UNAUTHORIZED") ?? 0 }));
    }
  );

  for (const verb of ["approve", "reject"] as const) {
    fastify.post(
      `/api/v1/deletion-requests/:id/${verb}`,
      { preHandler: [requireRole("OWNER", "SUPER_ADMIN")] },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const orgId = getOrganizationId(request);
        const body = decideDeletionRequestSchema.parse(request.body ?? {});
        const note = body.note || null;

        const existing = await db.query.deletionRequests.findFirst({
          where: and(eq(schema.deletionRequests.id, id), eq(schema.deletionRequests.organizationId, orgId)),
        });
        if (!existing) return reply.status(404).send(error("Request not found"));
        if (existing.status !== "PENDING" && existing.status !== "UNAUTHORIZED") {
          return reply.status(409).send(error(`This request was already ${existing.status.toLowerCase()}`));
        }

        const decision = verb === "approve" ? "APPROVED" : "REJECTED";
        const name = await deciderName(request);
        const now = new Date();

        // A PENDING request came from the POS and is waiting for an answer.
        // An UNAUTHORIZED one already happened on the POS: approving it asks
        // the POS to re-send the order; rejecting it simply keeps the sale.
        const tellPos = existing.status === "PENDING" || decision === "APPROVED";

        const updated = await db.transaction(async (tx) => {
        // Only the first decision wins if two owners click at once
        const [row] = await tx
          .update(schema.deletionRequests)
          .set({
            status: decision,
            decidedById: request.user.id,
            decidedByName: name,
            decisionNote: note,
            decidedAt: now,
            updatedAt: now,
          })
          .where(and(eq(schema.deletionRequests.id, id), eq(schema.deletionRequests.status, existing.status)))
          .returning();
          if (row && tellPos) await queueDecision(tx, row, decision, note, name);
          return row;
        });
        if (!updated) return reply.status(409).send(error("This request was just decided by someone else"));
        // The POS pulls commands when it hears ORDER_COMMAND
        if (tellPos) await publishSyncUpdate(updated.organizationId, updated.outletId, ORDER_COMMAND_EVENT);

        const outlet = await db.query.outlets.findFirst({
          where: eq(schema.outlets.id, updated.outletId),
          columns: { name: true },
        });
        const message =
          existing.status === "UNAUTHORIZED"
            ? decision === "APPROVED"
              ? "Removal accepted — the ERP will update when the branch POS re-sends the order"
              : "Sale kept in the ERP"
            : decision === "APPROVED"
              ? "Approved — the branch POS will carry it out"
              : "Rejected — the branch has been told";
        return reply.send(success(format(updated, outlet?.name ?? null), message));
      }
    );
  }
}
