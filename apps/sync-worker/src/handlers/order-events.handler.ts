/**
 * Gusto Sync Worker — Single-change order events
 *
 * ORDER_CREATED, ORDER_COMPLETED, ORDER_CANCELLED, ITEM_VOIDED, … each describe one
 * change. The till also sends an ORDER_SNAPSHOT after every change, so these only
 * make the ERP react sooner; they must never undo something newer. Each handler
 * locks the order, checks that nothing newer was applied, and commits everything
 * it changes together. Errors are thrown: the queue decides about retrying.
 */

import { and, eq } from "drizzle-orm";
import * as schema from "@gusto/db-schema/cloud";
import { db } from "../db.js";
import { InvalidEventError } from "../errors.js";
import { isOutdated, markApplied, publish } from "../redis.js";
import { count, date, money, pick, text } from "../clean.js";
import { isUuid, menuItemResolver, resolveDiningTable } from "./resolve.js";
import { ORDER_MODES, PAYMENT_MODES } from "./order-snapshot.handler.js";
import {
  changeTable, countForCustomer, laterOf, lockOrder, mapItems, markOrder, publishTables, replaceItems, requireUuid, type LockedOrder, type PosEvent, type TableChange,
} from "./shared.js";

/** Each returns false when it was skipped because something newer is already stored. */
type Handler = (ev: PosEvent) => Promise<boolean>;

const orderNumberOf = (ev: PosEvent, orderId: string) => text(ev.payload.orderNumber, 30) ?? orderId.slice(0, 8);

export const orderCreated: Handler = async (ev) => {
  const p = ev.payload;
  const orderId = requireUuid(p.orderId, "ORDER_CREATED orderId");
  const orderNumber = orderNumberOf(ev, orderId);
  const orderMode = pick(ORDER_MODES, p.orderMode) ?? "DINE_IN";
  const table = await resolveDiningTable(ev.outletId, p.tableId, p.tableName);

  const change = await db.transaction(async (tx) => {
    const { order, outdated } = await lockOrder(tx, ev, orderId);
    if (order || outdated) return undefined; // the cloud already knows it, and knows more
    await tx.insert(schema.orders).values({
      id: orderId, outletId: ev.outletId, organizationId: ev.organizationId, orderNumber,
      tableId: table?.id ?? null, orderMode, status: "PLACED", createdAt: ev.at, updatedAt: ev.at,
    });
    const occupied = table && orderMode === "DINE_IN" ? await changeTable(tx, ev, table.id, "OCCUPIED") : null;
    await markOrder(ev, orderId, { full: true });
    return occupied;
  });
  if (change === undefined) return false;

  publishTables(ev, [change]);
  publish("ORDER_CREATED", ev.organizationId, ev.outletId, { orderId, orderNumber, tableId: table?.id ?? null, status: "PLACED" });
  return true;
};

