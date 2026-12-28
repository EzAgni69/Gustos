/**
 * Gusto POS Local Server — KOT Service
 *
 * Kitchen Order Ticket generation and status management.
 */

import { eq, and, ne, gte, asc, inArray, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import * as schema from "@gusto/db-schema/local";
import { db } from "../db/index.js";
import { atomicFn } from "../db/tx.js";
import { getNextKOTNumber } from "./sequence.service.js";
import {
  buildKOTReceipt,
  buildModificationKOTReceipt,
  buildCancellationKOTReceipt,
  buildRushKOTReceipt,
  type KOTData,
} from "@gusto/printer";
import {
  emitKOTNew,
  emitKOTStatusUpdate,
  emitOrderUpdated,
  emitKOTCancelled,
  emitKOTRush,
  emitKOTModification,
} from "../socket/events.js";
import { queueSyncEvent } from "./sync.service.js";
import { queuePrint, isKotPrintingEnabled } from "./print.service.js";
import { getOrderChannel } from "./order-channel.js";
import { recalculateOrderTotals } from "./order.service.js";
import { jsonList, optionalText, requiredText } from "../utils/input.js";
import { assertDeletionAllowed } from "./deletion-approval.service.js";

/**
 * What the kitchen should see for an order item: its modifiers followed by its
 * add-ons ("Add Mushroom ×2", quantity per unit of the item). Stored on the
 * KOT item, so the KDS, KOT print, reprints and rush slips all show add-ons.
 */
export function kitchenModifiers(item: { modifiers: string | null; addOns?: string | null }): string[] {
  const out = jsonList<unknown>(item.modifiers).filter((m): m is string => typeof m === "string" && m.trim() !== "");
  for (const a of jsonList<{ name?: unknown; quantity?: unknown } | null>(item.addOns)) {
    const name = typeof a?.name === "string" ? a.name.trim() : "";
    const qty = Number(a?.quantity) || 1;
    if (name) out.push(qty > 1 ? `Add ${name} ×${qty}` : `Add ${name}`);
  }
  return out;
}

function kitchenModifiersJson(item: { modifiers: string | null; addOns?: string | null }): string | null {
  const mods = kitchenModifiers(item);
  return mods.length > 0 ? JSON.stringify(mods) : null;
}


/**
 * Generate a KOT for items in an order that haven't been sent to kitchen yet.
 */
export const generateKOT = atomicFn(function generateKOT(
  orderId: string,
  itemIds?: string[],
  station?: string,
  userId?: string
) {
  const order = db
    .select()
    .from(schema.orders)
    .where(eq(schema.orders.id, orderId))
    .get();

  if (!order) throw new Error("Order not found");
  if (["COMPLETED", "CANCELLED", "MERGED"].includes(order.status)) {
    throw new Error(`Cannot fire a KOT — order is ${order.status.toLowerCase()}`);
  }
  if (order.orderMode === "ONLINE" && order.status === "DRAFT") {
    throw new Error("Accept the online order before sending it to the kitchen");
  }
  itemIds = itemIds ?? undefined;
  if (itemIds !== undefined && (!Array.isArray(itemIds) || itemIds.some((id) => typeof id !== "string"))) {
    throw new Error("itemIds must be a list of item ids");
  }
  station = optionalText(station, "station", 80);

  // Get items that need to be sent to kitchen
  const allItems = db
    .select()
    .from(schema.orderItems)
    .where(eq(schema.orderItems.orderId, orderId))
    .all();

  // Filter to only active (non-voided) items without a kotId (not yet sent), or specific itemIds
  const activeItems = allItems.filter((item) => item.status !== "VOIDED");
  const itemsToSend = itemIds
    ? activeItems.filter((item) => itemIds.includes(item.id) && !item.kotId)
    : activeItems.filter((item) => !item.kotId);

  if (itemsToSend.length === 0) {
    throw new Error("No items to send to kitchen");
  }

  // Create KOT record
  const kotId = uuid();
  const kotNumber = getNextKOTNumber();
  const now = new Date().toISOString();

  db.insert(schema.kitchenOrderTickets)
    .values({
      id: kotId,
      orderId,
      kotNumber,
      station: station ?? null,
      status: "PENDING",
      createdAt: now,
    })
    .run();

  // Create KOT items and link order items
  for (const item of itemsToSend) {
    db.insert(schema.kotItems)
      .values({
        id: uuid(),
        kotId,
        orderItemId: item.id,
        menuItemName: item.menuItemName,
        quantity: item.quantity,
        modifiers: kitchenModifiersJson(item),
        notes: item.notes,
      })
      .run();

    // Mark the order item as linked to this KOT
    db.update(schema.orderItems)
      .set({ kotId })
      .where(eq(schema.orderItems.id, item.id))
      .run();
  }

  // Update order status to IN_PROGRESS
  if (order.status === "DRAFT" || order.status === "PLACED") {
    db.update(schema.orders)
      .set({ status: "IN_PROGRESS", updatedAt: now })
      .where(eq(schema.orders.id, orderId))
      .run();
  }

  // Get table name for KOT
  let tableName: string | undefined;
  if (order.tableId) {
    const table = db
      .select()
      .from(schema.diningTables)
      .where(eq(schema.diningTables.id, order.tableId))
      .get();
    tableName = table?.name;
  }

  // Build KOT print template
  const kotData: KOTData = {
    kotNumber,
    orderNumber: order.orderNumber,
    tableName,
    waiterName: order.waiterName ?? undefined,
    station: station ?? undefined,
    items: itemsToSend.map((item) => {
      const modifiers = kitchenModifiers(item);
      return {
        name: item.menuItemName,
        quantity: item.quantity,
        modifiers: modifiers.length > 0 ? modifiers : undefined,
        notes: item.notes ?? undefined,
      };
    }),
    createdAt: new Date(),
  };

  const printTemplate = buildKOTReceipt(kotData);

  console.log(`🍳 [KOT] ${kotNumber} fired — order ${order.orderNumber}, ${itemsToSend.length} item(s)`);

  // Paper ticket for kitchens that run a printer alongside (or instead of) the KDS
  if (isKotPrintingEnabled()) {
    queuePrint(printTemplate, "KOT", "kitchen").catch((err) => {
      console.warn("[Printer] Could not queue KOT print:", err);
    });
  }

  // Emit Socket.IO event to kitchen
  emitKOTNew({
    kotId,
    kotNumber,
    orderId,
    orderNumber: order.orderNumber,
    ...getOrderChannel(order),
    tableName,
    waiterName: order.waiterName,
    station,
    items: itemsToSend.map((item) => {
      const menuItem = item.menuItemId
        ? db
            .select()
            .from(schema.menuItems)
            .where(eq(schema.menuItems.id, item.menuItemId))
            .get()
        : null;
      return {
        orderItemId: item.id,
        name: item.menuItemName,
        variantName: item.variantName ?? null,
        categoryId: menuItem?.categoryId ?? null,
        quantity: item.quantity,
        modifiers: kitchenModifiers(item),
        notes: item.notes,
      };
    }),
    createdAt: now,
  });

  emitOrderUpdated({
    type: "KOT_GENERATED",
    kotId,
    kotNumber,
    orderId,
    orderNumber: order.orderNumber,
  });

  return {
    kotId,
    kotNumber,
    orderId,
    station,
    items: itemsToSend,
    printTemplate,
    createdAt: now,
  };
});

/**
 * List KOTs with optional status filter (for KDS display).
 */
/**
 * How far back kitchen ticket lists reach. Tickets nobody bumped (kitchens
 * that print KOTs, or forget to bump) stay PENDING/READY forever; without a
 * window the KDS, Expo and Captain lists grow with every day of trading and
 * the POS freezes building them. No table stays open this long.
 */
export const KITCHEN_LIST_WINDOW_HOURS = 12;

/** Rows for `ids`, fetched in chunks (SQLite limits bound parameters). */
function byIds<T>(ids: string[], fetch: (chunk: string[]) => T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += 500) out.push(...fetch(ids.slice(i, i + 500)));
  return out;
}

