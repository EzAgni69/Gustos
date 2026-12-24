import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { close, completed, createShop, drained, enabled, getOrder, getTable, newOrder, now, open, send, snapshot, sql, tick, type Shop } from "./harness.js";

describe.skipIf(!enabled)("sync worker: ordering", () => {
  let shop: Shop;
  beforeAll(async () => {
    await open();
    shop = await createShop({ tables: 40 });
  });
  afterAll(close);
  let nextTable = 0;
  const table = () => shop.tables[nextTable++]!;

  // A retry, or five jobs running at once, finishes events in the wrong order
  describe("events that finish out of order", () => {
    it("late ORDER_COMPLETED does not bring back a voided bill", async () => {
      const o = newOrder(shop);
      const paid = tick();
      await send(shop, "ORDER_SNAPSHOT", snapshot(o, "CANCELLED", tick()), now());
      await drained();
      await send(shop, "ORDER_COMPLETED", completed(o, paid), paid);
      await drained();
      expect((await getOrder(o.id))!.status).toBe("CANCELLED");
    });

    it("late ORDER_CREATED does not re-occupy the table of a paid order", async () => {
      const o = newOrder(shop, table());
      const created = tick();
      await send(shop, "ORDER_SNAPSHOT", snapshot(o, "COMPLETED", tick()), now());
      await drained();
      await send(shop, "ORDER_CREATED", { orderId: o.id, orderNumber: o.number, orderMode: "DINE_IN", tableId: o.table }, created);
      await drained();
      expect(await getTable(o.table!)).toBe("AVAILABLE");
    });

    it("late ORDER_COMPLETED does not free a table the next guests sit at", async () => {
      const seat = table();
      const [a, b] = [newOrder(shop, seat), newOrder(shop, seat)];
      const paid = tick();
      await send(shop, "ORDER_SNAPSHOT", snapshot(b, "PLACED", tick()), now());
      await drained();
      await send(shop, "ORDER_COMPLETED", completed(a, paid), paid);
      await drained();
      expect(await getTable(seat)).toBe("OCCUPIED");
    });

    it("late table status does not overwrite a newer one", async () => {
      const seat = table();
      const early = tick();
      await send(shop, "TABLE_STATUS_CHANGED", { tableId: seat, status: "AVAILABLE" }, tick());
      await drained();
      await send(shop, "TABLE_STATUS_CHANGED", { tableId: seat, status: "OCCUPIED" }, early);
      await drained();
      expect(await getTable(seat)).toBe("AVAILABLE");
    });

    it.each([
      ["ORDER_CANCELLED", {}],
      ["ORDER_COMPLIMENTARY", { reason: "x", approvedBy: "y" }],
      ["ORDER_MODE_CHANGED", { oldMode: "TAKEAWAY", newMode: "DELIVERY" }],
    ])("late %s does not change a newer order", async (type, extra) => {
      const o = newOrder(shop);
      const early = tick();
      await send(shop, "ORDER_SNAPSHOT", snapshot(o, "COMPLETED", tick()), now());
      await drained();
      const before = await getOrder(o.id);
      await send(shop, type, { orderId: o.id, orderNumber: o.number, ...extra }, early);
      await drained();
      expect(await getOrder(o.id)).toEqual(before);
    });

    it("late partial void does not restore an older quantity", async () => {
      const o = newOrder(shop, null, 1);
      const early = tick();
      await send(shop, "ORDER_SNAPSHOT", snapshot(o, "PLACED", tick()), now());
      await drained();
      await send(shop, "ITEM_VOIDED", { orderId: o.id, itemId: o.lines[0].id, voidQuantity: 1, remainingQuantity: 2 }, early);
      await drained();
      const [row] = await sql`select quantity from order_items where id = ${o.lines[0].id}`;
      expect(row!.quantity).toBe(1);
    });

    it("two different changes that swap places both count; an older one of the same kind does not", async () => {
      const o = newOrder(shop, null, 5);
      await send(shop, "ORDER_SNAPSHOT", snapshot(o, "PLACED", tick()), now());
      await drained();
      const [first, second, third] = [tick(), tick(), tick()];
      const left = (remainingQuantity: number, at: number) =>
        send(shop, "ITEM_VOIDED", { orderId: o.id, itemId: o.lines[0].id, voidQuantity: 1, remainingQuantity }, at);
      await send(shop, "ORDER_MODE_CHANGED", { orderId: o.id, newMode: "DELIVERY" }, third);
      await drained();
      await left(3, second);
      await drained();
      await left(4, first);
      await drained();
      const [row] = await sql`select quantity from order_items where id = ${o.lines[0].id}`;
      expect([row!.quantity, (await getOrder(o.id))!.order_mode]).toEqual([3, "DELIVERY"]);
    });

    it("a late snapshot of a merged order does not take its items back", async () => {
      const [src, dst] = [newOrder(shop), newOrder(shop)];
      const before = tick();
      const merged = { ...dst, lines: [...dst.lines, ...src.lines] };
      await send(shop, "ORDER_SNAPSHOT", snapshot(merged, "PLACED", tick()), now());
      await drained();
      await send(shop, "ORDER_SNAPSHOT", snapshot(src, "PLACED", before), before);
      await drained();
      await send(shop, "ORDER_SNAPSHOT", snapshot({ ...src, lines: [] }, "MERGED", tick()), now());
      await drained();
      expect((await sql`select 1 from order_items where order_id = ${dst.id}`).length).toBe(4);
    });

    it("30 rushed updates of one brand-new order end on the last one", async () => {
      for (let round = 0; round < 5; round++) {
        const o = newOrder(shop);
        const jobs = [];
        for (let i = 1; i <= 30; i++) {
          o.lines[0].quantity = i;
          jobs.push(send(shop, "ORDER_SNAPSHOT", structuredClone(snapshot(o, i === 30 ? "COMPLETED" : "PLACED", tick(1))), now()));
        }
        await Promise.all(jobs);
        await drained();
        const [row] = await sql`select quantity from order_items where id = ${o.lines[0].id}`;
        expect([(await getOrder(o.id))!.status, row!.quantity]).toEqual(["COMPLETED", 30]);
        expect((await sql`select 1 from invoices where order_id = ${o.id}`).length).toBe(1);
      }
    });
  });
});
