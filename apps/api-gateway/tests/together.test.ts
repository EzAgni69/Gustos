import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company, type Branch, type Company } from "./company.js";
import { call, enabled, person, put, sql, startGateway, uuid, type Gateway } from "./harness.js";

/** Busy evenings: many people press the same buttons at the same time. */
describe.skipIf(!enabled)("many people at once", () => {
  let gw: Gateway, a: Company, a1: Branch, a2: Branch;
  beforeAll(async () => {
    gw = await startGateway();
    a = await company("AAA");
    [a1, a2] = a.branches as [Branch, Branch];
  });
  afterAll(async () => { await gw?.stop(); await sql.end(); });
  const times = <T>(n: number, f: (i: number) => Promise<T>) => Promise.all(Array.from({ length: n }, (_, i) => f(i)));
  const statuses = (rs: { status: number }[]) => rs.map((r) => r.status).sort();
  const points = async (id: string) => (await sql`select loyalty_points, total_visits, total_spend from customers where id = ${id}`)[0]!;
  const guest = (loyaltyPoints: number) => put("customers", { organizationId: a.org, name: "G", phone: uuid().slice(0, 15), loyaltyPoints });

  it("counts every loyalty point when 30 bills are paid together", async () => {
    const id = await guest(0);
    const orders = await times(30, () => put("orders", { organizationId: a.org, outletId: a1.id, orderNumber: uuid().slice(0, 20), status: "COMPLETED", totalAmount: "100" }));
    await times(30, (i) => call(gw, a1.cashier, "POST", "/crm/loyalty/earn", { customerId: id, orderId: orders[i], orderAmount: 100 }));
    const c = await points(id);
    expect([c.loyalty_points, c.total_visits, Number(c.total_spend)]).toEqual([300, 30, 3000]);
    const tx = await sql`select balance_after from loyalty_transactions where customer_id = ${id} order by balance_after`;
    expect(tx.map((t) => t.balance_after)).toEqual(Array.from({ length: 30 }, (_, i) => (i + 1) * 10));
  });

  it("gives points once when the same bill is submitted twice", async () => {
    const id = await guest(0);
    const order = await put("orders", { organizationId: a.org, outletId: a1.id, orderNumber: uuid().slice(0, 20), status: "COMPLETED", totalAmount: "100" });
    await times(5, () => call(gw, a1.cashier, "POST", "/crm/loyalty/earn", { customerId: id, orderId: order, orderAmount: 100 }));
    expect((await points(id)).loyalty_points).toBe(10);
  });

  it("never lets points be spent twice", async () => {
    const id = await guest(100);
    const res = await times(10, () => call(gw, a1.cashier, "POST", "/crm/loyalty/redeem", { customerId: id, points: 60 }));
    expect(statuses(res)).toEqual([200, ...Array(9).fill(400)]);
    expect((await points(id)).loyalty_points).toBe(40);
  });

  it("never sends out more stock than a branch has", async () => {
    const item = await put("inventory_items", { organizationId: a.org, name: "Oil", unit: "L" });
    await put("outlet_stock", { organizationId: a.org, outletId: a1.id, inventoryItemId: item, currentStock: "10" });
    const res = await times(10, () => call(gw, a.owner, "POST", "/inventory/transfer", { fromOutletId: a1.id, toOutletId: a2.id, inventoryItemId: item, quantity: 3 }));
    expect(statuses(res)).toEqual([200, 200, 200, ...Array(7).fill(400)]);
    const stock = await sql`select outlet_id, current_stock from outlet_stock where inventory_item_id = ${item}`;
    expect(Object.fromEntries(stock.map((s) => [s.outlet_id, Number(s.current_stock)]))).toEqual({ [a1.id]: 1, [a2.id]: 9 });
  });

  it("does not deadlock when two branches send each other stock", async () => {
    const item = await put("inventory_items", { organizationId: a.org, name: "Salt", unit: "kg" });
    for (const o of [a1.id, a2.id]) await put("outlet_stock", { organizationId: a.org, outletId: o, inventoryItemId: item, currentStock: "1000" });
    const res = await times(40, (i) => call(gw, a.owner, "POST", "/inventory/transfer", { fromOutletId: i % 2 ? a1.id : a2.id, toOutletId: i % 2 ? a2.id : a1.id, inventoryItemId: item, quantity: 1 }));
    expect(statuses(res)).toEqual(Array(40).fill(200));
    expect((await sql`select sum(current_stock)::float as s from outlet_stock where inventory_item_id = ${item}`)[0]!.s).toBe(2000);
  });

  it("does not deadlock when goods arrive in different order on two notes", async () => {
    const lines = [a.stockItem, a.stockItem2].map((inventoryItemId) => ({ inventoryItemId, receivedQuantity: 1, unitPrice: 1 }));
    const res = await times(30, (i) => call(gw, a.owner, "POST", "/grns", { outletId: a1.id, items: i % 2 ? lines : [...lines].reverse() }));
    expect(statuses(res)).toEqual(Array(30).fill(201));
  });

  it("two stock counts at once end on one of the counts, with a history that adds up", async () => {
    const item = await put("inventory_items", { organizationId: a.org, name: "Flour", unit: "kg" });
    await times(12, (i) => call(gw, a1.manager, "PUT", `/inventory/${item}`, { currentStock: 10 + i }));
    const stock = Number((await sql`select current_stock from outlet_stock where inventory_item_id = ${item}`)[0]!.current_stock);
    expect(stock).toBeGreaterThanOrEqual(10);
    expect(stock).toBeLessThanOrEqual(21);
    expect((await sql`select sum(quantity_change)::float as s from stock_transactions where inventory_item_id = ${item}`)[0]!.s).toBe(stock);
  });

  const once = async (what: string, url: string, body: object, table: string, where: Record<string, string>) => {
    const res = await times(8, () => call(gw, a.owner, "POST", url, body));
    const [[k1, v1], [k2, v2]] = Object.entries(where) as [[string, string], [string, string]];
    const n = (await sql`select count(*)::int as n from ${sql(table)} where ${sql(k1)} = ${v1} and ${sql(k2)} = ${v2}`)[0]!.n;
    expect({ what, n, ok: res.filter((r) => r.status < 300).length, bad: res.filter((r) => r.status >= 500).length }).toEqual({ what, n: 1, ok: 1, bad: 0 });
  };
  it("a double click creates one customer", () => once("customer", "/customers", { name: "G", phone: "9833333333" }, "customers", { organization_id: a.org, phone: "9833333333" }));
  it("a double click creates one coupon", () => once("coupon", "/crm/coupons", { code: "TWICE", type: "FLAT", value: 5, validFrom: "2026-01-01", validUntil: "2030-01-01" }, "coupons", { organization_id: a.org, code: "TWICE" }));
  it("a double click clocks in once", () => once("clock-in", "/hr/attendance/clock-in", { userId: a1.chef.id, outletId: a1.id }, "attendances", { user_id: a1.chef.id, outlet_id: a1.id }));
  it("a double click records attendance once", () => once("attendance", "/hr/attendance", { userId: a1.cashier.id, outletId: a1.id, date: "2026-03-01" }, "attendances", { user_id: a1.cashier.id, date: "2026-03-01" }));
  it("a double click connects an aggregator once", () => once("integration", "/integrations/configs", { outletId: a1.id, provider: "SWIGGY" }, "integration_configs", { outlet_id: a1.id, provider: "SWIGGY" }));

  it("generates each salary once when payroll is run twice", async () => {
    await times(6, () => call(gw, a.owner, "POST", "/hr/payrolls/generate", { outletId: a1.id, month: "2026-04" }));
    const pay = await sql`select user_id, count(*)::int as n from payrolls where outlet_id = ${a1.id} and month = '2026-04' group by 1`;
    expect(pay.map((p) => p.n)).toEqual([1, 1, 1, 1]);
  });

  it("keeps one recipe per dish when two managers save it together", async () => {
    const res = await times(8, (i) => call(gw, a1.manager, "POST", "/recipes", { menuItemId: a1.item2, ingredients: [{ inventoryItemId: a.stockItem, quantity: 1 + i, unit: "kg" }] }));
    expect(statuses(res)).toEqual(Array(8).fill(201));
    const r = await sql`select r.id, (select count(*)::int from recipe_ingredients i where i.recipe_id = r.id) as n from recipes r where menu_item_id = ${a1.item2}`;
    expect(r.map((x) => x.n)).toEqual([1]);
  });

  it("always keeps an owner when two owners remove each other", async () => {
    for (let round = 0; round < 5; round++) {
      const c = await company("OWN", [1]);
      const second = await person(c.org, "OWNER", null);
      await Promise.all([call(gw, c.owner, "DELETE", `/users/${second.id}`), call(gw, second, "PUT", `/users/${c.owner.id}`, { role: "CASHIER", outletId: c.branches[0]!.id })]);
      expect((await sql`select count(*)::int as n from users where organization_id = ${c.org} and role = 'OWNER' and is_active`)[0]!.n).toBeGreaterThanOrEqual(1);
    }
  });

  it("one approval decision wins, and the till is told once", async () => {
    const res = await times(8, (i) => call(gw, a.owner, "POST", `/deletion-requests/${a1.deletion}/${i % 2 ? "approve" : "reject"}`, {}));
    expect(res.filter((r) => r.status === 200)).toHaveLength(1);
    expect((await sql`select count(*)::int as n from sync_queue where outlet_id = ${a1.id} and event_type = 'DELETION_DECISION'`)[0]!.n).toBe(1);
  });

  it("puts one order in the books when the aggregator sends it five times", async () => {
    const restaurant = `R-${uuid()}`;
    await sql`update integration_configs set webhook_secret = null, restaurant_id = ${restaurant} where id = ${a2.config}`;
    const order = { order_id: `Z-${uuid()}`, restaurant_id: restaurant, status: "placed", items: [{ name: "P", quantity: 1, price: 100 }], subtotal: 100, total: 105 };
    const res = await times(5, () => call(gw, null, "POST", "/integrations/webhooks/zomato", order));
    expect(statuses(res)).toEqual(Array(5).fill(200));
    expect((await sql`select count(*)::int as n from online_orders where external_order_id = ${order.order_id}`)[0]!.n).toBe(1);
  });
});
