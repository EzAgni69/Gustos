/**
 * Gusto POS Local Server — Main-branch approval for deletions
 *
 * The organization owner can lock a branch from the ERP ("Require approval to
 * delete orders"). While the lock is on, this POS will not on its own:
 *
 *   CANCEL_ORDER       cancel an order the kitchen has already received
 *   VOID_ITEM          void / reduce an item that is on a KOT
 *   CANCEL_KOT         cancel a KOT
 *   VOID_SETTLED_BILL  void a paid bill
 *
 * The service function throws `ApprovalRequiredError` before writing anything;
 * the route turns that into a request (`requestDeletionApproval`), which goes
 * to the cloud through the outbox. When the owner decides in the ERP, the
 * decision comes back as a cloud command and `applyDeletionDecision` carries
 * out the approved action (or records the rejection).
 *
 * Orders that have not reached the kitchen can still be changed freely.
 */

import { and, eq, isNull } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import * as schema from "@gusto/db-schema/local";
import { db } from "../db/index.js";
import { atomic, atomicFn } from "../db/tx.js";
import { queueSyncEvent } from "./sync.service.js";
import { queueOrderSnapshot } from "./order-sync.service.js";
import { emitOrderUpdated } from "../socket/events.js";
// Used only when an approved request is carried out (call time), so the
// circular imports with these services are safe.
import { cancelOrder, voidItem } from "./order.service.js";
import { cancelKOT } from "./kot.service.js";
import { voidSettledOrder } from "./settlement.service.js";

export const DELETION_ACTIONS = ["CANCEL_ORDER", "VOID_ITEM", "CANCEL_KOT", "VOID_SETTLED_BILL"] as const;
export type DeletionAction = (typeof DELETION_ACTIONS)[number];

export interface DeletionDetails {
  action: DeletionAction;
  orderId: string;
  orderNumber: string;
  organizationId: string;
  outletId: string;
  targetId?: string | null;
  targetLabel?: string | null;
  quantity?: number | null;
  amount: number;
  paymentMode?: string | null;
}

const ACTION_LABEL: Record<DeletionAction, string> = {
  CANCEL_ORDER: "cancel this order",
  VOID_ITEM: "void this item",
  CANCEL_KOT: "cancel this KOT",
  VOID_SETTLED_BILL: "void this paid bill",
};

export class ApprovalRequiredError extends Error {
  readonly code = "APPROVAL_REQUIRED";
  constructor(readonly details: DeletionDetails) {
    super(`Main-branch approval is required to ${ACTION_LABEL[details.action]}`);
    this.name = "ApprovalRequiredError";
  }
}

// ─── Lock state ───

let bypassDepth = 0;

/**
 * Run `fn` with the approval lock lifted — used while carrying out a request
 * the main branch approved, and for the internal steps of an action that has
 * already passed the check (e.g. the KOTs a cancelled order cancels).
 */
export function withDeletionApproval<T>(fn: () => T): T {
  bypassDepth++;
  try {
    return fn();
  } finally {
    bypassDepth--;
  }
}

/** True when the owner has locked this branch. */
export function isDeletionApprovalRequired(): boolean {
  const outletId = process.env.OUTLET_ID;
  const row = outletId
    ? db
        .select({ locked: schema.outletConfig.requireDeletionApproval })
        .from(schema.outletConfig)
        .where(eq(schema.outletConfig.outletId, outletId))
        .get()
    : db.select({ locked: schema.outletConfig.requireDeletionApproval }).from(schema.outletConfig).get();
  return !!row?.locked;
}

/** Throws ApprovalRequiredError when the action needs main-branch approval. */
export function assertDeletionAllowed(details: DeletionDetails): void {
  if (bypassDepth > 0) return;
  if (!isDeletionApprovalRequired()) return;
  throw new ApprovalRequiredError(details);
}

/** Has the kitchen received anything for this order? */
export function orderHasReachedKitchen(orderId: string): boolean {
  const kot = db
    .select({ id: schema.kitchenOrderTickets.id })
    .from(schema.kitchenOrderTickets)
    .where(eq(schema.kitchenOrderTickets.orderId, orderId))
    .get();
  if (kot) return true;
  // Items moved here from another order keep the KOT they were fired on
  const firedItem = db
    .select({ id: schema.orderItems.id, kotId: schema.orderItems.kotId })
    .from(schema.orderItems)
    .where(eq(schema.orderItems.orderId, orderId))
    .all()
    .find((i) => !!i.kotId);
  return !!firedItem;
}

