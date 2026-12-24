import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DB_URL, REDIS_URL, close, createShop, drained, enabled, getStock, newOrder, now, open, output, queue, send, sleep, snapshot, sql, startWorker, stopWorker, tick, until, type Shop } from "./harness.js";
import { cable } from "./proxy.js";

describe.skipIf(!enabled)("sync worker: crashes and Redis outage", () => {
  let shop: Shop;
  let db: Awaited<ReturnType<typeof cable>>;
  let redis: Awaited<ReturnType<typeof cable>>;
  beforeAll(async () => {
    [db, redis] = [await cable(DB_URL), await cable(REDIS_URL)];
    await open({ DATABASE_URL: db.url, REDIS_URL: redis.url });
    shop = await createShop({ tables: 40 });
  });
  afterAll(async () => {
    await close();
    db.close();
    redis.close();
  });
  const env = () => ({ DATABASE_URL: db.url, REDIS_URL: redis.url });

  it("reconnects after Redis drops and keeps going", async () => {
    const orders = Array.from({ length: 60 }, () => newOrder(shop));
    for (const o of orders) await send(shop, "ORDER_SNAPSHOT", snapshot(o, "COMPLETED", tick()), now());
    redis.cut();
    await sleep(5_000);
    redis.restore();
    await drained(60_000);
    expect((await sql`select 1 from orders where id in ${sql(orders.map((o) => o.id))}`).length).toBe(60);
  }, 90_000);

  it("survives kill -9 in the middle of a rush without losing or doubling anything", async () => {
    const stock = await getStock(shop);
    const orders = Array.from({ length: 400 }, () => newOrder(shop));
    await Promise.all(orders.map((o) => send(shop, "ORDER_SNAPSHOT", snapshot(o, "COMPLETED", tick(1), { customerPhone: "9111111111" }), now())));
    for (let i = 0; i < 3; i++) {
      await sleep(150);
      await stopWorker("SIGKILL");
      await startWorker(env());
    }
    await drained(100_000);
    expect((await sql`select 1 from orders where id in ${sql(orders.map((o) => o.id))}`).length).toBe(400);
    expect((await sql`select 1 from invoices where outlet_id = ${shop.outlet} and order_id in ${sql(orders.map((o) => o.id))}`).length).toBe(400);
    expect(stock - (await getStock(shop))).toBeCloseTo(300);
    const c = await sql`select total_visits from customers where phone = '9111111111' and organization_id = ${shop.org}`;
    expect(c.map((x) => x.total_visits)).toEqual([400]);
    expect(await queue.getFailedCount()).toBe(0);
  }, 150_000);

  it("waits for the database at start-up instead of giving up", async () => {
    await stopWorker();
    db.cut();
    const proc = await startWorker(env(), false);
    await sleep(6_000);
    db.restore();
    await until(() => output.includes("Listening") || proc.exitCode !== null, 20_000);
    expect(proc.exitCode).toBe(null);
  });

  it("never prints the Redis password", async () => {
    await stopWorker();
    const secret = new URL(redis.url);
    secret.username = "default";
    secret.password = "hunter2";
    await startWorker({ ...env(), REDIS_URL: secret.href }, false);
    await sleep(4_000);
    expect(output).not.toContain("hunter2");
  });
});
