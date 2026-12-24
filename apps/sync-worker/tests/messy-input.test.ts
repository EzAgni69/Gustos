import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { close, completed, createShop, drained, enabled, getOrder, getTable, newOrder, now, open, send, snapshot, sql, tick, until, type Shop } from "./harness.js";

describe.skipIf(!enabled)("sync worker: messy input", () => {
  let shop: Shop;
  beforeAll(async () => {
    await open();
    shop = await createShop({ tables: 40 });
  });
  afterAll(close);

  describe("messy input", () => {
    it.each([
      ["emoji and very long names", { customerName: "🍕".repeat(400), orderNumber: undefined, waiterName: "w".repeat(999), discountLabel: "d".repeat(500) }],
      ["a phone number with notes in it", { customerPhone: "98765 43210 (call before coming, wife's number)" }],
      ["a NUL byte from a barcode scanner", { notes: "table\u0000 5", customerName: "a\u0000b" }],
      ["amounts beyond the column", { totalAmount: 1e12, subtotal: -1e12 }],
      ["nonsense amounts", { totalAmount: "abc", subtotal: null, taxAmount: undefined, paxCount: 1e15 }],
      ["unknown statuses and modes", { status: "WAT", orderMode: "SPACE", paymentMode: "BARTER" }],
      ["an item listed twice", { dup: true }],
      ["an item that is not on the menu", { ghost: true }],
      ["items that are not a list", { items: "none" }],
      ["dates that are not dates", { createdAt: "yesterday", snapshotAt: "soon" }],
    ])("still stores an order with %s", async (_name, patch: any) => {
      const o = newOrder(shop);
      const s: any = snapshot(o, "PLACED", tick(), patch);
      if ("orderNumber" in patch) s.orderNumber = o.number;
      if (patch.dup) s.items = [...o.lines, o.lines[0]];
      if (patch.ghost) s.items = [{ ...o.lines[0], menuItemId: "item-201", menuItemName: "Ghost" }];
      await send(shop, "ORDER_SNAPSHOT", s, now());
      await drained();
      expect(await getOrder(o.id)).toBeTruthy();
    });

    it("ORDER_COMPLETED with missing amounts and date is still recorded as a sale", async () => {
      const o = newOrder(shop);
      const { taxAmount: _a, discountAmount: _b, completedAt: _c, ...rest } = completed(o, tick());
      await send(shop, "ORDER_COMPLETED", rest, now());
      await drained();
      expect((await getOrder(o.id))?.status).toBe("COMPLETED");
    });

    it("rubbish events do not stop the ones behind them", async () => {
      for (const p of [{}, { orderId: "x" }, { orderId: null, items: [null] }]) {
        for (const type of ["ORDER_SNAPSHOT", "ORDER_COMPLETED", "ORDER_CREATED", "ORDER_CANCELLED", "ITEM_VOIDED", "ORDERS_MERGED", "NEVER_HEARD_OF"]) {
          await send(shop, type, p, tick());
        }
      }
      const o = newOrder(shop);
      await send(shop, "ORDER_SNAPSHOT", snapshot(o, "PLACED", tick()), now());
      await until(async () => !!(await getOrder(o.id)));
      await drained();
    });
  });

  describe("other restaurants on the same cloud", () => {
    it("cannot touch another outlet's table, menu or order items", async () => {
      const other = await createShop();
      const theirs = newOrder(other);
      await send(other, "ORDER_SNAPSHOT", snapshot(theirs, "PLACED", tick()), now());
      await drained();
      await send(shop, "TABLE_STATUS_CHANGED", { tableId: other.tables[0], status: "OCCUPIED" }, tick());
      await send(shop, "MENU_ITEM_AVAILABILITY", { menuItemId: other.items[0]!.id, isAvailable: false }, tick());
      const mine = newOrder(shop);
      mine.lines[0].id = theirs.lines[0].id;
      await send(shop, "ORDER_SNAPSHOT", snapshot(mine, "PLACED", tick()), now());
      await drained(60_000);
      expect(await getTable(other.tables[0]!)).toBe("AVAILABLE");
      expect((await sql`select is_available from menu_items where id = ${other.items[0]!.id}`)[0]!.is_available).toBe(true);
      expect((await sql`select 1 from order_items where order_id = ${theirs.id}`).length).toBe(2);
    });
  });
});
