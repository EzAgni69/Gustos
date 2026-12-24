import { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company, type Branch, type Company } from "./company.js";
import { call, DB_URL, enabled, POS_KEY, REDIS_URL, sleep, sql, startGateway, uuid, type Gateway } from "./harness.js";
import { cable } from "./proxy.js";

describe.skipIf(!enabled)("outages", () => {
  let gw: Gateway, a: Company, a1: Branch;
  let db: Awaited<ReturnType<typeof cable>>, redis: Awaited<ReturnType<typeof cable>>;
  beforeAll(async () => {
    [db, redis] = [await cable(DB_URL), await cable(REDIS_URL)];
    gw = await startGateway({ DATABASE_URL: db.url, REDIS_URL: redis.url });
    a = await company("AAA");
    a1 = a.branches[0]!;
    await sql`update outlets set pos_key_hash = null where id = ${a1.id}`;
  });
  afterAll(async () => { await gw?.stop("SIGKILL"); db?.close(); redis?.close(); await sql.end(); });

  const ask = () => call(gw, a.owner, "GET", "/orders").catch((e) => ({ status: 0, ms: 45_000, body: { message: String(e) } }));
  const healthy = async (within: number) => {
    const end = Date.now() + within;
    while ((await ask()).status !== 200) {
      if (gw.proc.exitCode !== null) throw new Error(`The gateway died\n${gw.output().split("\n").filter((l) => /ncaught|nhandled/.test(l)).slice(-2).join("\n") || gw.output().slice(-3000)}`);
      if (Date.now() > end) throw new Error(`did not recover\n${gw.output().slice(-3000)}`);
      await sleep(100);
    }
  };
  const push = (id: string) => call(gw, null, "POST", "/sync/push", { events: [{ id, eventType: "ORDER_SNAPSHOT", payload: { orderId: uuid() } }] }, { "x-pos-api-key": POS_KEY, "x-outlet-id": a1.id });

  for (const how of ["cut", "freeze"] as const) {
    it(`says so within 15 seconds when the database is ${how === "cut" ? "unreachable" : "frozen"}, and recovers by itself`, async () => {
      await healthy(5000);
      db[how]();
      const during = await Promise.all(Array.from({ length: 25 }, ask));
      expect(during.map((r) => r.status)).toEqual(Array(25).fill(503));
      expect(Math.max(...during.map((r) => r.ms))).toBeLessThan(15_000);
      expect(during[0]!.body.message).toMatch(/try again/i);
      expect((await call(gw, null, "GET", "/health")).status).toBe(503);
      db.restore();
      await healthy(15_000);
    }, 90_000);
  }

  it("does not save half an order when the database dies in the middle", async () => {
    const before = (await sql`select count(*)::int as n from orders where outlet_id = ${a1.id}`)[0]!.n;
    const orders = Promise.all(Array.from({ length: 40 }, () => call(gw, a.owner, "POST", "/orders", { outletId: a1.id, items: [{ menuItemId: a1.item, quantity: 1 }] }).catch(() => ({ status: 0 }))));
    await sleep(60);
    db.cut();
    const res = await orders;
    db.restore();
    await healthy(15_000);
    const [{ n, bare }] = (await sql`select count(*)::int as n, count(*) filter (where not exists (select 1 from order_items i where i.order_id = o.id))::int as bare from orders o where outlet_id = ${a1.id}`) as any;
    expect(bare).toBe(0);
    expect(n - before).toBeGreaterThanOrEqual(res.filter((r) => r.status === 201).length);
  }, 90_000);

  it("keeps the ERP working while Redis is away, and catches up on stock afterwards", async () => {
    const stock = new Queue("inventory-deduction", { connection: { host: "127.0.0.1", port: Number(new URL(REDIS_URL).port), db: Number(new URL(REDIS_URL).pathname.slice(1)) } });
    await stock.obliterate({ force: true });
    redis.cut();
    await sleep(300);
    const res = await call(gw, a.owner, "POST", "/orders", { outletId: a1.id, status: "COMPLETED", items: [{ menuItemId: a1.item, quantity: 1 }] });
    expect([res.status, res.ms < 5000]).toEqual([201, true]);
    expect((await call(gw, a.owner, "PUT", `/menu/items/${a1.item}`, { price: 210 })).status).toBe(200);
    // a till is told to keep its sales and retry, quickly
    const missed = uuid();
    const till = await push(missed);
    expect([till.status, till.ms < 6000]).toEqual([503, true]);
    redis.restore();
    const end = Date.now() + 20_000;
    while ((await stock.getJobs(["waiting"])).every((j) => j.data.orderId !== res.data.id)) { if (Date.now() > end) throw new Error("stock job was lost"); await sleep(200); }
    await stock.close();
    // sent again: accepted, and saved once in the database whatever happens to Redis
    const saved = () => sql`select payload from sync_queue where outlet_id = ${a1.id} and status = 'RECEIVED'`;
    const n = (await saved()).length;
    expect((await push(missed)).status).toBe(200);
    expect((await saved()).length).toBe(n);
    expect((await saved()).filter((r) => r.payload.includes(`pos-${missed}`))).toHaveLength(1);
  }, 60_000);

  it("does not lose an aggregator order that arrived while Redis was away", async () => {
    const restaurant = `R-${uuid()}`;
    await sql`update integration_configs set webhook_secret = null, restaurant_id = ${restaurant} where id = ${a1.config}`;
    const hooks = new Queue("webhook-processing", { connection: { host: "127.0.0.1", port: Number(new URL(REDIS_URL).port), db: Number(new URL(REDIS_URL).pathname.slice(1)) } });
    const order = { order_id: `Z-${uuid()}`, restaurant_id: restaurant, status: "placed", items: [{ name: "P", quantity: 1, price: 100 }], subtotal: 100, total: 105 };
    const deliver = () => call(gw, null, "POST", "/integrations/webhooks/zomato", order);
    redis.cut();
    await sleep(300);
    const first = await deliver();
    expect([first.status, first.ms < 6000]).toEqual([503, true]); // the aggregator will deliver it again
    // the gateway restarts before Redis is back
    await gw.stop("SIGKILL");
    redis.restore();
    gw = await startGateway({ DATABASE_URL: db.url, REDIS_URL: redis.url });
    expect((await deliver()).status).toBe(200);
    const id = (await sql`select id from online_orders where external_order_id = ${order.order_id}`).map((r) => r.id);
    expect(id).toHaveLength(1);
    expect(await hooks.getJob(`zomato-${id[0]}`)).toBeTruthy();
    await hooks.close();
  }, 60_000);

  it("finishes what it is doing when it is restarted", async () => {
    const orders = Array.from({ length: 30 }, () => call(gw, a.owner, "POST", "/orders", { outletId: a1.id, items: [{ menuItemId: a1.item, quantity: 1 }] }).then((r) => r.status, () => 0));
    await sleep(40);
    const code = await gw.stop("SIGTERM");
    const res = await Promise.all(orders);
    expect(code).toBe(0);
    expect(res.filter((s) => s >= 500)).toEqual([]);
    const bare = await sql`select 1 from orders o where not exists (select 1 from order_items i where i.order_id = o.id)`;
    expect(bare.length).toBe(0);
  });
});