// ─── Requests ───

export type LocalDeletionRequest = typeof schema.deletionRequests.$inferSelect;

export interface RequestInput {
  reason?: unknown;
  approvedBy?: unknown;
  user?: { id?: string; name?: string; role?: string } | null;
}

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/**
 * Record a request for main-branch approval and send it to the cloud.
 * A second identical request while one is pending returns the existing one.
 */
export const requestDeletionApproval = atomicFn(function requestDeletionApproval(
  details: DeletionDetails,
  input: RequestInput
): { request: LocalDeletionRequest; created: boolean } {
  const targetMatch = details.targetId
    ? eq(schema.deletionRequests.targetId, details.targetId)
    : isNull(schema.deletionRequests.targetId);
  const existing = db
    .select()
    .from(schema.deletionRequests)
    .where(
      and(
        eq(schema.deletionRequests.orderId, details.orderId),
        eq(schema.deletionRequests.action, details.action),
        eq(schema.deletionRequests.status, "PENDING"),
        targetMatch
      )
    )
    .get();
  if (existing) return { request: existing, created: false };

  const reason = text(input.reason, 300) || "No reason given";
  const approvedByLocal = text(input.approvedBy, 120) || null;
  const now = new Date().toISOString();
  const row: LocalDeletionRequest = {
    id: uuid(),
    orderId: details.orderId,
    orderNumber: details.orderNumber,
    action: details.action,
    targetId: details.targetId ?? null,
    targetLabel: details.targetLabel ?? null,
    quantity: details.quantity ?? null,
    amount: Math.round((Number(details.amount) || 0) * 100) / 100,
    reason,
    approvedByLocal,
    requestedBy: input.user?.id ?? null,
    requestedByName: input.user?.name ?? null,
    status: "PENDING",
    decisionNote: null,
    decidedByName: null,
    createdAt: now,
    decidedAt: null,
  };
  db.insert(schema.deletionRequests).values(row).run();

  db.insert(schema.eventLog)
    .values({
      id: uuid(),
      orderId: details.orderId,
      eventType: "DELETION_APPROVAL_REQUESTED",
      payload: JSON.stringify({ requestId: row.id, action: row.action, targetLabel: row.targetLabel, reason }),
      userId: input.user?.id ?? null,
      createdAt: now,
    })
    .run();

  queueSyncEvent("DELETION_REQUESTED", {
    requestId: row.id,
    orderId: row.orderId,
    orderNumber: row.orderNumber,
    action: row.action,
    targetId: row.targetId,
    targetLabel: row.targetLabel,
    quantity: row.quantity,
    amount: row.amount,
    paymentMode: details.paymentMode ?? null,
    reason,
    localApprovedBy: approvedByLocal,
    requestedByName: input.user?.name ?? null,
    requestedByRole: input.user?.role ?? null,
    requestedAt: now,
    organizationId: details.organizationId,
    outletId: details.outletId,
  });

  emitOrderUpdated({ type: "DELETION_REQUESTED", orderId: row.orderId, orderNumber: row.orderNumber, requestId: row.id });
  return { request: row, created: true };
});

export function listDeletionRequests(filters: { orderId?: string; status?: string; limit?: number } = {}) {
  const conditions = [];
  if (filters.orderId) conditions.push(eq(schema.deletionRequests.orderId, filters.orderId));
  if (filters.status) conditions.push(eq(schema.deletionRequests.status, filters.status));
  const rows = db
    .select()
    .from(schema.deletionRequests)
    .where(conditions.length ? and(...conditions) : undefined)
    .all();
  rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return rows.slice(0, Math.min(Math.max(filters.limit ?? 100, 1), 500));
}

// ─── Decisions from the main branch ───

export interface DeletionDecision {
  requestId?: string | null; // the POS request id
  orderId?: string | null;
  decision?: "APPROVED" | "REJECTED";
  note?: string | null;
  decidedByName?: string | null;
}

type Executor = (row: LocalDeletionRequest, approver: string) => void;

