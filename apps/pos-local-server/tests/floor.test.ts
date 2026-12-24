/** Tables, kitchen tickets and several devices touching the same order. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pos, TABLES, line } from "./harness.js";

const pos = new Pos();
beforeAll(() => pos.start(), 60_000);
afterAll(() => pos.dispose());
let next = 0;
const table = () => TABLES[next++]!.id;
const status = (id: string) => pos.read("select status, current_order_id c from dining_tables where id=?", id)[0];

describe("a table with an open bill", () => {
  it("cannot be marked free", async () => {
    const t = table();
    const o = await pos.order({ table: t });
    expect((await pos.request("PATCH", `/tables/${t}/status`, { status: "AVAILABLE" })).status).toBe(409);
    expect(status(t).c).toBe(o.id);
  });

  it("can be marked free when nothing was ordered", async () => {
    const t = table();
    const o = await pos.ok("POST", "/orders", { orderMode: "DINE_IN", tableId: t });
    await pos.ok("PATCH", `/tables/${t}/status`, { status: "AVAILABLE" });
    expect((await pos.ok("GET", `/orders/${o.id}`)).status).toBe("CANCELLED");
  });

  it("does not lose a second unpaid bill when the first is paid", async () => {
    const t = table();
    const a = await pos.order({ table: t });
    // However it came about (older versions, two devices), there is a second bill on the table
    const b = await pos.order({ items: [line(1, 3)] });
    pos.write((db) => db.prepare("update orders set order_mode='DINE_IN', table_id=? where id=?").run(t, b.id));
    await pos.ok("POST", `/orders/${a.id}/checkout`, { paymentMode: "CASH" });
    expect((await pos.ok("GET", `/orders/${b.id}`)).status).not.toBe("CANCELLED");
    expect(status(t)).toEqual({ status: "OCCUPIED", c: b.id });
    await pos.ok("POST", `/orders/${b.id}/checkout`, { paymentMode: "CASH" });
    expect(status(t)).toEqual({ status: "AVAILABLE", c: null });
  });

  it("is freed when another bill's empty leftover is on it", async () => {
    const t = table();
    const a = await pos.order({ table: t });
    const b = await pos.ok("POST", "/orders", { orderMode: "TAKEAWAY" });
    pos.write((db) => db.prepare("update orders set order_mode='DINE_IN', table_id=? where id=?").run(t, b.id));
    await pos.ok("POST", `/orders/${a.id}/checkout`, { paymentMode: "CASH" });
    expect(status(t).status).toBe("AVAILABLE");
  });

  it("keeps its bill when the payment is for a takeaway that names the table", async () => {
    const t = table();
    const dine = await pos.order({ table: t });
    const away = await pos.ok("POST", "/orders", { orderMode: "TAKEAWAY", tableId: t });
    await pos.ok("POST", `/orders/${away.id}/items`, { items: [line()] });
    await pos.ok("POST", `/orders/${away.id}/checkout`, { paymentMode: "CASH" });
    expect((await pos.ok("GET", `/orders/${dine.id}`)).status).toBe("IN_PROGRESS");
    expect(status(t)).toEqual({ status: "OCCUPIED", c: dine.id });
  });
});

describe("moving guests", () => {
  it("does not swap a table whose bill is already paid", async () => {
    const [a, b] = [table(), table()];
    await pos.order({ table: a });
    const paid = await pos.order({ table: b });
    await pos.ok("POST", `/orders/${paid.id}/checkout`, { paymentMode: "CASH" });
    pos.write((db) => db.prepare("update dining_tables set current_order_id=?, status='OCCUPIED' where id=?").run(paid.id, b));
    expect((await pos.request("POST", "/tables/swap", { tableAId: a, tableBId: b })).status).toBe(400);
    expect(pos.read("select table_id t from orders where id=?", paid.id)[0].t).toBe(b);
  });

  it("takes 'bill printed' along with the bill when tables are swapped", async () => {
    const [a, b] = [table(), table()];
    const oa = await pos.order({ table: a });
    const ob = await pos.order({ table: b });
    await pos.ok("POST", `/print/bill/${oa.id}`, {});
    await pos.ok("POST", "/tables/swap", { tableAId: a, tableBId: b });
    expect(status(b)).toEqual({ status: "BILLED", c: oa.id });
    expect(status(a)).toEqual({ status: "OCCUPIED", c: ob.id });
  });

  it("answers clearly when no table is named", async () => {
    for (const [route, body] of [["/tables/transfer", {}], ["/tables/swap", { tableAId: 5 }], ["/tables/merge", { sourceTableId: {} }]] as const) {
      const r = await pos.request("POST", route, body);
      expect([400, 404], route).toContain(r.status);
    }
  });
});

describe("the kitchen", () => {
  it("keeps a cancelled ticket's station marks when someone taps it", async () => {
    const o = await pos.order({});
    const kot = o.kots[0].id;
    pos.write((db) => db.prepare("insert into kot_station_status values ('s1',?,?,'pizza-oven','2026-01-01')").run(kot, o.id));
    pos.write((db) => db.prepare("update kitchen_order_tickets set status='CANCELLED' where id=?").run(kot));
    expect((await pos.request("PATCH", `/kots/${kot}/status`, { status: "PENDING" }, null)).status).toBe(400);
    expect(pos.read("select count(*) n from kot_station_status where kot_id=?", kot)[0].n).toBe(1);
  });

  it("gets each item once when two waiters press Send together", async () => {
    const o = await pos.order({ table: table(), items: [line(0, 1), line(1, 1), line(2, 1)], fire: false });
    const r = await Promise.all(Array.from({ length: 10 }, () => pos.request("POST", `/orders/${o.id}/kot`, {}, "waiter")));
    expect(r.filter((x) => x.status === 201)).toHaveLength(1);
    expect(pos.read("select count(*) n from kot_items k join order_items i on i.id=k.order_item_id where i.order_id=?", o.id)[0].n).toBe(3);
  });
});

it("stays consistent with 10 devices working the same 6 tables", async () => {
  const mine = TABLES.slice(24, 30).map((t) => t.id);
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const servers: number[] = [];
  await Promise.all(Array.from({ length: 10 }, async () => {
    for (let i = 0; i < 45; i++) {
      const t = mine[rnd(6)]!, u = mine[rnd(6)]!;
      const cur = pos.request;
      const call = async (m: string, r: string, b?: unknown) => { const x = await cur.call(pos, m, r, b); servers.push(x.status); return x; };
      const order = (await call("GET", `/tables/${t}/order`)).body.data;
      const act = rnd(12);
      if (!order || act < 3) {
        const o = (await call("POST", "/orders", { orderMode: "DINE_IN", tableId: t })).body.data;
        await call("POST", `/orders/${o.id}/items`, { items: [line(rnd(4), 1 + rnd(4))] });
      } else if (act === 3) await call("POST", `/orders/${order.id}/kot`, {});
      else if (act === 4) await call("POST", "/tables/transfer", { fromTableId: t, toTableId: u });
      else if (act === 5) await call("POST", "/tables/swap", { tableAId: t, tableBId: u });
      else if (act === 6) await call("POST", "/tables/merge", { sourceTableId: t, targetTableId: u });
      else if (act === 7) await call("POST", `/orders/${order.id}/checkout`, { paymentMode: "CASH" });
      else if (act === 8) await call("PATCH", `/tables/${t}/status`, { status: "AVAILABLE" });
      else if (act === 9 && order.items[0]) await call("POST", `/orders/${order.id}/move-items`, { itemIds: [order.items[0].id], targetTableId: u });
      else if (act === 10 && order.items[0]) await call("POST", `/orders/${order.id}/items/${order.items[0].id}/void`, { reason: "x", approvedBy: "M" });
      else await call("POST", `/orders/${order.id}/cancel`, { reason: "left" });
    }
  }));
  expect(servers.filter((s) => s >= 500)).toEqual([]);
  const open = pos.read(`select o.id, o.table_id t from orders o where o.status not in ('COMPLETED','CANCELLED','MERGED') and o.table_id in (${mine.map(() => "?").join()})
    and exists (select 1 from order_items i where i.order_id=o.id and i.status<>'VOIDED')`, ...mine);
  const perTable = open.reduce<Record<string, number>>((m, o) => ((m[o.t] = (m[o.t] ?? 0) + 1), m), {});
  expect(Object.values(perTable).every((n) => n === 1), JSON.stringify(perTable)).toBe(true);
  for (const o of open) expect(status(o.t).c).toBe(o.id);
  // No food without a bill: every live item is on an order that is open or paid
  expect(pos.read("select o.status, count(*) n from order_items i join orders o on o.id=i.order_id where i.status<>'VOIDED' and o.status='MERGED' group by 1")).toEqual([]);
  // The kitchen is not cooking for a bill that no longer exists
  expect(pos.read("select count(*) n from kitchen_order_tickets k join orders o on o.id=k.order_id where o.status in ('CANCELLED','MERGED') and k.kot_type<>'MODIFICATION' and k.status in ('PENDING','IN_PROGRESS')")[0].n).toBe(0);
}, 60_000);
