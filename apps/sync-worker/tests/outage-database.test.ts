import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DB_URL, REDIS_URL, close, createShop, drained, enabled, getOrder, getStock, getTable, inventory, newOrder, now, open, queue, send, sleep, snapshot, sql, tick, type Shop } from "./harness.js";
import { cable } from "./proxy.js";

describe.skipIf(!enabled)("sync worker: database outage", () => {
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

  it("loses nothing when the database is away for 20 seconds", async () => {
    const orders = Array.from({ length: 30 }, () => newOrder(shop));
    const [seat, gone] = shop.tables as [string, string];
    const victim = newOrder(shop, null, 3);
    await send(shop, "ORDER_SNAPSHOT", snapshot(victim, "PLACED", tick()), now());
    await send(shop, "TABLE_STATUS_CHANGED", { tableId: gone, status: "OCCUPIED" }, tick());
    await drained();
    const stock = await getStock(shop);

    db.cut();
    for (const o of orders) await send(shop, "ORDER_SNAPSHOT", snapshot(o, "COMPLETED", tick()), now());
    // These have no later snapshot in this test, so only their own retry can save them
    await send(shop, "ITEM_VOIDED", { orderId: victim.id, itemId: victim.lines[0].id, voidQuantity: 2, remainingQuantity: 1 }, tick());
    await send(shop, "ORDER_MODE_CHANGED", { orderId: victim.id, newMode: "DELIVERY" }, tick());
    await send(shop, "TABLE_STATUS_CHANGED", { tableId: seat, status: "RESERVED" }, tick());
    await send(shop, "TABLE_STATUS_CHANGED", { tableId: gone, status: "AVAILABLE" }, tick());
    await sleep(20_000);
    db.restore();
    await drained(45_000);

    const saved = await sql`select id from orders where id in ${sql(orders.map((o) => o.id))} and status = 'COMPLETED'`;
    expect.soft(saved.length).toBe(30);
    expect.soft((await sql`select quantity from order_items where id = ${victim.lines[0].id}`)[0]!.quantity).toBe(1);
    expect.soft((await getOrder(victim.id))!.order_mode).toBe("DELIVERY");
    expect.soft(await getTable(seat)).toBe("RESERVED");
    expect.soft(await getTable(gone)).toBe("AVAILABLE");
    expect.soft(stock - (await getStock(shop))).toBeCloseTo(30 * 0.75);
    expect.soft((await queue.getFailedCount()) + (await inventory.getFailedCount())).toBe(0);
  }, 90_000);

  it("carries on after a frozen connection", async () => {
    const orders = Array.from({ length: 20 }, () => newOrder(shop));
    for (const o of orders) await send(shop, "ORDER_SNAPSHOT", snapshot(o, "COMPLETED", tick()), now());
    db.freeze();
    await sleep(8_000);
    db.restore();
    await drained();
    expect((await sql`select 1 from orders where id in ${sql(orders.map((o) => o.id))}`).length).toBe(20);
  });
});
