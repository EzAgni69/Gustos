import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { close, createShop, deliver, drained, enabled, getOrder, getStock, inbox, inventory, newOrder, now, open, queue, snapshot, sql, startWorker, stopWorker, tick, until, uuid, webhooks, wipeRedis, type Shop } from "./harness.js";

describe.skipIf(!enabled)("sync worker: Redis loses its data", () => {
  let shop: Shop;
  beforeAll(async () => {
    await open();
    shop = await createShop({ tables: 40 });
  });
  afterAll(close);
  const empty = () => until(async () => (await inbox(shop)).length === 0, 60_000, "every saved event to be applied");

  it("clears the saved copy once an event and its stock are applied", async () => {
    const before = await getStock(shop);
    await deliver(shop, "ORDER_SNAPSHOT", snapshot(newOrder(shop), "COMPLETED", tick()), now());
    await deliver(shop, "ORDER_SNAPSHOT", snapshot(newOrder(shop), "DRAFT", tick()), now());
    await deliver(shop, "SOMETHING_NEW", { x: 1 }, tick());
    await empty();
    expect(before - (await getStock(shop))).toBeCloseTo(0.75);
  });

  it("recovers every sale that was waiting when Redis was wiped", async () => {
    await stopWorker();
    const before = await getStock(shop);
    const orders = Array.from({ length: 500 }, () => newOrder(shop));
    for (const o of orders) await deliver(shop, "ORDER_SNAPSHOT", snapshot(o, "COMPLETED", tick()), now());
    await wipeRedis();
    await startWorker();
    await empty();
    const ids = orders.map((o) => o.id);
    expect((await sql`select 1 from orders where status = 'COMPLETED' and id in ${sql(ids)}`).length).toBe(500);
    expect((await sql`select 1 from invoices where order_id in ${sql(ids)}`).length).toBe(500);
    expect(before - (await getStock(shop))).toBeCloseTo(375);
  }, 90_000);

  it("neither loses nor doubles anything when Redis is wiped in the middle of a rush", async () => {
    const before = await getStock(shop);
    const orders = Array.from({ length: 400 }, () => newOrder(shop));
    let sent = 0;
    const rush = Promise.all(orders.map(async (o) => { await deliver(shop, "ORDER_SNAPSHOT", snapshot(o, "COMPLETED", tick(1)), now()); sent++; }));
    await until(() => sent > 150, 20_000);
    await wipeRedis();
    await rush;
    await wipeRedis();
    await empty();
    const ids = orders.map((o) => o.id);
    expect((await sql`select 1 from invoices where order_id in ${sql(ids)}`).length).toBe(400);
    expect(before - (await getStock(shop))).toBeCloseTo(300);
  }, 90_000);

  it("does not let a recovered old event undo a newer one", async () => {
    const o = newOrder(shop);
    const old = snapshot(o, "IN_PROGRESS", tick());
    const oldAt = now();
    await deliver(shop, "ORDER_SNAPSHOT", snapshot(o, "COMPLETED", tick()), now());
    await until(async () => (await getOrder(o.id))?.status === "COMPLETED");
    await wipeRedis(); // also forgets what was applied last
    await deliver(shop, "ORDER_SNAPSHOT", old, oldAt, oldAt, false);
    await empty();
    expect((await getOrder(o.id))!.status).toBe("COMPLETED");
  }, 60_000);

  it("books the stock when only the stock job was lost", async () => {
    await inventory.pause();
    const before = await getStock(shop);
    const o = newOrder(shop);
    const { jobId } = await deliver(shop, "ORDER_SNAPSHOT", snapshot(o, "COMPLETED", tick()), now());
    await until(async () => (await queue.getJobState(jobId)) === "completed");
    expect(await inbox(shop)).toHaveLength(1);
    await wipeRedis(); // the pause is forgotten too
    await empty();
    expect(before - (await getStock(shop))).toBeCloseTo(0.75);
  }, 60_000);

  it("keeps an event that can never be applied, and does not retry it for ever", async () => {
    const { inboxId } = await deliver(shop, "ORDER_SNAPSHOT", { orderId: "not-an-id" }, tick());
    await until(async () => (await inbox(shop)).some((r) => r.id === inboxId && r.status === "GIVEN_UP"));
    await wipeRedis();
    await new Promise((r) => setTimeout(r, 17_000));
    expect(await queue.getJobCountByTypes("waiting", "active", "delayed", "failed", "completed")).toBe(0);
    await sql`delete from sync_queue where id = ${inboxId}`;
  }, 60_000);

  it("leaves ERP commands for the till alone", async () => {
    await sql`insert into sync_queue (id, outlet_id, event_type, payload, local_timestamp, created_at) values (${uuid()}, ${shop.outlet}, 'ORDER_COMMAND', '{}', now(), now() - interval '1 hour')`;
    await new Promise((r) => setTimeout(r, 17_000));
    expect((await inbox(shop)).map((r) => r.status)).toEqual(["PENDING"]);
    await sql`delete from sync_queue where outlet_id = ${shop.outlet}`;
  }, 30_000);

  it("sends a lost aggregator order again, and times out one nobody can answer any more", async () => {
    const add = async (age: string) => {
      const id = uuid();
      await sql`insert into online_orders (id, organization_id, outlet_id, provider, external_order_id, items_payload, raw_webhook_payload, received_at)
        values (${id}, ${shop.org}, ${shop.outlet}, 'ZOMATO', ${"Z-" + id}, '[]', ${JSON.stringify({ order_id: "Z-" + id, items: [{ name: "P", price: 1 }] })}, now() at time zone 'utc' - ${age}::interval)`;
      return id;
    };
    const [fresh, stale] = [await add("20 seconds"), await add("10 minutes")];
    await until(async () => (await webhooks.getJobState(`zomato-${fresh}`)) === "completed", 25_000);
    await until(async () => (await sql`select status from online_orders where id = ${stale}`)[0]!.status === "REJECTED", 25_000);
    expect((await sql`select status from online_orders where id = ${fresh}`)[0]!.status).toBe("RECEIVED");
    expect(await webhooks.getJobState(`zomato-ack-${fresh}`)).toBe("delayed");
    await drained();
  }, 60_000);
});