export const orderCompleted: Handler = async (ev) => {
  const p = ev.payload;
  const orderId = requireUuid(p.orderId, "ORDER_COMPLETED orderId");
  const orderNumber = orderNumberOf(ev, orderId);
  const completedAt = new Date(Math.min(date(p.completedAt, ev.at).getTime(), ev.arrivedAt));
  const table = await resolveDiningTable(ev.outletId, p.tableId, p.tableName);
  const { items, unresolved } = await mapItems(ev, "COMPLETED");
  const event = { ...ev, at: completedAt };

  const change = await db.transaction(async (tx) => {
    const { order, outdated } = await lockOrder(tx, event, orderId);
    if (outdated) return undefined;

    const bill = {
      orderMode: pick(ORDER_MODES, p.orderMode) ?? ("DINE_IN" as const),
      status: "COMPLETED" as const,
      subtotal: money(p.subtotal),
      discountAmount: money(p.discountAmount),
      taxAmount: money(p.taxAmount),
      totalAmount: money(p.totalAmount),
      paymentMode: pick(PAYMENT_MODES, p.paymentMode),
      updatedAt: laterOf(completedAt, order?.updatedAt),
      ...(unresolved.length > 0 ? { notes: `Unmapped POS items: ${unresolved.join(", ")}` } : {}),
    };
    await tx
      .insert(schema.orders)
      .values({
        id: orderId, outletId: ev.outletId, organizationId: ev.organizationId, orderNumber,
        tableId: table?.id ?? null, createdAt: completedAt, ...bill,
      })
      .onConflictDoUpdate({ target: schema.orders.id, set: bill });
    await replaceItems(tx, event, orderId, items);

    // Invoices have no unique key, so look first: a retry must not add a second one
    const invoice = await tx.query.invoices.findFirst({ where: eq(schema.invoices.orderId, orderId), columns: { id: true } });
    if (!invoice) {
      await tx.insert(schema.invoices).values({
        orderId, outletId: ev.outletId, invoiceNumber: text(p.invoiceNumber, 30) ?? orderNumber,
        subtotal: bill.subtotal, discountAmount: bill.discountAmount, totalAmount: bill.totalAmount,
        paymentMode: bill.paymentMode ?? "OTHER", isPaid: true, createdAt: completedAt,
      });
    }

    await countForCustomer(tx, ev, order, { orderId, status: "COMPLETED", totalAmount: bill.totalAmount });
    const tableId = table?.id ?? order?.tableId;
    const released = tableId ? await changeTable(tx, ev, tableId, "AVAILABLE", { mode: "release", orderId }) : null;
    await markOrder(ev, orderId, { full: true });
    return released;
  });
  if (change === undefined) return false;

  if (unresolved.length > 0) {
    console.warn(`[Sync] ⚠️ Order ${orderNumber}: not in the cloud menu, kept in the notes instead: ${unresolved.join(", ")}`);
  }
  publish("ORDER_COMPLETED", ev.organizationId, ev.outletId, { orderId, orderNumber, status: "COMPLETED" });
  publishTables(ev, [change]);
  return true;
};

export const orderCancelled: Handler = async (ev) => {
  const orderId = requireUuid(ev.payload.orderId, "ORDER_CANCELLED orderId");
  const change = await db.transaction(async (tx): Promise<TableChange | null | undefined> => {
    const { order, superseded } = await lockOrder(tx, ev, orderId);
    if (!order || superseded) return undefined;
    await tx
      .update(schema.orders)
      .set({ status: "CANCELLED", updatedAt: laterOf(ev.at, order.updatedAt) })
      .where(eq(schema.orders.id, orderId));
    await countForCustomer(tx, ev, order, { orderId, status: "CANCELLED", totalAmount: order.totalAmount });
    const released = order.tableId ? await changeTable(tx, ev, order.tableId, "AVAILABLE", { mode: "release", orderId }) : null;
    await markOrder(ev, orderId, { full: true });
    return released;
  });
  if (change === undefined) return false;

  publishTables(ev, [change]);
  publish("ORDER_CANCELLED", ev.organizationId, ev.outletId, {
    orderId, orderNumber: ev.payload.orderNumber, status: "CANCELLED",
  });
  return true;
};

export const itemVoided: Handler = async (ev) => {
  const { reason, approvedBy, voidQuantity, remainingQuantity } = ev.payload;
  const orderId = requireUuid(ev.payload.orderId, "ITEM_VOIDED orderId");
  const itemId = requireUuid(ev.payload.itemId, "ITEM_VOIDED itemId");
  const applied = await db.transaction(async (tx) => {
    const { order, superseded } = await lockOrder(tx, ev, orderId);
    if (!order || superseded || (await isOutdated("order-item", itemId, ev.arrivedAt))) return false;
    const partial = voidQuantity !== undefined && Number(remainingQuantity) > 0;
    await tx
      .update(schema.orderItems)
      .set(partial ? { quantity: count(remainingQuantity) } : { status: "CANCELLED" })
      .where(and(eq(schema.orderItems.orderId, orderId), eq(schema.orderItems.id, itemId)));
    await markApplied("order-item", itemId, ev.arrivedAt);
    await markOrder(ev, orderId, { full: false });
    return true;
  });
  if (applied) {
    publish("ITEM_VOIDED", ev.organizationId, ev.outletId, { orderId, itemId, reason, approvedBy, voidQuantity, remainingQuantity });
  }
  return applied;
};

