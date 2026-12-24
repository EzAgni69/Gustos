import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { close, createShop, drained, enabled, getOrder, newOrder, now, open, send, snapshot, sql, tick } from "./harness.js";

describe.skipIf(!enabled)("sync worker: locked branch", () => {
  beforeAll(() => open());
  afterAll(close);

  describe("locked branch", () => {
    it("flags an unapproved cancellation once and keeps the sale", async () => {
      const locked = await createShop({ locked: true });
      const o = newOrder(locked);
      await send(locked, "ORDER_SNAPSHOT", snapshot(o, "COMPLETED", tick()), now());
      await drained();
      const jobs = [send(locked, "ORDER_CANCELLED", { orderId: o.id, orderNumber: o.number }, tick())];
      for (let i = 0; i < 10; i++) jobs.push(send(locked, "ORDER_SNAPSHOT", snapshot(o, "CANCELLED", tick(1)), now()));
      await Promise.all(jobs);
      await drained();
      expect((await getOrder(o.id))!.status).toBe("COMPLETED");
      expect((await sql`select 1 from deletion_requests where order_id = ${o.id}`).length).toBe(1);
    });

    it("flags an item void that arrives before its order", async () => {
      const locked = await createShop({ locked: true });
      const o = newOrder(locked);
      await send(locked, "ITEM_VOIDED", { orderId: o.id, itemId: o.lines[0].id, kotId: "k", voidQuantity: 2, remainingQuantity: 0, unitPrice: 100 }, tick());
      await drained();
      expect((await sql`select 1 from deletion_requests where order_id = ${o.id}`).length).toBe(1);
    });
  });
});
