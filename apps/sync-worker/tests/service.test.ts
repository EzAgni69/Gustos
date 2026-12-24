import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { close, completed, createShop, drained, enabled, getOrder, getStock, getTable, newOrder, now, open, send, snapshot, sql, tick, until, uuid, webhooks, type Shop } from "./harness.js";

describe.skipIf(!enabled)("sync worker: service", () => {
  let shop: Shop;
  beforeAll(async () => {
    await open();
    shop = await createShop({ tables: 40 });
  });
  afterAll(close);
  let nextTable = 0;
  const table = () => shop.tables[nextTable++]!;

  describe("normal service", () => {
    it("takes an order from seating to payment", async () => {
      const o = newOrder(shop, table());
      const before = await getStock(shop);
      await send(shop, "ORDER_CREATED", { orderId: o.id, orderNumber: o.number, orderMode: "DINE_IN", tableId: o.table }, tick());
      await drained();
      expect(await getTable(o.table!)).toBe("OCCUPIED");
      await send(shop, "ORDER_COMPLETED", completed(o, tick()), now());
      await send(shop, "ORDER_SNAPSHOT", snapshot(o, "COMPLETED", tick()), now());
      await drained();
      const row = await getOrder(o.id);
      expect([row!.status, row!.total_amount]).toEqual(["COMPLETED", "367.50"]);
      expect(await getTable(o.table!)).toBe("AVAILABLE");
      expect((await sql`select 1 from invoices where order_id = ${o.id}`).length).toBe(1);
      expect(before - (await getStock(shop))).toBeCloseTo(0.75);
    });

    it("accepts an empty order", async () => {
      const o = { ...newOrder(shop, table()), lines: [] };
      await send(shop, "ORDER_SNAPSHOT", snapshot(o, "DRAFT", tick()), now());
      await drained();
      expect((await getOrder(o.id))!.total_amount).toBe("0.00");
    });

    it("applies the same event ten times as if it came once", async () => {
      const o = newOrder(shop);
      const before = await getStock(shop);
      const s = snapshot(o, "COMPLETED", tick(), { customerPhone: "9000000001", customerName: "A" });
      for (let i = 0; i < 10; i++) await send(shop, "ORDER_SNAPSHOT", s, now());
      await drained();
      expect((await sql`select 1 from order_items where order_id = ${o.id}`).length).toBe(2);
      expect((await sql`select 1 from invoices where order_id = ${o.id}`).length).toBe(1);
      expect(before - (await getStock(shop))).toBeCloseTo(0.75);
      const c = await sql`select total_visits from customers where phone = '9000000001' and organization_id = ${shop.org}`;
      expect(c.map((x) => x.total_visits)).toEqual([1]);
    });
  });

  describe("wrong clock on the till", () => {
    it("a payment is not lost when the clock jumps back years", async () => {
      const o = newOrder(shop);
      await send(shop, "ORDER_SNAPSHOT", snapshot(o, "PLACED", tick()), now());
      await drained();
      const wrong = Date.parse("2015-01-01T00:00:00Z");
      await send(shop, "ORDER_SNAPSHOT", snapshot(o, "COMPLETED", wrong), wrong, tick());
      await drained();
      expect((await getOrder(o.id))!.status).toBe("COMPLETED");
    });

    it("a clock a day ahead does not freeze the order once corrected", async () => {
      const o = newOrder(shop);
      const ahead = now() + 86_400_000;
      await send(shop, "ORDER_SNAPSHOT", snapshot(o, "PLACED", ahead), ahead, tick());
      await drained();
      await send(shop, "ORDER_SNAPSHOT", snapshot(o, "COMPLETED", tick()), now());
      await drained();
      expect((await getOrder(o.id))!.status).toBe("COMPLETED");
    });
  });

  describe("customers", () => {
    const customer = (phone: string) => sql`select total_visits, total_spend from customers where phone = ${phone} and organization_id = ${shop.org}`;

    it("20 bills at once for a new phone number make one customer", async () => {
      const jobs = [];
      for (let i = 0; i < 20; i++) jobs.push(send(shop, "ORDER_SNAPSHOT", snapshot(newOrder(shop), "COMPLETED", tick(), { customerPhone: "+91 90000-00002" }), now()));
      await Promise.all(jobs);
      await drained();
      const rows = await customer("9000000002");
      expect(rows.map((c) => [c.total_visits, c.total_spend])).toEqual([[20, "7350.00"]]);
    });

    it("a voided bill is taken off the customer's visits and spend", async () => {
      const o = newOrder(shop);
      await send(shop, "ORDER_SNAPSHOT", snapshot(o, "COMPLETED", tick(), { customerPhone: "9000000003" }), now());
      await drained();
      await send(shop, "ORDER_SNAPSHOT", snapshot(o, "CANCELLED", tick(), { customerPhone: "9000000003" }), now());
      await drained();
      expect((await customer("9000000003")).map((c) => [c.total_visits, c.total_spend])).toEqual([[0, "0.00"]]);
    });
  });

  describe("online orders", () => {
    const online = async (status: string) => {
      const id = uuid();
      await sql`insert into online_orders (id, organization_id, outlet_id, provider, external_order_id, status, items_payload)
                values (${id}, ${shop.org}, ${shop.outlet}, 'ZOMATO', ${id}, ${status}, '[]')`;
      return id;
    };
    const statusOf = async (id: string) => (await sql`select status from online_orders where id = ${id}`)[0]!.status;

    it("a late 'accepted' does not undo 'ready for pickup'", async () => {
      const id = await online("RECEIVED");
      const early = tick();
      await send(shop, "ONLINE_ORDER_READY", { onlineOrderId: id }, tick());
      await drained();
      await send(shop, "ONLINE_ORDER_ACCEPTED", { onlineOrderId: id }, early);
      await drained();
      expect(await statusOf(id)).toBe("READY_FOR_PICKUP");
    });

    it("closes an order nobody answered, and only that one", async () => {
      const [ignored, accepted] = [await online("RECEIVED"), await online("ACCEPTED")];
      for (const onlineOrderId of [ignored, accepted]) {
        await webhooks.add("check-zomato-ack", { onlineOrderId, organizationId: shop.org, outletId: shop.outlet });
      }
      await until(async () => (await statusOf(ignored)) === "REJECTED");
      expect(await statusOf(accepted)).toBe("ACCEPTED");
    });
  });
});