/**
 * List KOTs for kitchen screens, enriched with items and order info.
 * Only tickets created in the last `windowHours` (default 12).
 * Loads everything in a handful of queries, not several per ticket.
 */
export function listKOTs(status?: string, windowHours: number = KITCHEN_LIST_WINDOW_HOURS) {
  const since = new Date(Date.now() - windowHours * 3600_000).toISOString();
  const T = schema.kitchenOrderTickets;
  const rawKots = db
    .select()
    .from(T)
    .where(status ? and(eq(T.status, status), gte(T.createdAt, since)) : gte(T.createdAt, since))
    .orderBy(asc(T.createdAt))
    .all();

  return enrichTickets(rawKots).filter((kot) => kot.items.length > 0);
}

/**
 * Tickets cancelled as a whole, with what was on them. A kitchen screen that
 * was offline when it happened uses this to tell the cook to stop.
 */
export function listCancelledKOTs(windowHours: number = KITCHEN_LIST_WINDOW_HOURS) {
  const since = new Date(Date.now() - windowHours * 3600_000).toISOString();
  const T = schema.kitchenOrderTickets;
  const rawKots = db
    .select()
    .from(T)
    .where(and(eq(T.status, "CANCELLED"), gte(T.createdAt, since)))
    .orderBy(asc(T.createdAt))
    .all();
  return enrichTickets(rawKots).filter((kot) => kot.cancelledItems.length > 0);
}

