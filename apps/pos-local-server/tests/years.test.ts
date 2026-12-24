/** A till that has been in use for a year, on a busy night. */
import { afterAll, beforeAll, expect, it } from "vitest";
import { ITEMS, ORG, OUTLET, Pos, TABLES, line } from "./harness.js";

const pos = new Pos();
/** Shared build machines are slower than a till. */
const SLACK = process.env.CI ? 4 : 1;
const DAYS = 365, PER_DAY = 160;
const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length * 0.95)]!;

beforeAll(async () => {
  await pos.start();
  await pos.stop();
  pos.write((db) => {
    db.pragma("synchronous = OFF");
    const order = db.prepare("insert into orders (id,outlet_id,organization_id,table_id,order_number,order_mode,status,subtotal,tax_amount,total_amount,payment_mode,notes,created_at,updated_at) values (?,?,?,?,?,?,'COMPLETED',400,20,420,'CASH',?,?,?)");
    const item = db.prepare("insert into order_items (id,order_id,menu_item_id,menu_item_name,quantity,unit_price,gst_rate,kot_id) values (?,?,?,?,1,200,'5',?)");
    const kot = db.prepare("insert into kitchen_order_tickets (id,order_id,kot_number,status,expo_bumped_at,created_at) values (?,?,?,'READY',?,?)");
    const ki = db.prepare("insert into kot_items (id,kot_id,order_item_id,menu_item_name,quantity) values (?,?,?,?,1)");
    const inv = db.prepare("insert into invoices (id,order_id,invoice_number,subtotal,cgst_amount,sgst_amount,total_quantity,total_amount,payment_mode,is_paid,created_at) values (?,?,?,400,10,10,2,420,'CASH',1,?)");
    const ev = db.prepare("insert into event_log (id,order_id,event_type,payload,created_at) values (?,?,?,'{}',?)");
    db.transaction(() => {
      for (let d = DAYS; d > 0; d--) for (let i = 0; i < PER_DAY; i++) {
        const id = `${String(d).padStart(8, "0")}-0000-4000-8000-${String(i).padStart(12, "0")}`;
        const at = new Date(Date.now() - d * 864e5 + i * 60_000).toISOString();
        const online = i % 4 === 0;
        order.run(id, OUTLET, ORG, online ? null : TABLES[i % 30]!.id, `O-${d}-${i}`, online ? "ONLINE" : "DINE_IN", online ? `onlineOrderId:${id} | Zomato: 1` : null, at, at);
        kot.run(`k${id}`, id, `KOT-${i}`, at, at);
        for (let n = 0; n < 2; n++) { item.run(`${n}${id}`, id, ITEMS[n]!.id, ITEMS[n]!.name, `k${id}`); ki.run(`${n}${id}`, `k${id}`, `${n}${id}`, ITEMS[n]!.name); }
        inv.run(`i${id}`, id, `INV-${d}-${i}`, at);
        for (let n = 0; n < 6; n++) ev.run(`${n}${id}`, id, "X", at);
      }
    })();
  });
  await pos.start({ seed: false });
}, 90_000);
afterAll(() => pos.dispose());

it("opens each screen without freezing the others", async () => {
  await Promise.all(TABLES.slice(0, 20).map((t) => pos.order({ table: t.id })));
  const limits: Record<string, number> = {
    "/tables": 60, "/orders?active=true": 60, "/orders?orderMode=ONLINE&status=DRAFT": 60, [`/tables/${TABLES[0]!.id}/order`]: 40, "/kots": 80, "/expo/orders": 80,
    "/expo/recent?limit=8": 80, "/orders/history": 150, "/orders?limit=50": 80, "/orders": 600, "/print/queue-status": 40, "/shifts/active": 40,
    [`/orders/history?date=${new Date(Date.now() - 40 * 864e5).toISOString().slice(0, 10)}`]: 250,
  };
  const slow: string[] = [];
  for (const [route, limit] of Object.entries(limits)) {
    const ms: number[] = [];
    for (let i = 0; i < 6; i++) { const r = await pos.request("GET", route); expect(r.status, route).toBe(200); ms.push(r.ms); }
    const mid = ms.sort((a, b) => a - b)[3]!;
    console.log(`${route.replace(/[0-9a-f-]{36}/, ":id").padEnd(44)} ${mid.toFixed(0)} ms`);
    if (mid > limit * SLACK) slow.push(`${route} ${mid.toFixed(0)} ms (limit ${limit})`);
  }
  expect(slow).toEqual([]);
}, 60_000);

it("serves a packed house: 25 devices, orders, kitchen screens and payments together", async () => {
  const sell: number[] = [], look: number[] = [];
  let failed = 0, stop = false, bills = 0;
  const screens = Promise.all(Array.from({ length: 10 }, async (_, i) => {
    while (!stop) { const r = await pos.request("GET", ["/tables", "/kots", "/expo/orders", "/orders?active=true"][i % 4]!); look.push(r.ms); if (r.status !== 200) failed++; await new Promise((r) => setTimeout(r, 100)); }
  }));
  const t = Date.now();
  await Promise.all(Array.from({ length: 15 }, async (_, w) => {
    while (Date.now() - t < 10_000) {
      const step = async (m: string, r: string, b?: unknown) => { const x = await pos.request(m, r, b); sell.push(x.ms); if (x.status >= 300) failed++; return x.body.data; };
      const o = await step("POST", "/orders", { orderMode: "DINE_IN", tableId: TABLES[w + 10]!.id });
      await step("POST", `/orders/${o.id}/items`, { items: [line(w % 4, 2), line((w + 1) % 4, 1)] });
      await step("POST", `/orders/${o.id}/kot`, {});
      await step("POST", `/orders/${o.id}/checkout`, { paymentMode: "UPI" });
      bills++;
      await new Promise((r) => setTimeout(r, 150));
    }
  }));
  stop = true;
  await screens;
  console.log(`${bills} bills in 10 s; taps p95 ${p95(sell).toFixed(0)} ms, screens p95 ${p95(look).toFixed(0)} ms, failed ${failed}`);
  expect(failed).toBe(0);
  expect(p95(sell)).toBeLessThan(250 * SLACK);
  expect(p95(look)).toBeLessThan(300 * SLACK);
}, 40_000);
