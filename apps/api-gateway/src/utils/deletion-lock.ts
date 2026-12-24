/**
 * Branch deletion lock — helpers shared by the order routes.
 *
 * On an outlet with `requireDeletionApproval`, cancelling or deleting an order
 * from the ERP is an owner decision. The owner's action is recorded as an
 * APPROVED deletion request, which is also what lets the sync worker accept
 * the cancelled snapshot the branch POS sends back.
 */

import type { FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import * as schema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import type { Tx } from "./locks.js";

export function isOwner(request: FastifyRequest): boolean {
  return request.user?.role === "OWNER" || request.user?.role === "SUPER_ADMIN";
}

export async function isOutletLocked(outletId: string): Promise<boolean> {
  const outlet = await db.query.outlets.findFirst({
    where: eq(schema.outlets.id, outletId),
    columns: { requireDeletionApproval: true },
  });
  return !!outlet?.requireDeletionApproval;
}

export async function recordOwnerRemoval(
  tx: Tx,
  request: FastifyRequest,
  order: { id: string; orderNumber: string; organizationId: string; outletId: string; totalAmount: string | null; paymentMode: string | null; status: string },
  reason: string
): Promise<void> {
  const user = await tx.query.users.findFirst({
    where: eq(schema.users.id, request.user.id),
    columns: { name: true },
  });
  const name = user?.name ?? request.user.email ?? "Owner";
  const now = new Date();
  await tx.insert(schema.deletionRequests).values({
    organizationId: order.organizationId,
    outletId: order.outletId,
    orderId: order.id,
    orderNumber: order.orderNumber,
    action: order.status === "COMPLETED" ? "VOID_SETTLED_BILL" : "CANCEL_ORDER",
    amount: order.totalAmount ?? "0",
    paymentMode: order.paymentMode,
    reason,
    requestedByName: name,
    requestedByRole: request.user.role,
    requestedAt: now,
    status: "APPROVED",
    decidedById: request.user.id,
    decidedByName: name,
    decisionNote: "Done by the owner in the ERP",
    decidedAt: now,
  });
}