/** Adds items, order, table and waiter to ticket rows. */
function enrichTickets(rawKots: Array<typeof schema.kitchenOrderTickets.$inferSelect>) {
  // Exclude standalone MODIFICATION audit slips so KDS only shows the original updated KOT card
  const kots = rawKots.filter((k) => k.kotType !== "MODIFICATION");
  if (kots.length === 0) return [];

  // ── Batch-load everything the tickets refer to ──
  const items = byIds(kots.map((k) => k.id), (chunk) =>
    db.select().from(schema.kotItems).where(inArray(schema.kotItems.kotId, chunk)).orderBy(sql`rowid`).all()
  );
  const itemsByKot = new Map<string, typeof items>();
  for (const item of items) {
    const list = itemsByKot.get(item.kotId);
    if (list) list.push(item);
    else itemsByKot.set(item.kotId, [item]);
  }

  const orders = byIds([...new Set(kots.map((k) => k.orderId))], (chunk) =>
    db.select().from(schema.orders).where(inArray(schema.orders.id, chunk)).all()
  );
  const orderById = new Map(orders.map((o) => [o.id, o]));

  const tableIds = [...new Set(orders.map((o) => o.tableId).filter((id): id is string => !!id))];
  const tables = tableIds.length
    ? byIds(tableIds, (chunk) => db.select().from(schema.diningTables).where(inArray(schema.diningTables.id, chunk)).all())
    : [];
  const tableNameById = new Map(tables.map((t) => [t.id, t.name]));

  const orderItemIds = [...new Set(items.map((i) => i.orderItemId).filter((id): id is string => !!id))];
  const orderItems = orderItemIds.length
    ? byIds(orderItemIds, (chunk) => db.select().from(schema.orderItems).where(inArray(schema.orderItems.id, chunk)).all())
    : [];
  const orderItemById = new Map(orderItems.map((oi) => [oi.id, oi]));

  const menuItemIds = [...new Set(orderItems.map((oi) => oi.menuItemId).filter((id): id is string => !!id))];
  const menuItems = menuItemIds.length
    ? byIds(menuItemIds, (chunk) => db.select().from(schema.menuItems).where(inArray(schema.menuItems.id, chunk)).all())
    : [];
  const categoryByMenuItem = new Map(menuItems.map((m) => [m.id, m.categoryId]));

  // ── Assemble ──
  return kots
    .map((kot) => {
      const order = orderById.get(kot.orderId);
      const tableName = order?.tableId ? tableNameById.get(order.tableId) : undefined;

      const ticketItems = (itemsByKot.get(kot.id) ?? [])
        .map((item) => {
          const orderItem = item.orderItemId ? orderItemById.get(item.orderItemId) ?? null : null;

          return {
            ...item,
            quantity: orderItem ? orderItem.quantity : item.quantity,
            // The order can shrink after portions were ticked off
            readyQuantity: Math.min(item.readyQuantity, orderItem ? orderItem.quantity : item.quantity),
            variantName: orderItem?.variantName ?? null,
            categoryId: (orderItem?.menuItemId ? categoryByMenuItem.get(orderItem.menuItemId) : null) ?? null,
            modifiers: jsonList(item.modifiers),
            voided: orderItem?.status === "VOIDED",
            cancelReason: orderItem?.voidReason ?? null,
          };
        });

      return {
        ...kot,
        orderNumber: order?.orderNumber,
        ...getOrderChannel(order),
        tableName,
        waiterName: order?.waiterName ?? null,
        // Food still to be made. Voided items are listed apart so the KDS can
        // show them crossed out instead of letting them vanish.
        items: ticketItems.filter((i) => !i.voided).map(({ voided: _v, cancelReason: _r, ...item }) => item),
        cancelledItems: ticketItems.filter((i) => i.voided).map(({ voided: _v, ...item }) => item),
      };
    });
}

const KOT_STATUSES: readonly string[] = ["PENDING", "IN_PROGRESS", "READY", "SERVED"];

/**
 * Update KOT status.
 */
