/**
 * Gusto Sync Worker — Order Snapshot Handler
 *
 * Applies an ORDER_SNAPSHOT event from the POS: the full local state of one order
 * (header, totals, items, invoice). The cloud copy is made identical to it, so
 * items added from the POS / Captain app, KOT status changes, discounts, voids and
 * cancellations are all reflected in the ERP — and historical orders that were
 * recorded with ₹0 are backfilled.
 *
 * Idempotent and order-safe: the order is locked, and a snapshot older than what
 * was already applied is skipped (see "Event order" in redis.ts).
 *
 * Inventory is NOT deducted here — that stays with ORDER_COMPLETED so stock is
 * never deducted twice.
 */

import { eq } from "drizzle-orm";
import * as schema from "@gusto/db-schema/cloud";
import { db } from "../db.js";
import { count, date, money, pick, text } from "../clean.js";
import { resolveDiningTable } from "./resolve.js";
import {
  changeTable, countForCustomer, isActive, laterOf, lockOrder, mapItems, markOrder, replaceItems, requireUuid,
  type PosEvent, type TableChange,
} from "./shared.js";

const ORDER_STATUSES = ["DRAFT", "PLACED", "IN_PROGRESS", "READY", "SERVED", "COMPLETED", "CANCELLED"] as const;
export const ORDER_MODES = ["DINE_IN", "TAKEAWAY", "DELIVERY", "ONLINE"] as const;
export const PAYMENT_MODES = ["CASH", "CARD", "UPI", "ONLINE", "SPLIT", "OTHER"] as const;

export interface OrderSnapshotResult {
  applied: boolean;
  orderId: string;
  orderNumber: string;
  status: (typeof ORDER_STATUSES)[number];
  tableId: string | null;
  unresolvedItems: string[];
  /** Dining tables whose status this snapshot changed (for real-time fan-out). */
  tableChanges: (TableChange | null)[];
}