export const ordersMerged: Handler = async (ev) => {
  const { sourceOrderNumber, targetOrderNumber } = ev.payload;
  const sourceOrderId = requireUuid(ev.payload.sourceOrderId, "ORDERS_MERGED sourceOrderId");
  const targetOrderId = requireUuid(ev.payload.targetOrderId, "ORDERS_MERGED targetOrderId");
  if (sourceOrderId === targetOrderId) throw new InvalidEventError("ORDERS_MERGED names the same order twice");

  const applied = await db.transaction(async (tx) => {
    // Same locking order for every pair, so two merges cannot block each other
    const locked = new Map<string, LockedOrder>();
    for (const id of [sourceOrderId, targetOrderId].sort()) locked.set(id, await lockOrder(tx, ev, id));
    const source = locked.get(sourceOrderId)!;
    const target = locked.get(targetOrderId)!;
    if (!source.order || !target.order || source.superseded) return false; // the snapshots bring both orders in line

    // A newer copy of the target already lists the moved items
    if (!target.superseded) {
      await tx.update(schema.orderItems).set({ orderId: targetOrderId }).where(eq(schema.orderItems.orderId, sourceOrderId));
    }
    await tx
      .update(schema.orders)
      .set({
        status: "CANCELLED",
        notes: `Merged into ${text(targetOrderNumber, 30) ?? targetOrderId}`,
        updatedAt: laterOf(ev.at, source.order.updatedAt),
      })
      .where(eq(schema.orders.id, sourceOrderId));
    await markOrder(ev, sourceOrderId, { full: true });
    return true;
  });
  if (applied) {
    publish("ORDERS_MERGED", ev.organizationId, ev.outletId, { sourceOrderId, targetOrderId, sourceOrderNumber, targetOrderNumber });
  }
  return applied;
};

/** Change a few columns of an order that is already in the cloud. */
async function patchOrder(ev: PosEvent, patch: Partial<typeof schema.orders.$inferInsert>): Promise<boolean> {
  const orderId = requireUuid(ev.payload.orderId, `${ev.type} orderId`);
  return db.transaction(async (tx) => {
    const { order, superseded } = await lockOrder(tx, ev, orderId);
    if (!order || superseded || (await isOutdated(ev.type, orderId, ev.arrivedAt))) return false;
    await tx
      .update(schema.orders)
      .set({ ...patch, updatedAt: laterOf(ev.at, order.updatedAt) })
      .where(eq(schema.orders.id, orderId));
    if (patch.totalAmount !== undefined) {
      await countForCustomer(tx, ev, order, { orderId, status: order.status, totalAmount: patch.totalAmount });
    }
    await markApplied(ev.type, orderId, ev.arrivedAt);
    await markOrder(ev, orderId, { full: false });
    return true;
  });
}

export const orderModeChanged: Handler = async (ev) => {
  const { orderId, orderNumber, oldMode } = ev.payload;
  const newMode = pick(ORDER_MODES, ev.payload.newMode);
  if (!newMode) throw new InvalidEventError(`Unknown order mode ${JSON.stringify(ev.payload.newMode)}`);
  const applied = await patchOrder(ev, { orderMode: newMode });
  if (applied) publish("ORDER_MODE_CHANGED", ev.organizationId, ev.outletId, { orderId, orderNumber, oldMode, newMode });
  return applied;
};

export const orderComplimentary: Handler = async (ev) => {
  const { orderId, orderNumber, reason, approvedBy } = ev.payload;
  const applied = await patchOrder(ev, {
    discountLabel: text(`COMPLIMENTARY: ${reason || "Approved"}`, 100),
    totalAmount: "0",
    notes: `Complimentary by ${approvedBy || "Manager"}. Reason: ${reason || ""}`,
  });
  if (applied) publish("ORDER_COMPLIMENTARY", ev.organizationId, ev.outletId, { orderId, orderNumber, reason, approvedBy });
  return applied;
};

// ─── Not about one order ───