export const updateKOTStatus = atomicFn(function updateKOTStatus(
  kotId: string,
  status: "PENDING" | "IN_PROGRESS" | "READY" | "SERVED"
) {
  const kot = db
    .select()
    .from(schema.kitchenOrderTickets)
    .where(eq(schema.kitchenOrderTickets.id, kotId))
    .get();

  if (!kot) throw new Error("KOT not found");
  if (!KOT_STATUSES.includes(status)) {
    throw new Error(`status must be one of ${KOT_STATUSES.join(", ")}`);
  }
  if (kot.status === "CANCELLED") throw new Error("KOT is cancelled");
  if (kot.kotType === "MODIFICATION") throw new Error("Modification slips have no kitchen status");
  if (kot.status === status) {
    return { kotId, status, orderId: kot.orderId };
  }

  db.update(schema.kitchenOrderTickets)
    .set({ status })
    .where(eq(schema.kitchenOrderTickets.id, kotId))
    .run();

  // Get order number for the event
  const order = db
    .select()
    .from(schema.orders)
    .where(eq(schema.orders.id, kot.orderId))
    .get();

  // If all KOTs for this order are READY, update order status to READY
  if (status === "READY") {
    const allKOTs = db
      .select()
      .from(schema.kitchenOrderTickets)
      .where(eq(schema.kitchenOrderTickets.orderId, kot.orderId))
      .all();

    const allReady = allKOTs
      .filter((k) => k.kotType !== "MODIFICATION" && k.status !== "CANCELLED")
      .every((k) => (k.id === kotId ? true : k.status === "READY" || k.status === "SERVED"));

    if (allReady && order?.status !== "COMPLETED" && order?.status !== "CANCELLED") {
      db.update(schema.orders)
        .set({ status: "READY", updatedAt: new Date().toISOString() })
        .where(eq(schema.orders.id, kot.orderId))
        .run();

      emitOrderUpdated({
        type: "ORDER_READY",
        orderId: kot.orderId,
        orderNumber: order?.orderNumber,
      });

      if (order?.orderMode === "ONLINE") {
        const match = order.notes?.match(/onlineOrderId:([^\s|]+)/);
        const onlineOrderId = match ? match[1] : null;
        queueSyncEvent("ONLINE_ORDER_READY", { 
          orderId: kot.orderId, 
          orderNumber: order.orderNumber,
          onlineOrderId 
        });
      }
    }
  }

  // A ticket recalled to the kitchen means the order is no longer ready
  if ((status === "PENDING" || status === "IN_PROGRESS") && order?.status === "READY") {
    db.update(schema.orders)
      .set({ status: "IN_PROGRESS", updatedAt: new Date().toISOString() })
      .where(eq(schema.orders.id, kot.orderId))
      .run();
  }

  // Captains need table / waiter / KOT number to raise a "food ready" pickup alert.
  const tableName = order?.tableId
    ? db.select().from(schema.diningTables).where(eq(schema.diningTables.id, order.tableId)).get()?.name ?? null
    : null;
  emitKOTStatusUpdate(kotId, status, order?.orderNumber ?? "", kot.orderId, {
    kotNumber: kot.kotNumber,
    tableName,
    waiterId: order?.waiterId ?? null,
    waiterName: order?.waiterName ?? null,
    orderMode: order?.orderMode ?? null,
  });
  emitOrderUpdated({
    type: "KOT_STATUS_UPDATED",
    kotId,
    status,
    orderId: kot.orderId,
    orderNumber: order?.orderNumber,
  });

  return { kotId, status, orderId: kot.orderId };
});

// ─── Edge Case KOT Operations ───

/**
 * Items on a KOT that are still live (linked order item not voided), with the
 * current order-item quantity — used for reprint, rush and the POS KOT list.
 */
function getActiveKOTItems(kotId: string) {
  return db
    .select()
    .from(schema.kotItems)
    .where(eq(schema.kotItems.kotId, kotId))
    .all()
    .map((item) => {
      const orderItem = item.orderItemId
        ? db.select().from(schema.orderItems).where(eq(schema.orderItems.id, item.orderItemId)).get()
        : null;
      if (orderItem && orderItem.status === "VOIDED") return null;
      const menuItem = orderItem?.menuItemId
        ? db.select().from(schema.menuItems).where(eq(schema.menuItems.id, orderItem.menuItemId)).get()
        : null;
      return {
        ...item,
        quantity: orderItem ? orderItem.quantity : item.quantity,
        variantName: orderItem?.variantName ?? null,
        categoryId: menuItem?.categoryId ?? null,
      };
    })
    .filter((i): i is NonNullable<typeof i> => i !== null);
}

function getTableName(tableId: string | null | undefined): string | undefined {
  if (!tableId) return undefined;
  return db.select().from(schema.diningTables).where(eq(schema.diningTables.id, tableId)).get()?.name;
}

/**
 * Throw unless the KOT exists and belongs to the given order. Guards the
 * /orders/:orderId/kot/:kotId/* routes against mismatched IDs.
 */
export function assertKOTBelongsToOrder(kotId: string, orderId: string): void {
  const kot = db
    .select({ orderId: schema.kitchenOrderTickets.orderId })
    .from(schema.kitchenOrderTickets)
    .where(eq(schema.kitchenOrderTickets.id, kotId))
    .get();
  if (!kot) throw new Error("KOT not found");
  if (kot.orderId !== orderId) throw new Error("KOT does not belong to this order");
}

/**
 * List the kitchen tickets fired for one order (newest first), for the POS
 * KOT history panel. Modification audit slips are excluded. Cancelled KOTs are
 * included with their original items so staff can see what was cancelled.
 */