export async function processOrderSnapshot(ev: PosEvent): Promise<OrderSnapshotResult> {
  const p = ev.payload;
  const orderId = requireUuid(p.orderId, "ORDER_SNAPSHOT orderId");
  const orderNumber = text(p.orderNumber, 30) ?? orderId.slice(0, 8);
  const status = p.status === "MERGED" ? "CANCELLED" : pick(ORDER_STATUSES, p.status) ?? "PLACED";
  const orderMode = pick(ORDER_MODES, p.orderMode) ?? "DINE_IN";
  const snapshotAt = new Date(Math.min(date(p.snapshotAt, ev.at).getTime(), ev.arrivedAt));

  // Resolve local IDs to cloud IDs before opening the transaction
  const table = await resolveDiningTable(ev.outletId, p.tableId, p.tableName);
  const { items, unresolved } = await mapItems(ev, status);
  const newTableId = table?.id ?? null;

  const values = {
    outletId: ev.outletId,
    organizationId: ev.organizationId,
    orderNumber,
    tableId: newTableId,
    orderMode,
    status,
    subtotal: money(p.subtotal),
    discountAmount: money(p.discountAmount),
    discountType: text(p.discountType, 20),
    discountValue: p.discountValue === null || p.discountValue === undefined ? null : money(p.discountValue),
    discountLabel: text(p.isComplimentary ? `COMPLIMENTARY: ${p.complimentaryReason || "Approved"}` : p.discountLabel, 100),
    taxAmount: money(p.taxAmount),
    totalAmount: money(p.totalAmount),
    paymentMode: pick(PAYMENT_MODES, p.paymentMode),
    paymentSubMethod: text(p.paymentSubMethod, 50),
    paymentSplits: text(p.paymentSplits, 20_000),
    customerName: text(p.customerName, 255),
    customerPhone: text(p.customerPhone, 20),
    waiterName: text(p.waiterName, 255),
    cashierName: text(p.cashierName, 255),
    tokenNumbers: text(p.tokenNumbers, 20_000),
    paxCount: count(p.paxCount, 1),
    notes: [text(p.notes, 20_000), unresolved.length > 0 ? `Unmapped POS items: ${unresolved.join(", ")}` : null].filter(Boolean).join(" | ") || null,
    createdAt: date(p.createdAt, snapshotAt),
  };

  const base = { orderId, orderNumber, status, tableId: newTableId, unresolvedItems: unresolved };

  return db.transaction(async (tx) => {
    const { order: before, outdated } = await lockOrder(tx, { ...ev, at: snapshotAt }, orderId);
    if (outdated) return { ...base, applied: false, tableChanges: [] };

    // 1. Order header
    const row = { ...values, updatedAt: laterOf(snapshotAt, before?.updatedAt) };
    await tx.insert(schema.orders).values({ id: orderId, ...row }).onConflictDoUpdate({ target: schema.orders.id, set: row });

    // 2. Items
    await replaceItems(tx, { ...ev, at: snapshotAt }, orderId, items);

    // 3. Invoice (one per order)
    const inv = p.invoice;
    if (inv && typeof inv === "object") {
      const invoice = {
        outletId: ev.outletId,
        invoiceNumber: text(inv.invoiceNumber, 30) ?? orderNumber,
        receiptStatus: text(inv.receiptStatus, 50) ?? "ORIGINAL",
        subtotal: money(inv.subtotal),
        discountAmount: money(inv.discountAmount),
        cgstRate: gstShare(inv.cgstRate),
        cgstAmount: money(inv.cgstAmount),
        sgstRate: gstShare(inv.sgstRate),
        sgstAmount: money(inv.sgstAmount),
        totalQuantity: count(inv.totalQuantity),
        totalAmount: money(inv.totalAmount),
        paymentMode: pick(PAYMENT_MODES, inv.paymentMode) ?? ("OTHER" as const),
        paymentSubMethod: text(inv.paymentSubMethod, 50),
        paymentSplits: text(inv.paymentSplits, 20_000),
        isPaid: Boolean(inv.isPaid),
        createdAt: date(inv.createdAt, snapshotAt),
      };
      const existing = await tx.query.invoices.findFirst({ where: eq(schema.invoices.orderId, orderId), columns: { id: true } });
      if (existing) await tx.update(schema.invoices).set(invoice).where(eq(schema.invoices.id, existing.id));
      else await tx.insert(schema.invoices).values({ orderId, ...invoice });
    }

    // 4. Customer visits / spend
    await countForCustomer(tx, ev, before, {
      orderId, status, totalAmount: values.totalAmount, phone: p.customerPhone, name: p.customerName,
    });

    // 5. Derive dining-table occupancy from the order, so the ERP floor view is
    //    correct even when the POS's live table updates were missed (offline).
    //    Only transitions are acted on, so a backfill of old orders cannot flip
    //    tables that are in use by newer orders.
    const tableChanges: (TableChange | null)[] = [];
    const wasActive = isActive(before?.status);
    const nowActive = isActive(status);
    // First news of an order that is already over: its own "table occupied" event may still be on its way
    const leaving = before ? (wasActive && (before.tableId !== newTableId || !nowActive) ? before.tableId : null) : nowActive ? null : newTableId;
    if (leaving) tableChanges.push(await changeTable(tx, ev, leaving, "AVAILABLE", { mode: "release", orderId }));
    if (newTableId && nowActive && orderMode === "DINE_IN" && (!wasActive || before?.tableId !== newTableId)) {
      tableChanges.push(await changeTable(tx, ev, newTableId, "OCCUPIED"));
    }

    await markOrder(ev, orderId, { full: true });
    return { ...base, applied: true, tableChanges };
  });
}

/** CGST / SGST percentage: numeric(5,2), 2.5 when the till did not say. */
function gstShare(value: unknown): string {
  const n = Number(value ?? 2.5);
  return (n >= 0 && n <= 100 ? n : 2.5).toFixed(2);
}