export const tableStatusChanged: Handler = async (ev) => {
  const status = pick(schema.tableStatusEnum.enumValues, ev.payload.status);
  if (!status) throw new InvalidEventError(`Unknown table status ${JSON.stringify(ev.payload.status)}`);
  const table = await resolveDiningTable(ev.outletId, ev.payload.tableId, ev.payload.tableName);
  if (!table) return false;
  const change = await db.transaction((tx) => changeTable(tx, ev, table.id, status));
  publishTables(ev, [change]);
  return true;
};

export const menuItemAvailability: Handler = async (ev) => {
  const { menuItemName } = ev.payload;
  const isAvailable = Boolean(ev.payload.isAvailable);
  const id = (await menuItemResolver(ev.organizationId, ev.outletId, [ev.payload]))(ev.payload);
  if (!id) {
    console.warn(`[Sync] ⚠️ MENU_ITEM_AVAILABILITY: "${menuItemName ?? ev.payload.menuItemId}" is not in the cloud menu`);
    return false;
  }
  const applied = await db.transaction(async (tx) => {
    const [item] = await tx
      .select({ id: schema.menuItems.id })
      .from(schema.menuItems)
      .where(and(eq(schema.menuItems.id, id), eq(schema.menuItems.outletId, ev.outletId)))
      .for("update");
    if (!item || (await isOutdated("menu-item", id, ev.arrivedAt))) return false;
    // Cloud time, not till time: other tills ask for "changes since", and must see one uploaded late
    await tx.update(schema.menuItems).set({ isAvailable, updatedAt: new Date() }).where(eq(schema.menuItems.id, id));
    await markApplied("menu-item", id, ev.arrivedAt);
    return true;
  });
  // Not MENU_UPDATED: that would make every POS re-pull the whole menu.
  if (applied) publish("MENU_ITEM_AVAILABILITY", ev.organizationId, ev.outletId, { menuItemId: id, menuItemName, isAvailable });
  return applied;
};

type OnlineStatus = (typeof schema.onlineOrderStatusEnum.enumValues)[number];
/** Which statuses each decision may replace. An automatic timeout rejection can still be overruled by the outlet. */
const ONLINE_FROM = {
  ACCEPTED: ["RECEIVED", "REJECTED"],
  REJECTED: ["RECEIVED", "ACCEPTED", "PREPARING"],
  READY_FOR_PICKUP: ["RECEIVED", "ACCEPTED", "PREPARING", "REJECTED"],
} satisfies Partial<Record<OnlineStatus, OnlineStatus[]>>;

/**
 * Record the outlet's decision on an aggregator order and tell the ERP.
 *
 * The aggregator itself is NOT called from here: Zomato / Swiggy order-status
 * APIs need partner credentials and an approved integration. Until that client
 * is added the status is recorded and surfaced in the ERP, and staff confirm
 * on the aggregator's own tablet as they do today.
 */
export const onlineOrderStatus =
  (status: keyof typeof ONLINE_FROM): Handler =>
  async (ev) => {
    const { onlineOrderId, reason } = ev.payload;
    if (!isUuid(onlineOrderId)) return false; // an online order typed in by hand has no aggregator id
    const id = onlineOrderId.toLowerCase();
    const updated = await db.transaction(async (tx) => {
      const [order] = await tx
        .select()
        .from(schema.onlineOrders)
        .where(
          and(
            eq(schema.onlineOrders.id, id),
            eq(schema.onlineOrders.organizationId, ev.organizationId),
            eq(schema.onlineOrders.outletId, ev.outletId)
          )
        )
        .for("update");
      if (!order || !(ONLINE_FROM[status] as OnlineStatus[]).includes(order.status)) return null;
      if (await isOutdated("online-order", id, ev.arrivedAt)) return null;
      await tx.update(schema.onlineOrders).set({ status, updatedAt: new Date() }).where(eq(schema.onlineOrders.id, id));
      await markApplied("online-order", id, ev.arrivedAt);
      return order;
    });
    if (!updated) return false;
    console.log(`[Sync] 🍔 ${updated.provider} order ${updated.externalOrderId} → ${status} (confirm on the aggregator device: no partner API configured)`);
    publish("ONLINE_ORDER_STATUS", ev.organizationId, ev.outletId, {
      onlineOrderId: id, externalOrderId: updated.externalOrderId, status, reason: reason ?? null,
    });
    return true;
  };
