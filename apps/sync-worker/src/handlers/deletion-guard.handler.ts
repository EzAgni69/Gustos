/**
 * Gusto Sync Worker — Branch deletion lock
 *
 * When the owner has set `outlets.require_deletion_approval`, a branch may
 * only remove a fired order or a paid bill after the main branch approved it.
 * The POS enforces this itself; the checks here cover POS builds that predate
 * the lock (or were tampered with), so the sale never silently disappears
 * from the ERP:
 *
 *   - a cancellation / bill void with no approval is NOT applied to an order
 *     the cloud already has, and is recorded as an UNAUTHORIZED request for
 *     the owner to accept or reject;
 *   - an item void with no approval is applied but flagged the same way.
 *
 * It also stores the requests the POS files (DELETION_REQUESTED) and the
 * outcome the POS reports after an approval (DELETION_RESOLVED).
 */

import { and, eq, inArray, isNull } from "drizzle-orm";
import * as schema from "@gusto/db-schema/cloud";
import { db } from "../db.js";
import { InvalidEventError } from "../errors.js";
import { money } from "../clean.js";
import { isUuid } from "./resolve.js";
import { lock } from "./shared.js";

const ACTIONS = new Set(["CANCEL_ORDER", "VOID_ITEM", "CANCEL_KOT", "VOID_SETTLED_BILL"]);
const ORDER_REMOVALS = ["CANCEL_ORDER", "VOID_SETTLED_BILL"];

const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

async function outletIsLocked(outletId: string): Promise<boolean> {
  const outlet = await db.query.outlets.findFirst({
    where: eq(schema.outlets.id, outletId),
    columns: { requireDeletionApproval: true },
  });
  return !!outlet?.requireDeletionApproval;
}

// ─── Requests from the POS ───

/** Store a request the branch POS filed. Re-sent events are ignored. Returns true if new. */
export async function storeDeletionRequest(payload: any): Promise<boolean> {
  if (!isUuid(payload?.orderId) || !ACTIONS.has(payload?.action) || typeof payload?.requestId !== "string") {
    throw new InvalidEventError("DELETION_REQUESTED needs requestId, orderId and a known action");
  }
  const requestedAt = payload.requestedAt && !Number.isNaN(Date.parse(payload.requestedAt)) ? new Date(payload.requestedAt) : new Date();
  const inserted = await db
    .insert(schema.deletionRequests)
    .values({
      organizationId: payload.organizationId,
      outletId: payload.outletId,
      localRequestId: payload.requestId.slice(0, 64),
      orderId: payload.orderId,
      orderNumber: String(payload.orderNumber ?? "").slice(0, 50) || "—",
      action: payload.action,
      targetId: str(payload.targetId, 64),
      targetLabel: str(payload.targetLabel, 255),
      quantity: Number.isInteger(payload.quantity) && Math.abs(payload.quantity) < 1_000_000 ? payload.quantity : null,
      amount: money(payload.amount),
      paymentMode: str(payload.paymentMode, 20),
      reason: str(payload.reason, 1000) ?? "No reason given",
      requestedByName: str(payload.requestedByName, 255),
      requestedByRole: str(payload.requestedByRole, 30),
      requestedAt,
      status: "PENDING",
    })
    .onConflictDoNothing({ target: schema.deletionRequests.localRequestId })
    .returning({ id: schema.deletionRequests.id });
  return inserted.length > 0;
}

/** Record what the POS did with an approval (APPLIED / FAILED). */
export async function storeDeletionResult(payload: any): Promise<void> {
  if (typeof payload?.requestId !== "string") return;
  const status = payload.status === "APPLIED" || payload.status === "FAILED" ? payload.status : null;
  if (!status) return; // REJECTED needs no follow-up
  await db
    .update(schema.deletionRequests)
    .set({
      executionStatus: status,
      executionMessage: str(payload.message, 1000),
      executedAt: payload.resolvedAt && !Number.isNaN(Date.parse(payload.resolvedAt)) ? new Date(payload.resolvedAt) : new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.deletionRequests.localRequestId, payload.requestId),
        eq(schema.deletionRequests.organizationId, payload.organizationId)
      )
    );
}

// ─── Unapproved removals ───

async function hasApproval(orderId: string, actions: string[], targetId?: string | null): Promise<boolean> {
  const rows = await db
    .select({ action: schema.deletionRequests.action, targetId: schema.deletionRequests.targetId })
    .from(schema.deletionRequests)
    .where(and(eq(schema.deletionRequests.orderId, orderId), eq(schema.deletionRequests.status, "APPROVED")));
  return rows.some((r) => actions.includes(r.action) && (!targetId || r.action !== "VOID_ITEM" || r.targetId === targetId));
}

