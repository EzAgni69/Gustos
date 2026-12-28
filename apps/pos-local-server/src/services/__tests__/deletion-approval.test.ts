/**
 * Main-branch approval for deletions — service tests on a real in-memory
 * SQLite built from the production migrations.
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
const { generateKOT, cancelKOT } = await import("../kot.service.js");
const { processCheckout } = await import("../checkout.service.js");
const { voidSettledOrder } = await import("../settlement.service.js");
const approval = await import("../deletion-approval.service.js");

type TestDb = ReturnType<typeof createTestDb>;
let db: TestDb;

function setLock(on: boolean) {
  db.update(schema.outletConfig).set({ requireDeletionApproval: on }).run();
}

beforeEach(() => {
  db = createTestDb();
  holder.db = db;
  const now = new Date().toISOString();
  db.insert(schema.outletConfig)
    .values({ id: "cfg", outletId: "outlet", outletName: "Branch", address: "x", updatedAt: now })
    .run();
  db.insert(schema.diningTables)
    .values({ id: "t1", outletId: "outlet", name: "T1", capacity: 4, status: "AVAILABLE", sortOrder: 1 })
    .run();
  db.insert(schema.menuCategories).values({ id: "cat", outletId: "outlet", name: "Mains" }).run();
  db.insert(schema.menuItems)
    .values({ id: "pizza", categoryId: "cat", outletId: "outlet", name: "Margherita", price: 200, gstRate: "5", createdAt: now, updatedAt: now })
    .run();
  setLock(true);
});

const pizza = (quantity = 1) => ({ menuItemId: "pizza", menuItemName: "Margherita", quantity, unitPrice: 200, gstRate: "5" as const });

function firedOrder(qty = 2) {
  const order = orders.createOrder({ orderMode: "DINE_IN", tableId: "t1" })!;
  orders.addItemsToOrder(order.id, [pizza(qty)]);
  generateKOT(order.id);
  return orders.getOrderById(order.id)!;
}

function outbox(eventType: string) {
  return db
    .select()
    .from(schema.syncOutbox)
    .all()
    .filter((e) => e.eventType === eventType)
    .map((e) => JSON.parse(e.payload));
}

function requests() {
  return db.select().from(schema.deletionRequests).all();
}

function decide(requestId: string, decision: "APPROVED" | "REJECTED") {
  return approval.applyDeletionDecision({ requestId, decision, decidedByName: "Owner" });
}

/** What the route does when a service refuses: file the request. */
function attempt(fn: () => unknown, reason = "Customer left") {
  try {
    fn();
    return null;
  } catch (err) {
    if (!(err instanceof approval.ApprovalRequiredError)) throw err;
    return approval.requestDeletionApproval(err.details, { reason, user: { id: "u1", name: "Rahul", role: "CASHIER" } }).request;
  }
}

describe("branch lock off", () => {
  it("cancels fired orders directly, as before", () => {
    setLock(false);
    const order = firedOrder();
    orders.cancelOrder(order.id);
    expect(orders.getOrderById(order.id)!.status).toBe("CANCELLED");
    expect(requests()).toHaveLength(0);
  });
});

