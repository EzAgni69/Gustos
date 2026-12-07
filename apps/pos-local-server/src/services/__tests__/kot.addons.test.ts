/**
 * Add-ons reach the kitchen: a fired KOT lists an item's add-ons with its
 * modifiers, on the stored KOT item (KDS, reprints, rush slips) and in the
 * live kitchen event.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import * as schema from "@gusto/db-schema/local";
import { createTestDb } from "./test-db.js";

vi.mock("../../db/index.js", () => ({ db: null }));
vi.mock("../../socket/events.js", () => ({
  emitKOTNew: vi.fn(),
  emitKOTStatusUpdate: vi.fn(),
  emitOrderUpdated: vi.fn(),
  emitKOTCancelled: vi.fn(),
  emitKOTRush: vi.fn(),
  emitKOTModification: vi.fn(),
  emitTableStatusChanged: vi.fn(),
}));
vi.mock("../print.service.js", () => ({
  queuePrint: vi.fn().mockResolvedValue(undefined),
  isKotPrintingEnabled: () => false,
}));
vi.mock("../sync.service.js", () => ({ queueSyncEvent: vi.fn() }));
vi.mock("../realtime-uplink.service.js", () => ({
  notifyCloudTableStatus: vi.fn(),
  flushOutbox: vi.fn().mockResolvedValue(undefined),
}));

const dbModule = await import("../../db/index.js");
const eventsModule = await import("../../socket/events.js");
const { generateKOT, kitchenModifiers } = await import("../kot.service.js");

describe("kitchenModifiers", () => {
  it("lists modifiers first, then add-ons with per-unit quantity", () => {
    expect(
      kitchenModifiers({
        modifiers: JSON.stringify(["Jain", "Less spicy"]),
        addOns: JSON.stringify([
          { name: "Mushroom", quantity: 2, unitPrice: 100 },
          { name: "Full Cheese Burst", quantity: 1, unitPrice: 500 },
        ]),
      })
    ).toEqual(["Jain", "Less spicy", "Add Mushroom ×2", "Add Full Cheese Burst"]);
  });

  it("handles missing or malformed JSON", () => {
    expect(kitchenModifiers({ modifiers: null, addOns: null })).toEqual([]);
    expect(kitchenModifiers({ modifiers: "{bad", addOns: JSON.stringify([{ name: "Onion", quantity: 1 }]) })).toEqual(["Add Onion"]);
    expect(kitchenModifiers({ modifiers: JSON.stringify(["Jain"]), addOns: "nope" })).toEqual(["Jain"]);
  });
});

describe("generateKOT with add-ons", () => {
  let db: ReturnType<typeof createTestDb>;

  beforeEach(() => {
    db = createTestDb();
    (dbModule as { db: unknown }).db = db;
    vi.clearAllMocks();
  });

  it("puts add-ons on the KOT item and in the kitchen event", () => {
    const now = new Date().toISOString();
    const orderId = uuid();
    db.insert(schema.orders).values({
      id: orderId,
      outletId: "o",
      organizationId: "org",
      orderNumber: "ORD-1",
      orderMode: "DINE_IN",
      status: "PLACED",
      subtotal: 0,
      discountAmount: 0,
      taxAmount: 0,
      totalAmount: 0,
      tipAmount: 0,
      paxCount: 1,
      isComplimentary: false,
      isSynced: false,
      createdAt: now,
      updatedAt: now,
    }).run();
    db.insert(schema.orderItems).values({
      id: uuid(),
      orderId,
      menuItemId: "m1",
      menuItemName: "Margherita",
      variantName: '12"',
      quantity: 1,
      unitPrice: 900,
      gstRate: "5",
      status: "PLACED",
      modifiers: JSON.stringify(["Jain"]),
      addOns: JSON.stringify([{ name: "Black Olives", quantity: 2, unitPrice: 100, amount: 200 }]),
    }).run();

    const { kotId } = generateKOT(orderId);

    const stored = db.select().from(schema.kotItems).where(eq(schema.kotItems.kotId, kotId)).all();
    expect(JSON.parse(stored[0]!.modifiers!)).toEqual(["Jain", "Add Black Olives ×2"]);

    const emitKOTNew = eventsModule.emitKOTNew as ReturnType<typeof vi.fn>;
    const payload = emitKOTNew.mock.calls[0]![0] as { items: { modifiers: string[] }[] };
    expect(payload.items[0]!.modifiers).toEqual(["Jain", "Add Black Olives ×2"]);
  });
});