export function listKOTsForOrder(orderId: string) {
  return db
    .select()
    .from(schema.kitchenOrderTickets)
    .where(eq(schema.kitchenOrderTickets.orderId, orderId))
    .all()
    .filter((k) => k.kotType !== "MODIFICATION")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((kot) => {
      const items =
        kot.status === "CANCELLED"
          ? db.select().from(schema.kotItems).where(eq(schema.kotItems.kotId, kot.id)).all()
          : getActiveKOTItems(kot.id);
      return {
        id: kot.id,
        kotNumber: kot.kotNumber,
        station: kot.station,
        status: kot.status,
        isRush: kot.isRush,
        cancelReason: kot.cancelReason,
        cancelApprovedBy: kot.cancelApprovedBy,
        cancelledAt: kot.cancelledAt,
        createdAt: kot.createdAt,
        items: items.map((i) => ({
          orderItemId: i.orderItemId,
          name: i.menuItemName,
          quantity: i.quantity,
          modifiers: jsonList(i.modifiers),
          notes: i.notes ?? null,
        })),
      };
    })
    .filter((k) => k.status === "CANCELLED" || k.items.length > 0);
}

/**
 * Reprint a KOT — regenerates print template from existing data.
 * Marks output as "REPRINT" for kitchen clarity.
 */
export const reprintKOT = atomicFn(function reprintKOT(kotId: string) {
  const kot = db
    .select()
    .from(schema.kitchenOrderTickets)
    .where(eq(schema.kitchenOrderTickets.id, kotId))
    .get();

  if (!kot) throw new Error("KOT not found");
  if (kot.status === "CANCELLED") throw new Error("Cannot reprint a cancelled KOT");

  const order = db
    .select()
    .from(schema.orders)
    .where(eq(schema.orders.id, kot.orderId))
    .get();

  const activeReprintItems = getActiveKOTItems(kotId);

  if (activeReprintItems.length === 0) {
    throw new Error("No active items remaining on this KOT to reprint");
  }

  let tableName: string | undefined;
  if (order?.tableId) {
    const table = db
      .select()
      .from(schema.diningTables)
      .where(eq(schema.diningTables.id, order.tableId))
      .get();
    tableName = table?.name;
  }

  // Build reprint KOT template
  const kotData: KOTData = {
    kotNumber: `${kot.kotNumber} (REPRINT)`,
    orderNumber: order?.orderNumber ?? "--",
    tableName,
    waiterName: order?.waiterName ?? undefined,
    station: kot.station ?? undefined,
    items: activeReprintItems.map((item) => ({
      name: item.menuItemName,
      quantity: item.quantity,
      modifiers: jsonList(item.modifiers),
      notes: item.notes ?? undefined,
    })),
    createdAt: new Date(kot.createdAt),
  };

  const printTemplate = buildKOTReceipt(kotData);

  // Physical reprint for the kitchen printer (jammed printer / lost slip)
  queuePrint(printTemplate, "KOT", "kitchen").catch((err) => {
    console.warn("[Printer] Could not queue KOT reprint:", err);
  });

  console.log(`🔄 [KOT] ${kot.kotNumber} reprinted — order ${order?.orderNumber}`);

  // Re-emit to kitchen with reprint flag
  emitKOTNew({
    kotId,
    kotNumber: kot.kotNumber,
    orderId: kot.orderId,
    orderNumber: order?.orderNumber,
    ...getOrderChannel(order),
    tableName,
    waiterName: order?.waiterName,
    station: kot.station,
    isReprint: true,
    items: activeReprintItems.map((item) => ({
      name: item.menuItemName,
      variantName: item.variantName,
      categoryId: item.categoryId,
      quantity: item.quantity,
      modifiers: jsonList(item.modifiers),
      notes: item.notes,
    })),
    createdAt: kot.createdAt,
  });

  return { kotId, kotNumber: kot.kotNumber, printTemplate };
});

/** Unvoided items on a ticket, with the order each one is on now. */
function liveItemsOnTicket(kotId: string) {
  return db
    .select({
      orderItemId: schema.orderItems.id,
      orderId: schema.orderItems.orderId,
      name: schema.orderItems.menuItemName,
      quantity: schema.orderItems.quantity,
      unitPrice: schema.orderItems.unitPrice,
      orderStatus: schema.orders.status,
    })
    .from(schema.kotItems)
    .innerJoin(schema.orderItems, eq(schema.orderItems.id, schema.kotItems.orderItemId))
    .innerJoin(schema.orders, eq(schema.orders.id, schema.orderItems.orderId))
    .where(and(eq(schema.kotItems.kotId, kotId), ne(schema.orderItems.status, "VOIDED")))
    .all();
}

/**
 * Cancel an order's part of a KOT — voids its items on the ticket.
 *
 * Items can be moved to another order after they were fired, so one ticket may
 * hold food for several orders. Only the items of `forOrderId` (default: the
 * order the ticket belongs to) are voided. If another order still has items on
 * the ticket it stays alive under that order and the kitchen gets a correction
 * slip; otherwise the whole ticket is cancelled.
 */
