/**
 * Kitchen ticket lists (KDS, Expo, Captain) — what they include and how they
 * scale. A POS keeps every ticket it ever made, and tickets nobody bumps stay
 * PENDING/READY forever, so the lists must not grow with days of trading.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import * as schema from "@gusto/db-schema/local";
import { createTestDb } from "./test-db.js";

const holder = vi.hoisted(() => ({ db: null as unknown }));

vi.mock("../../db/index.js", () => ({
  get db() {
    return holder.db;
  },
}));

vi.mock("../../socket/events.js", () => {
  const noop = () => {};
  return {
    emitKOTNew: noop,
    emitKOTStatusUpdate: noop,
    emitOrderUpdated: noop,
    emitKOTCancelled: noop,
    emitKOTRush: noop,
    emitKOTModification: noop,
    emitTableStatusChanged: noop,
    emitOrderModeChanged: noop,
    emitOrderItemsMoved: noop,
    emitOnlineOrderReceived: noop,
    emitKOTStationStatus: noop,
    emitKOTItemProgress: noop,
    emitExpoOrderReady: noop,
    emitExpoOrderRecalled: noop,
  };
});

vi.mock("../print.service.js", () => ({
  queuePrint: vi.fn().mockResolvedValue(undefined),
  isKotPrintingEnabled: () => false,
}));

vi.mock("../realtime-uplink.service.js", () => ({
  notifyCloudTableStatus: vi.fn(),
  flushOutbox: vi.fn().mockResolvedValue(undefined),
}));

const orders = await import("../order.service.js");
const { generateKOT, cancelKOT, listKOTs, listCancelledKOTs, updateKOTStatus, KITCHEN_LIST_WINDOW_HOURS } = await import("../kot.service.js");
const { getExpoBoard, setItemProgress, markStationReady, recallStation, clearProgress } = await import("../expo.service.js");

type TestDb = ReturnType<typeof createTestDb>;
let db: TestDb;

beforeEach(() => {
  db = createTestDb();
  holder.db = db;
  db.insert(schema.diningTables)
    .values({ id: "t1", outletId: "outlet", name: "T1", capacity: 4, status: "AVAILABLE", sortOrder: 1 })
    .run();
  db.insert(schema.menuCategories).values({ id: "cat-pizza", outletId: "outlet", name: "Pizza" }).run();
  const now = new Date().toISOString();
  db.insert(schema.menuItems)
    .values({ id: "pizza", categoryId: "cat-pizza", outletId: "outlet", name: "Margherita", price: 200, gstRate: "5", createdAt: now, updatedAt: now })
    .run();
});

function fireTicket(opts: { tableId?: string; quantity?: number; variantName?: string } = {}) {
  const order = orders.createOrder(opts.tableId ? { orderMode: "DINE_IN", tableId: opts.tableId } : { orderMode: "TAKEAWAY" })!;
  orders.addItemsToOrder(order.id, [
    { menuItemId: "pizza", menuItemName: "Margherita", quantity: opts.quantity ?? 2, unitPrice: 200, gstRate: "5", variantName: opts.variantName, modifiers: ["No onion"] },
  ]);
  return { order, kot: generateKOT(order.id) };
}

function ageTicket(kotId: string, hours: number) {
  const createdAt = new Date(Date.now() - hours * 3600_000).toISOString();
  db.update(schema.kitchenOrderTickets).set({ createdAt }).where(eq(schema.kitchenOrderTickets.id, kotId)).run();
}

describe("kitchen ticket list", () => {
  it("returns a ticket with its items, order number, table and category", () => {
    const { order, kot } = fireTicket({ tableId: "t1", variantName: "12 inch" });
    const [listed] = listKOTs("PENDING");

    expect(listed).toMatchObject({
      id: kot.kotId,
      orderNumber: order.orderNumber,
      tableName: "T1",
      status: "PENDING",
    });
    expect(listed!.items).toHaveLength(1);
    expect(listed!.items[0]).toMatchObject({
      menuItemName: "Margherita",
      quantity: 2,
      variantName: "12 inch",
      categoryId: "cat-pizza",
      modifiers: ["No onion"],
    });
  });

  it("leaves out tickets older than the kitchen window, whatever their status", () => {
    const old = fireTicket();
    const recent = fireTicket();
    ageTicket(old.kot.kotId, KITCHEN_LIST_WINDOW_HOURS + 1);

    expect(listKOTs("PENDING").map((k) => k.id)).toEqual([recent.kot.kotId]);
    expect(listKOTs().map((k) => k.id)).toEqual([recent.kot.kotId]);
  });

  it("keeps a ticket that is just inside the window", () => {
    const { kot } = fireTicket();
    ageTicket(kot.kotId, KITCHEN_LIST_WINDOW_HOURS - 1);
    expect(listKOTs("PENDING").map((k) => k.id)).toEqual([kot.kotId]);
  });

  it("lists tickets oldest first and keeps each ticket's own items", () => {
    const a = fireTicket({ quantity: 1 });
    const b = fireTicket({ quantity: 3 });
    ageTicket(b.kot.kotId, 2);
    ageTicket(a.kot.kotId, 1);

    const listed = listKOTs("PENDING");
    expect(listed.map((k) => k.id)).toEqual([b.kot.kotId, a.kot.kotId]);
    expect(listed.map((k) => k.items[0]!.quantity)).toEqual([3, 1]);
  });

  it("leaves voided items out and drops a ticket with nothing left", () => {
    const { order, kot } = fireTicket();
    const itemId = db.select().from(schema.orderItems).where(eq(schema.orderItems.orderId, order.id)).get()!.id;
    db.update(schema.orderItems).set({ status: "VOIDED" }).where(eq(schema.orderItems.id, itemId)).run();

    expect(listKOTs("PENDING").find((k) => k.id === kot.kotId)).toBeUndefined();
  });

  it("lists a voided item apart, with its reason, while the rest is still cooking", () => {
    const { order } = fireTicket({ tableId: "t1" });
    orders.addItemsToOrder(order.id, [
      { menuItemId: "pizza", menuItemName: "Margherita", quantity: 1, unitPrice: 200, gstRate: "5" },
      { menuItemId: "pizza", menuItemName: "Marinara", quantity: 1, unitPrice: 200, gstRate: "5" },
    ]);
    const second = generateKOT(order.id);
    const gone = second.items.find((i) => i.menuItemName === "Margherita")!;
    orders.voidItem(order.id, gone.id, "Guest changed mind", "Priya");

    const listed = listKOTs("PENDING").find((k) => k.id === second.kotId)!;
    expect(listed.items.map((i) => i.menuItemName)).toEqual(["Marinara"]);
    expect(listed.cancelledItems).toHaveLength(1);
    expect(listed.cancelledItems[0]).toMatchObject({ orderItemId: gone.id, cancelReason: "Guest changed mind" });
    expect(listCancelledKOTs()).toEqual([]);
  });

  it("lists a cancelled ticket with what was on it, and not among the active ones", () => {
    const { kot } = fireTicket({ tableId: "t1" });
    cancelKOT(kot.kotId, "Guest left", "Priya");

    expect(listKOTs()).toEqual([]);
    const [cancelled] = listCancelledKOTs();
    expect(cancelled).toMatchObject({ id: kot.kotId, cancelReason: "Guest left", tableName: "T1", items: [] });
    expect(cancelled!.cancelledItems[0]).toMatchObject({ menuItemName: "Margherita", quantity: 2 });

    ageTicket(kot.kotId, KITCHEN_LIST_WINDOW_HOURS + 1);
    expect(listCancelledKOTs()).toEqual([]);
  });

  it("carries the waiter's name", () => {
    const { order } = fireTicket();
    db.update(schema.orders).set({ waiterName: "Asha" }).where(eq(schema.orders.id, order.id)).run();
    expect(listKOTs("PENDING")[0]!.waiterName).toBe("Asha");
  });

  it("handles more tickets than SQLite allows in one query (chunked lookups)", () => {
    for (let i = 0; i < 520; i++) fireTicket({ quantity: 1 });
    const listed = listKOTs("PENDING");
    expect(listed).toHaveLength(520);
    expect(listed.every((k) => k.items.length === 1)).toBe(true);
  }, 60_000); // 520 orders through the real order flow
});

describe("ticked-off portions", () => {
  function twoStations() {
    const order = orders.createOrder({ orderMode: "DINE_IN", tableId: "t1" })!;
    orders.addItemsToOrder(order.id, [
      { menuItemId: "pizza", menuItemName: "Margherita", quantity: 4, unitPrice: 200, gstRate: "5" },
      { menuItemId: "pizza", menuItemName: "Penne Pasta", quantity: 2, unitPrice: 200, gstRate: "5" },
    ]);
    const kot = generateKOT(order.id);
    const id = (name: string) => kot.items.find((i) => i.menuItemName === name)!.id;
    return { order, kotId: kot.kotId, pizza: id("Margherita"), pasta: id("Penne Pasta") };
  }
  const done = (kotId: string) =>
    Object.fromEntries(listKOTs().find((k) => k.id === kotId)!.items.map((i) => [i.menuItemName, i.readyQuantity]));

  it("are listed, and never exceed what is ordered", () => {
    const { order, kotId, pizza } = twoStations();
    setItemProgress(kotId, { [pizza]: 3 });
    expect(done(kotId)).toEqual({ Margherita: 3, "Penne Pasta": 0 });
    setItemProgress(kotId, { [pizza]: 99 });
    expect(done(kotId).Margherita).toBe(4);
    orders.updateItemQuantity(order.id, pizza, 2);
    expect(done(kotId).Margherita).toBe(2);
  });

  it("follow a station finishing and taking back its part", () => {
    const { kotId, pasta } = twoStations();
    setItemProgress(kotId, { [pasta]: 1 });
    markStationReady(kotId, "pizza-oven");
    expect(done(kotId)).toEqual({ Margherita: 4, "Penne Pasta": 1 });
    recallStation(kotId, "pizza-oven");
    expect(done(kotId)).toEqual({ Margherita: 0, "Penne Pasta": 1 });

    updateKOTStatus(kotId, "READY");
    recallStation(kotId, "pasta-starters");
    expect(done(kotId)).toEqual({ Margherita: 4, "Penne Pasta": 0 });
    clearProgress(kotId);
    expect(done(kotId)).toEqual({ Margherita: 0, "Penne Pasta": 0 });
  });

  it("are shared out when a line is split", () => {
    const { order, kotId, pizza } = twoStations();
    setItemProgress(kotId, { [pizza]: 3 });
    orders.splitOrderItemQuantity(order.id, pizza, 2);
    const lines = listKOTs().find((k) => k.id === kotId)!.items.filter((i) => i.menuItemName === "Margherita");
    expect(lines.map((i) => [i.quantity, i.readyQuantity]).sort()).toEqual([[2, 1], [2, 2]]);
  });

  it("refuses nonsense and cancelled tickets", () => {
    const { kotId, pizza } = twoStations();
    for (const bad of [undefined, null, [], "x", {}, { other: 1 }, { [pizza]: -1 }, { [pizza]: 1.5 }, { [pizza]: "2" }]) {
      expect(() => setItemProgress(kotId, bad), JSON.stringify(bad)).toThrow();
    }
    cancelKOT(kotId, "Guest left", "Priya");
    expect(() => setItemProgress(kotId, { [pizza]: 1 })).toThrow(/cancelled/);
  });
});

describe("Expo board", () => {
  it("ignores READY tickets from before the kitchen window (never bumped at the pass)", () => {
    const old = fireTicket();
    updateKOTStatus(old.kot.kotId, "READY");
    ageTicket(old.kot.kotId, KITCHEN_LIST_WINDOW_HOURS + 24);
    const recent = fireTicket();

    const board = getExpoBoard();
    expect(board.map((o) => o.orderId)).toEqual([recent.order.id]);
  });
});

describe("database indexes the kitchen lists rely on", () => {
  it("exist after migrations", () => {
    const names = (db as unknown as { $client: { prepare: (s: string) => { all: () => Array<{ name: string }> } } }).$client
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all()
      .map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "kot_status_created_idx",
        "kot_order_idx",
        "kot_items_kot_idx",
        "order_items_order_idx",
        "invoices_order_idx",
        "sync_outbox_status_created_idx",
        "sync_outbox_payload_key_idx",
      ])
    );
  });
});