const EXECUTORS: Record<DeletionAction, Executor> = {
  CANCEL_ORDER: (row, approver) =>
    void cancelOrder(row.orderId, "main-branch", { reason: `${row.reason} (approved by ${approver})`, force: true }),
  VOID_ITEM: (row, approver) => {
    if (!row.targetId) throw new Error("Request has no item");
    const item = db.select().from(schema.orderItems).where(eq(schema.orderItems.id, row.targetId)).get();
    if (!item || item.orderId !== row.orderId) throw new Error("The item is no longer on this order");
    if (item.status === "VOIDED") throw new Error("The item was already voided");
    const qty = row.quantity && row.quantity < item.quantity ? row.quantity : undefined;
    voidItem(row.orderId, row.targetId, row.reason, approver, "main-branch", qty);
  },
  CANCEL_KOT: (row, approver) => {
    if (!row.targetId) throw new Error("Request has no KOT");
    cancelKOT(row.targetId, row.reason, approver, "main-branch");
  },
  VOID_SETTLED_BILL: (row, approver) =>
    void voidSettledOrder(row.orderId, { reason: row.reason, approvedBy: approver }, "main-branch"),
};

function finish(row: LocalDeletionRequest, status: "APPLIED" | "REJECTED" | "FAILED", decision: DeletionDecision, message: string) {
  const now = new Date().toISOString();
  db.update(schema.deletionRequests)
    .set({
      status,
      decisionNote: text(decision.note, 500) || (status === "FAILED" ? message : null),
      decidedByName: text(decision.decidedByName, 120) || null,
      decidedAt: now,
    })
    .where(eq(schema.deletionRequests.id, row.id))
    .run();
  db.insert(schema.eventLog)
    .values({
      id: uuid(),
      orderId: row.orderId,
      eventType: `DELETION_${status}`,
      payload: JSON.stringify({ requestId: row.id, action: row.action, decidedBy: decision.decidedByName ?? null, message }),
      userId: "main-branch",
      createdAt: now,
    })
    .run();
  queueSyncEvent("DELETION_RESOLVED", {
    requestId: row.id,
    orderId: row.orderId,
    status,
    message,
    resolvedAt: now,
  });
  emitOrderUpdated({ type: `DELETION_${status}`, orderId: row.orderId, orderNumber: row.orderNumber, requestId: row.id, message });
}

/**
 * Apply the main branch's decision. Returns a human-readable outcome.
 * An approval that can no longer be carried out (e.g. the bill was paid in the
 * meantime) is recorded as FAILED and reported back — it is not retried.
 */
export function applyDeletionDecision(decision: DeletionDecision): string {
  const row = decision.requestId
    ? db.select().from(schema.deletionRequests).where(eq(schema.deletionRequests.id, decision.requestId)).get()
    : undefined;

  if (!row) {
    // An approval of a removal the cloud had refused (it never came from a
    // request on this POS): re-send the order so the cloud now accepts it.
    if (decision.decision === "APPROVED" && decision.orderId) {
      const orderId = decision.orderId;
      const known = db.select({ id: schema.orders.id }).from(schema.orders).where(eq(schema.orders.id, orderId)).get();
      if (!known) return "ignored: order not on this POS";
      atomic(() => queueOrderSnapshot(orderId, true));
      return "re-sent order to the cloud";
    }
    return "ignored: request not on this POS";
  }
  if (row.status !== "PENDING") return `ignored: request already ${row.status.toLowerCase()}`;

  if (decision.decision === "REJECTED") {
    atomic(() => finish(row, "REJECTED", decision, "Rejected by the main branch"));
    return "rejected";
  }
  if (decision.decision !== "APPROVED") return "ignored: unknown decision";

  const approver = `Main branch${decision.decidedByName ? `: ${text(decision.decidedByName, 100)}` : ""}`;
  try {
    atomic(() =>
      withDeletionApproval(() => {
        EXECUTORS[row.action as DeletionAction](row, approver);
        finish(row, "APPLIED", decision, "Done on the POS");
      })
    );
    return "approved and applied";
  } catch (err) {
    // The action rolled back; record why so the owner can see it
    const message = err instanceof Error ? err.message : String(err);
    atomic(() => finish(row, "FAILED", decision, message));
    return `approved but could not be applied: ${message}`;
  }
}