export const cancelKOT = atomicFn(function cancelKOT(
  kotId: string,
  reason: string,
  approvedBy: string,
  userId?: string,
  forOrderId?: string
) {
  const kot = db
    .select()
    .from(schema.kitchenOrderTickets)
    .where(eq(schema.kitchenOrderTickets.id, kotId))
    .get();

  if (!kot) throw new Error("KOT not found");
  reason = requiredText(reason, "reason", 300);
  approvedBy = requiredText(approvedBy, "approvedBy", 120);
  const orderId = forOrderId ?? kot.orderId;
  if (kot.status === "CANCELLED") throw new Error("KOT is already cancelled");
  if (kot.kotType === "MODIFICATION") throw new Error("Modification slips cannot be cancelled");
  const kotOrder = db.select().from(schema.orders).where(eq(schema.orders.id, orderId)).get();
  if (kotOrder?.status === "COMPLETED") {
    throw new Error("Order is already paid — void the settled bill instead");
  }
  const live = liveItemsOnTicket(kotId);
  const own = live.filter((i) => i.orderId === orderId);
  const others = live.filter((i) => i.orderId !== orderId && i.orderStatus !== "CANCELLED");
  if (kotOrder) {
    const value = own.reduce((sum, i) => sum + i.quantity * i.unitPrice, 0);
    assertDeletionAllowed({
      action: "CANCEL_KOT",
      orderId,
      orderNumber: kotOrder.orderNumber,
      organizationId: kotOrder.organizationId,
      outletId: kotOrder.outletId,
      targetId: kotId,
      targetLabel: `KOT ${kot.kotNumber}`,
      amount: value,
    });
  }

  const now = new Date().toISOString();

  // Items voided earlier keep their original void reason / approver
  for (const item of own) {
    db.update(schema.orderItems)
      .set({
        status: "VOIDED",
        voidedAt: now,
        voidReason: `KOT ${kot.kotNumber} cancelled: ${reason}`,
        voidApprovedBy: approvedBy,
        isNcr: true,
      })
      .where(eq(schema.orderItems.id, item.orderItemId))
      .run();
  }

  if (others.length > 0) {
    // Someone else's food is on this ticket: it goes on under their order
    const keeper = others.find((i) => i.orderId === kot.orderId)?.orderId ?? others[0]!.orderId;
    if (keeper !== kot.orderId) {
      db.update(schema.kitchenOrderTickets).set({ orderId: keeper }).where(eq(schema.kitchenOrderTickets.id, kotId)).run();
      db.update(schema.kotStationStatus).set({ orderId: keeper }).where(eq(schema.kotStationStatus.kotId, kotId)).run();
    }
    db.insert(schema.eventLog)
      .values({
        id: uuid(),
        orderId,
        eventType: "KOT_CANCELLED",
        payload: JSON.stringify({ kotId, kotNumber: kot.kotNumber, reason, approvedBy, itemsCancelled: own.length, ticketKeptFor: keeper }),
        userId,
        createdAt: now,
      })
      .run();
    recalculateOrderTotals(orderId);
    if (own.length > 0) {
      generateModificationKOT(
        orderId,
        own.map((i) => ({
          orderItemId: i.orderItemId,
          changeType: "QUANTITY_CHANGE" as const,
          oldValue: `${i.quantity}x ${i.name}`,
          newValue: `CANCELLED (${reason})`,
        })),
        kot.station ?? undefined,
        userId
      );
    }
    emitOrderUpdated({ type: "KOT_CANCELLED", kotId, orderId, orderNumber: kotOrder?.orderNumber });
    if (keeper !== kot.orderId) emitOrderUpdated({ type: "KOT_REASSIGNED", kotId, orderId: keeper });
    console.log(`\n❌ KOT ${kot.kotNumber}: ${own.length} item(s) cancelled, the rest stays for another order (Reason: ${reason})`);
    return { kotId, kotNumber: kot.kotNumber, status: "CANCELLED", reason, ticketKept: true };
  }

  // Cancel the KOT
  db.update(schema.kitchenOrderTickets)
    .set({
      status: "CANCELLED",
      cancelledAt: now,
      cancelReason: reason,
      cancelApprovedBy: approvedBy,
    })
    .where(eq(schema.kitchenOrderTickets.id, kotId))
    .run();

  const kotItemsList = db
    .select()
    .from(schema.kotItems)
    .where(eq(schema.kotItems.kotId, kotId))
    .all();

  db.delete(schema.kotStationStatus).where(eq(schema.kotStationStatus.kotId, kotId)).run();

  const order = db
    .select()
    .from(schema.orders)
    .where(eq(schema.orders.id, orderId))
    .get();

  // Log event
  db.insert(schema.eventLog)
    .values({
      id: uuid(),
      orderId,
      eventType: "KOT_CANCELLED",
      payload: JSON.stringify({
        kotId,
        kotNumber: kot.kotNumber,
        reason,
        approvedBy,
        itemsCancelled: kotItemsList.length,
      }),
      userId,
      createdAt: now,
    })
    .run();

  // The voided items no longer count towards the bill
  recalculateOrderTotals(orderId);
  emitOrderUpdated({ type: "KOT_CANCELLED", kotId, orderId, orderNumber: order?.orderNumber });

  // Emit cancellation to KDS
  emitKOTCancelled({
    kotId,
    kotNumber: kot.kotNumber,
    orderId,
    orderNumber: order?.orderNumber ?? "",
    reason,
  });

  console.log(`\n❌ KOT CANCELLED — ${kot.kotNumber} (Reason: ${reason})`);

  let tableName: string | undefined;
  if (order?.tableId) {
    const table = db
      .select()
      .from(schema.diningTables)
      .where(eq(schema.diningTables.id, order.tableId))
      .get();
    tableName = table?.name;
  }

  // Queue physical cancellation slip for kitchen thermal printer
  const cancelPrintTemplate = buildCancellationKOTReceipt({
    kotNumber: kot.kotNumber,
    orderNumber: order?.orderNumber ?? "--",
    tableName,
    waiterName: order?.waiterName ?? undefined,
    station: kot.station ?? undefined,
    reason,
    approvedBy,
    items: kotItemsList.map((i) => ({ name: i.menuItemName, quantity: i.quantity })),
    createdAt: new Date(now),
  });

  queuePrint(cancelPrintTemplate, "KOT", "kitchen").catch((err) => {
    console.warn("[Printer] Could not queue cancellation KOT print:", err);
  });

  return { kotId, kotNumber: kot.kotNumber, status: "CANCELLED", reason, ticketKept: false };
});

