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
const { generateKOT, listKOTs, updateKOTStatus, KITCHEN_LIST_WINDOW_HOURS } = await import("../kot.service.js");
const { getExpoBoard } = await import("../expo.service.js");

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

  it("handles more tickets than SQLite allows in one query (chunked lookups)", () => {
    for (let i = 0; i < 520; i++) fireTicket({ quantity: 1 });
    const listed = listKOTs("PENDING");
    expect(listed).toHaveLength(520);
    expect(listed.every((k) => k.items.length === 1)).toBe(true);
  }, 60_000); // 520 orders through the real order flow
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