/** Record an unapproved removal once (the POS re-sends the same order many times). */
async function flagUnauthorized(values: {
  organizationId: string;
  outletId: string;
  orderId: string;
  orderNumber: string;
  action: string;
  targetId?: string | null;
  targetLabel?: string | null;
  amount: string;
  paymentMode?: string | null;
  requestedByName?: string | null;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Several copies of the same cancellation are often processed at once
    await lock(tx, `deletion-flag:${values.orderId}`);
    const existing = await tx
      .select({ id: schema.deletionRequests.id, targetId: schema.deletionRequests.targetId })
      .from(schema.deletionRequests)
      .where(
        and(
          eq(schema.deletionRequests.orderId, values.orderId),
          eq(schema.deletionRequests.action, values.action),
          isNull(schema.deletionRequests.localRequestId),
          // an owner who already kept the sale is not asked again
          inArray(schema.deletionRequests.status, ["UNAUTHORIZED", "REJECTED"])
        )
      );
    if (existing.some((r) => (r.targetId ?? null) === (values.targetId ?? null))) return false;

    await tx.insert(schema.deletionRequests).values({
      ...values,
      reason: "Removed on the branch POS without main-branch approval",
      status: "UNAUTHORIZED",
    });
    return true;
  });
}

export type RemovalVerdict =
  | { kind: "allow" }
  /** The cloud keeps its copy; nothing from this event is applied. */
  | { kind: "skip"; flagged: boolean }
  /** The cloud never had this order: store it, but as the paid sale it was. */
  | { kind: "apply-as-paid"; flagged: boolean };

/**
 * Decide what to do with an ORDER_SNAPSHOT (or ORDER_CANCELLED) that removes
 * an order. `snapshot` is the POS payload; for ORDER_CANCELLED pass only the ids.
 */
export async function checkOrderRemoval(snapshot: any): Promise<RemovalVerdict> {
  const { orderId, organizationId, outletId } = snapshot ?? {};
  if (!isUuid(orderId) || !isUuid(outletId)) return { kind: "allow" };

  const rawStatus = snapshot.status;
  if (rawStatus === "MERGED") return { kind: "allow" }; // items live on in the target order
  const invoiceVoided = snapshot.invoice?.receiptStatus === "VOIDED";
  if (rawStatus !== "CANCELLED" && !invoiceVoided) return { kind: "allow" };

  if (!(await outletIsLocked(outletId))) return { kind: "allow" };

  const existing = await db.query.orders.findFirst({
    where: and(eq(schema.orders.id, orderId), eq(schema.orders.organizationId, organizationId)),
    columns: { status: true, totalAmount: true, paymentMode: true, orderNumber: true, cashierName: true, waiterName: true },
  });
  if (existing?.status === "CANCELLED") return { kind: "allow" }; // accepted earlier

  const items: any[] = Array.isArray(snapshot.items) ? snapshot.items : [];
  const reachedKitchen =
    invoiceVoided ||
    items.some((i) => !!i?.kotId) ||
    (!!existing && existing.status !== "DRAFT");
  if (!reachedKitchen) return { kind: "allow" };

  if (await hasApproval(orderId, ORDER_REMOVALS)) return { kind: "allow" };

  const wasPaid = invoiceVoided || existing?.status === "COMPLETED";
  const itemsValue = items.reduce((sum, i) => sum + (Number(i?.quantity) || 0) * (Number(i?.unitPrice) || 0), 0);
  const flagged = await flagUnauthorized({
    organizationId,
    outletId,
    orderId,
    orderNumber: String(existing?.orderNumber ?? snapshot.orderNumber ?? "—").slice(0, 50),
    action: wasPaid ? "VOID_SETTLED_BILL" : "CANCEL_ORDER",
    amount: existing ? String(existing.totalAmount) : money(wasPaid ? snapshot.totalAmount : itemsValue),
    paymentMode: existing?.paymentMode ?? str(snapshot.invoice?.paymentMode, 20) ?? str(snapshot.paymentMode, 20),
    requestedByName: str(snapshot.cashierName, 255) ?? str(snapshot.waiterName, 255) ?? existing?.cashierName ?? null,
  });

  if (existing) return { kind: "skip", flagged };
  // Never seen before: a voided paid bill is stored as the sale it was; a
  // cancelled unpaid order is stored as sent (the flag carries its value).
  return invoiceVoided ? { kind: "apply-as-paid", flagged } : { kind: "allow" };
}

/** Turn a voided-bill snapshot back into the paid sale (see "apply-as-paid"). */
export function asPaidSnapshot(snapshot: any): any {
  return {
    ...snapshot,
    status: "COMPLETED",
    invoice: snapshot.invoice ? { ...snapshot.invoice, receiptStatus: "ORIGINAL", isPaid: true } : snapshot.invoice,
  };
}

/** Item voids are applied, but an unapproved one on a fired item is flagged. Returns true if flagged. */
export async function checkItemVoid(payload: any): Promise<boolean> {
  const { orderId, organizationId, outletId, itemId } = payload ?? {};
  if (!isUuid(orderId) || !isUuid(outletId) || !payload?.kotId) return false;
  if (!(await outletIsLocked(outletId))) return false;
  if (await hasApproval(orderId, ["VOID_ITEM", "CANCEL_KOT", ...ORDER_REMOVALS], itemId)) return false;

  const qty = Number(payload.voidQuantity) || 0;
  return flagUnauthorized({
    organizationId,
    outletId,
    orderId,
    orderNumber: String(payload.orderNumber ?? "—").slice(0, 50),
    action: "VOID_ITEM",
    targetId: typeof itemId === "string" ? itemId.slice(0, 64) : null,
    targetLabel: payload.menuItemName ? str(`${qty || ""}x ${payload.menuItemName}`, 255) : null,
    amount: money(qty * (Number(payload.unitPrice) || 0)),
  });
}