/**
 * Generate a modification KOT — correction slip for post-fire changes.
 * Shows old → new differences for the kitchen.
 */
export const generateModificationKOT = atomicFn(function generateModificationKOT(
  orderId: string,
  modifications: Array<{
    orderItemId: string;
    changeType: "MODIFIER_CHANGE" | "QUANTITY_CHANGE" | "NOTE_CHANGE";
    oldValue?: string;
    newValue?: string;
  }>,
  station?: string,
  userId?: string
) {
  const order = db
    .select()
    .from(schema.orders)
    .where(eq(schema.orders.id, orderId))
    .get();

  if (!order) throw new Error("Order not found");
  if (!Array.isArray(modifications) || modifications.length === 0 || modifications.length > 200) {
    throw new Error("modifications must be a list");
  }
  station = optionalText(station, "station", 80);
  modifications = modifications.map((m) => {
    if (!m || typeof m.orderItemId !== "string") throw new Error("Each modification needs an orderItemId");
    if (!["MODIFIER_CHANGE", "QUANTITY_CHANGE", "NOTE_CHANGE"].includes(m.changeType)) throw new Error("changeType is not valid");
    return {
      ...m,
      oldValue: optionalText(m.oldValue, "oldValue", 300),
      newValue: optionalText(m.newValue, "newValue", 300),
    };
  });

  const kotId = uuid();
  const kotNumber = getNextKOTNumber();
  const now = new Date().toISOString();

  // Create modification KOT record (marked SERVED so it doesn't appear as a duplicate active card on KDS)
  db.insert(schema.kitchenOrderTickets)
    .values({
      id: kotId,
      orderId,
      kotNumber,
      station: station ?? null,
      status: "SERVED",
      kotType: "MODIFICATION",
      createdAt: now,
    })
    .run();

  // Build modification items with change details and update original KOT notes
  const modItems: Array<{ orderItemId: string; itemName: string; changeType: string; oldValue?: string; newValue?: string; originalKotId?: string | null }> = [];
  const targetKotIds = new Set<string>();

  for (const mod of modifications) {
    const orderItem = db
      .select()
      .from(schema.orderItems)
      .where(eq(schema.orderItems.id, mod.orderItemId))
      .get();

    if (!orderItem) continue;

    const modNote = `[${mod.changeType}] ${mod.oldValue ?? ""} → ${mod.newValue ?? ""}`;

    // Also update the original KOT item's note in DB so KDS hydration shows the modification note on the original card
    if (orderItem.kotId) {
      targetKotIds.add(orderItem.kotId);
      const origKotItems = db
        .select()
        .from(schema.kotItems)
        .where(eq(schema.kotItems.kotId, orderItem.kotId))
        .all()
        .filter((ki) => ki.orderItemId === mod.orderItemId);

      for (const origKi of origKotItems) {
        db.update(schema.kotItems)
          .set({
            quantity: orderItem.quantity,
            notes: origKi.notes ? `${origKi.notes} | ${modNote}` : modNote,
          })
          .where(eq(schema.kotItems.id, origKi.id))
          .run();
      }
    }

    db.insert(schema.kotItems)
      .values({
        id: uuid(),
        kotId,
        orderItemId: mod.orderItemId,
        menuItemName: orderItem.menuItemName,
        quantity: orderItem.quantity,
        modifiers: kitchenModifiersJson(orderItem),
        notes: modNote,
      })
      .run();

    modItems.push({
      orderItemId: mod.orderItemId,
      itemName: orderItem.menuItemName,
      changeType: mod.changeType,
      oldValue: mod.oldValue,
      newValue: mod.newValue,
      originalKotId: orderItem.kotId,
    });
  }

  let tableName: string | undefined;
  if (order.tableId) {
    const table = db
      .select()
      .from(schema.diningTables)
      .where(eq(schema.diningTables.id, order.tableId))
      .get();
    tableName = table?.name;
  }

  // Emit to KDS using the original KOT ID so KDS updates the existing card in-place
  const primaryTargetKotId = Array.from(targetKotIds)[0] ?? kotId;
  emitKOTModification({
    kotId: primaryTargetKotId,
    kotNumber,
    orderId,
    orderNumber: order.orderNumber,
    tableName,
    modifications: modItems.map(m => ({
      orderItemId: m.orderItemId,
      kotId: m.originalKotId ?? undefined,
      itemName: m.itemName,
      changeType: m.changeType as "MODIFIER_CHANGE" | "QUANTITY_CHANGE" | "NOTE_CHANGE",
      oldValue: m.oldValue,
      newValue: m.newValue,
    })),
  });

  console.log(`\n✏️ MODIFICATION KOT — ${kotNumber} (Order: ${order.orderNumber})`);
  for (const m of modItems) {
    console.log(`  ${m.itemName}: [${m.changeType}] ${m.oldValue ?? ""} → ${m.newValue ?? ""}`);
  }
  console.log("");

  // Log event
  db.insert(schema.eventLog)
    .values({
      id: uuid(),
      orderId,
      eventType: "MODIFICATION_KOT",
      payload: JSON.stringify({ kotId, kotNumber, modifications: modItems }),
      userId,
      createdAt: now,
    })
    .run();

  // Queue physical modification slip for kitchen thermal printer
  const modPrintTemplate = buildModificationKOTReceipt({
    kotNumber,
    orderNumber: order.orderNumber,
    tableName,
    waiterName: order.waiterName ?? undefined,
    station: station ?? undefined,
    modifications: modItems.map((m) => ({
      itemName: m.itemName,
      changeType: m.changeType as "MODIFIER_CHANGE" | "QUANTITY_CHANGE" | "NOTE_CHANGE",
      oldValue: m.oldValue,
      newValue: m.newValue,
    })),
    createdAt: new Date(now),
  });

  queuePrint(modPrintTemplate, "KOT", "kitchen").catch((err) => {
    console.warn("[Printer] Could not queue modification KOT print:", err);
  });

  return { kotId, kotNumber, kotType: "MODIFICATION", modifications: modItems };
});