describe("branch lock on", () => {
  it("still allows changes before the kitchen has the order", () => {
    const order = orders.createOrder({ orderMode: "TAKEAWAY" })!;
    orders.addItemsToOrder(order.id, [pizza(3)]);
    const itemId = orders.getOrderById(order.id)!.items[0]!.id;
    orders.updateItemQuantity(order.id, itemId, 1);
    orders.cancelOrder(order.id);
    expect(orders.getOrderById(order.id)!.status).toBe("CANCELLED");
    expect(requests()).toHaveLength(0);
  });

  it("refuses to cancel a fired order and files one request, sent to the cloud", () => {
    const order = firedOrder();
    const req = attempt(() => orders.cancelOrder(order.id, "u1", { reason: "Customer left" }))!;

    expect(req.action).toBe("CANCEL_ORDER");
    expect(req.amount).toBeGreaterThan(0);
    const after = orders.getOrderById(order.id)!;
    expect(after.status).not.toBe("CANCELLED");
    expect(after.kots.every((k: { status: string }) => k.status !== "CANCELLED")).toBe(true);

    // Asking again while pending does not duplicate it
    const again = attempt(() => orders.cancelOrder(order.id))!;
    expect(again.id).toBe(req.id);
    expect(requests()).toHaveLength(1);
    expect(outbox("DELETION_REQUESTED")).toHaveLength(1);
    expect(outbox("DELETION_REQUESTED")[0]).toMatchObject({ requestId: req.id, orderId: order.id, action: "CANCEL_ORDER", reason: "Customer left" });
  });

  it("carries out an approved cancellation and reports it back", () => {
    const order = firedOrder();
    const req = attempt(() => orders.cancelOrder(order.id))!;

    expect(decide(req.id, "APPROVED")).toBe("approved and applied");
    const after = orders.getOrderById(order.id)!;
    expect(after.status).toBe("CANCELLED");
    expect(after.kots.every((k: { status: string }) => k.status === "CANCELLED")).toBe(true);
    expect(requests()[0]!.status).toBe("APPLIED");
    expect(outbox("DELETION_RESOLVED")[0]).toMatchObject({ requestId: req.id, status: "APPLIED" });
    // A repeated decision is ignored
    expect(decide(req.id, "APPROVED")).toMatch(/already applied/);
  });

  it("leaves the order untouched when the main branch rejects", () => {
    const order = firedOrder();
    const req = attempt(() => orders.cancelOrder(order.id))!;
    expect(decide(req.id, "REJECTED")).toBe("rejected");
    expect(orders.getOrderById(order.id)!.status).not.toBe("CANCELLED");
    expect(requests()[0]!.status).toBe("REJECTED");
    // A new request can be made after a rejection
    const second = attempt(() => orders.cancelOrder(order.id))!;
    expect(second.id).not.toBe(req.id);
  });

  it("voids a fired item only after approval, with the requested quantity", () => {
    const order = firedOrder(3);
    const itemId = order.items[0]!.id;
    const req = attempt(() => orders.voidItem(order.id, itemId, "Spilled", "Priya", "u1", 1))!;
    expect(req).toMatchObject({ action: "VOID_ITEM", targetId: itemId, quantity: 1, amount: 200, approvedByLocal: null });
    expect(orders.getOrderById(order.id)!.items.find((i: { id: string }) => i.id === itemId)!.quantity).toBe(3);

    decide(req.id, "APPROVED");
    const live = orders.getOrderById(order.id)!.items.filter((i: { status: string }) => i.status !== "VOIDED");
    expect(live.reduce((n: number, i: { quantity: number }) => n + i.quantity, 0)).toBe(2);
  });

  it("treats reducing or removing a fired item as a void that needs approval", () => {
    const order = firedOrder(3);
    const itemId = order.items[0]!.id;
    const reduce = attempt(() => orders.updateItemQuantity(order.id, itemId, 1))!;
    expect(reduce).toMatchObject({ action: "VOID_ITEM", quantity: 2 });

    // Removing the line is a full void (a different request from the partial one)
    approval.applyDeletionDecision({ requestId: reduce.id, decision: "REJECTED" });
    const remove = attempt(() => orders.removeItem(order.id, itemId))!;
    expect(remove).toMatchObject({ action: "VOID_ITEM", quantity: 3 });
    expect(orders.getOrderById(order.id)!.items[0]!.status).not.toBe("VOIDED");
  });

  it("needs approval to cancel a KOT", () => {
    const order = firedOrder();
    const kotId = order.kots[0]!.id;
    const req = attempt(() => cancelKOT(kotId, "Wrong table", "Priya"))!;
    expect(req).toMatchObject({ action: "CANCEL_KOT", targetId: kotId, amount: 400 });
    decide(req.id, "APPROVED");
    expect(orders.getOrderById(order.id)!.kots[0]!.status).toBe("CANCELLED");
  });

  it("needs approval to void a paid cash bill", () => {
    const order = firedOrder();
    processCheckout(order.id, { paymentMode: "CASH" });
    const req = attempt(() => voidSettledOrder(order.id, { reason: "Wrong bill", approvedBy: "Priya" }), "Wrong bill")!;
    expect(req).toMatchObject({ action: "VOID_SETTLED_BILL", approvedByLocal: null });
    expect(orders.getOrderById(order.id)!.status).toBe("COMPLETED");
    expect(outbox("DELETION_REQUESTED")[0]).toMatchObject({ paymentMode: "CASH" });

    decide(req.id, "APPROVED");
    expect(orders.getOrderById(order.id)!.status).toBe("CANCELLED");
    const invoice = db.select().from(schema.invoices).where(eq(schema.invoices.orderId, order.id)).get()!;
    expect(invoice.receiptStatus).toBe("VOIDED");
  });

  it("records an approval that can no longer be applied as FAILED", () => {
    const order = firedOrder();
    const itemId = order.items[0]!.id;
    const req = attempt(() => orders.voidItem(order.id, itemId, "Spilled", "Priya"))!;
    processCheckout(order.id, { paymentMode: "CASH" }); // paid while waiting

    expect(decide(req.id, "APPROVED")).toMatch(/could not be applied/);
    expect(requests()[0]!.status).toBe("FAILED");
    expect(orders.getOrderById(order.id)!.status).toBe("COMPLETED");
    expect(outbox("DELETION_RESOLVED")[0]).toMatchObject({ status: "FAILED" });
  });

  it("lets ERP-initiated cancels through (the cloud checks those itself)", () => {
    const order = firedOrder();
    orders.cancelOrder(order.id, "cloud-erp", { force: true });
    expect(orders.getOrderById(order.id)!.status).toBe("CANCELLED");
    expect(requests()).toHaveLength(0);
  });
});