/**
 * Mark a KOT as Rush / Priority.
 * Kitchen receives an urgent alert on KDS.
 */
export const markRush = atomicFn(function markRush(kotId: string, userId?: string, rushedBy?: string) {
  const kot = db
    .select()
    .from(schema.kitchenOrderTickets)
    .where(eq(schema.kitchenOrderTickets.id, kotId))
    .get();

  if (!kot) throw new Error("KOT not found");
  if (kot.status === "CANCELLED") throw new Error("Cannot rush a cancelled KOT");
  if (kot.status === "READY" || kot.status === "SERVED") throw new Error("KOT is already ready/served");

  const activeItems = getActiveKOTItems(kotId);
  if (activeItems.length === 0) throw new Error("No active items remaining on this KOT to rush");

  db.update(schema.kitchenOrderTickets)
    .set({ isRush: true })
    .where(eq(schema.kitchenOrderTickets.id, kotId))
    .run();

  const order = db
    .select()
    .from(schema.orders)
    .where(eq(schema.orders.id, kot.orderId))
    .get();

  const tableName = getTableName(order?.tableId);

  emitKOTRush({
    kotId,
    kotNumber: kot.kotNumber,
    orderId: kot.orderId,
    orderNumber: order?.orderNumber ?? "",
    tableName,
  });

  // Urgent slip for the kitchen printer
  const rushTemplate = buildRushKOTReceipt({
    kotNumber: kot.kotNumber,
    orderNumber: order?.orderNumber ?? "--",
    tableName,
    waiterName: order?.waiterName ?? undefined,
    station: kot.station ?? undefined,
    rushedBy,
    items: activeItems.map((item) => ({
      name: item.menuItemName,
      quantity: item.quantity,
      variantName: item.variantName ?? undefined,
      modifiers: jsonList(item.modifiers),
      notes: item.notes ?? undefined,
    })),
    createdAt: new Date(kot.createdAt),
  });
  queuePrint(rushTemplate, "KOT", "kitchen").catch((err) => {
    console.warn("[Printer] Could not queue RUSH KOT print:", err);
  });

  // Log event
  db.insert(schema.eventLog)
    .values({
      id: uuid(),
      orderId: kot.orderId,
      eventType: "KOT_RUSH",
      payload: JSON.stringify({ kotId, kotNumber: kot.kotNumber }),
      userId,
      createdAt: new Date().toISOString(),
    })
    .run();

  console.log(`\n🔥 RUSH KOT — ${kot.kotNumber} (Order: ${order?.orderNumber})`);

  return { kotId, kotNumber: kot.kotNumber, isRush: true };
});
