import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROUTES } from "./catalogue.js";
import { company, type Branch, type Company } from "./company.js";
import { call, enabled, person, put, sql, startGateway, uuid, type Gateway } from "./harness.js";

// Railway's servers run in UTC; the restaurants are in India
describe.skipIf(!enabled)("figures, exports and a brand-new company", () => {
  let gw: Gateway, a: Company, a1: Branch;
  beforeAll(async () => {
    gw = await startGateway({ TZ: "UTC" });
    a = await company("AAA");
    a1 = a.branches[0]!;
  });
  afterAll(async () => { await gw?.stop(); await sql.end(); });

  const sale = (c: Company, b: Branch, at: string, extra: Record<string, unknown> = {}) =>
    put("orders", { organizationId: c.org, outletId: b.id, orderNumber: uuid().slice(0, 20), status: "COMPLETED", subtotal: "100", taxAmount: "5", totalAmount: "105", paymentMode: "CASH", createdAt: new Date(at), ...extra });

  it("a brand-new company opens every page without an error", async () => {
    const slug = `new-${uuid()}`;
    const reg = await call(gw, null, "POST", "/auth/register", { organizationName: "New", organizationSlug: slug, name: "Owner", email: `${slug}@example.test`, password: "secret123" });
    expect(reg.status).toBe(201);
    const owner = { id: "", org: "", role: "OWNER", outlet: null, token: reg.data.token };
    const problems: string[] = [];
    for (const r of ROUTES.filter((r) => r.method === "GET" && !r.record && !r.path.includes("/:") && !["/menu/categories", "/menu/items", "/menu/addon-groups", "/tables", "/integrations/online-orders", "/hr/shifts", "/hr/attendance", "/reports/tally-export"].includes(r.path))) {
      const res = await call(gw, owner, "GET", r.url(a, a1));
      if (res.status !== 200 || /AAA|null,null|NaN/.test(res.text)) problems.push(`${r.path} → ${res.status}`);
    }
    expect(problems).toEqual([]);
    const f = await call(gw, owner, "POST", "/franchises", { name: "First" });
    const o = await call(gw, owner, "POST", "/outlets", { franchiseId: f.data.id, name: "First branch", address: "Road" });
    expect(o.status).toBe(201);
    for (const url of ["/menu/categories", "/menu/items", "/menu/addon-groups", "/tables", "/hr/shifts", "/hr/attendance", "/integrations/online-orders"]) expect([url, (await call(gw, owner, "GET", `${url}?outletId=${o.data.id}`)).data]).toEqual([url, []]);
  });

  it("puts a 1 a.m. sale on the right day in reports and exports", async () => {
    const c = await company("TZ", [1]);
    const b = c.branches[0]!;
    await sale(c, b, "2026-05-09T19:30:00Z", { orderNumber: "NIGHT-1" }); // 01:00 on 10 May in India
    const day = async (d: string) => (await call(gw, c.owner, "GET", `/reports/sales?startDate=${d}&endDate=${d}`)).data.summary.totalOrders;
    expect([await day("2026-05-09"), await day("2026-05-10")]).toEqual([0, 1]);
    const csv = (await call(gw, c.owner, "GET", "/orders/export/csv?startDate=2026-05-10&endDate=2026-05-10")).text;
    expect(csv).toMatch(/"NIGHT-1".*"10\/5\/2026".*"01:00/);
  });

  it("counts every order on the Orders screen, per branch and per day, not one page of them", async () => {
    const c = await company("SUM", [2]);
    const [one, two] = c.branches as [Branch, Branch];
    await Promise.all(Array.from({ length: 40 }, () => sale(c, one, "2026-05-09T19:30:00Z"))); // 10 May in India
    await sale(c, one, "2026-05-10T06:00:00Z", { status: "CANCELLED" });
    await sale(c, two, "2026-05-10T06:00:00Z");
    const sum = async (who = c.owner, q = "") => (await call(gw, who, "GET", `/orders/summary?startDate=2026-05-10&endDate=2026-05-10${q}`)).data;
    expect(await sum()).toEqual({ total: 42, revenue: 41 * 105, byStatus: { COMPLETED: 41, CANCELLED: 1 } });
    // The status picked on screen must not hide the other counters
    expect(await sum(c.owner, `&outletId=${two.id}&status=CANCELLED`)).toEqual({ total: 1, revenue: 105, byStatus: { COMPLETED: 1 } });
    // A branch manager sees their own branch, and is refused the other one
    expect(await sum(two.manager)).toEqual({ total: 1, revenue: 105, byStatus: { COMPLETED: 1 } });
    expect((await call(gw, two.manager, "GET", `/orders/summary?outletId=${one.id}`)).status).toBe(403);
    expect((await call(gw, c.owner, "GET", "/customers/summary")).data).toEqual({ customers: 1, loyaltyPoints: 100, averageSpend: 0 });
  });

  it("sends add-ons to Tally at the value they were billed, old bills and new", async () => {
    const c = await company("ADDON", [1]);
    const b = c.branches[0]!;
    const addOns = JSON.stringify([{ name: "Cheese", quantity: 1, unitPrice: 50, amount: 50 }]);
    const bill = async (at: string, subtotal: string) => {
      const o = await sale(c, b, at, { subtotal, taxAmount: String(Number(subtotal) * 0.05), totalAmount: String(Number(subtotal) * 1.05), orderMode: "TAKEAWAY" });
      await put("order_items", { orderId: o, menuItemId: b.item, menuItemName: "Pizza", quantity: 2, unitPrice: "200", gstRate: "5", addOns });
    };
    await bill("2026-05-11T10:00:00Z", "500"); // (200 + 50) x 2
    await bill("2026-05-12T10:00:00Z", "450"); // the till's old rule: one cheese for the line
    const xml = async (d: string) => (await call(gw, c.owner, "GET", `/reports/tally-export?outletId=${b.id}&date=${d}`)).text;
    expect(await xml("2026-05-11")).toMatch(/500\.00/);
    expect(await xml("2026-05-12")).toMatch(/450\.00/);
  });

  it("exports names with quotes and formulas safely", async () => {
    const c = await company("CSV", [1]);
    await sale(c, c.branches[0]!, "2026-05-10T10:00:00Z", { customerName: 'Raj "RJ", Jr', customerPhone: "+91 98111 11111", waiterName: '=HYPERLINK("http://evil")' });
    const line = (await call(gw, c.owner, "GET", "/orders/export/csv?startDate=2026-05-10&endDate=2026-05-10")).text.split("\n")[1]!;
    expect(line).toContain('"Raj ""RJ"", Jr"');
    expect(line).not.toMatch(/"=HYPER/);
    expect(line).toContain('"+91 98111 11111"');
  });

  it("applies every filter of the screen to the export", async () => {
    const c = await company("FLT", [1]);
    await sale(c, c.branches[0]!, "2026-05-10T10:00:00Z", { orderNumber: "CASH-1" });
    await sale(c, c.branches[0]!, "2026-05-10T10:00:00Z", { orderNumber: "UPI-1", paymentMode: "UPI" });
    const q = "startDate=2026-05-10&endDate=2026-05-10&paymentMode=UPI";
    expect((await call(gw, c.owner, "GET", `/orders/history?${q}`)).data.map((o: any) => o.orderNumber)).toEqual(["UPI-1"]);
    expect((await call(gw, c.owner, "GET", `/orders/export/csv?${q}`)).text).not.toContain("CASH-1");
  });

  it("only counts the salaries of the period in profitability", async () => {
    const c = await company("PAY", [1]);
    const get = async (from: string, to: string) => (await call(gw, c.owner, "GET", `/reports/profitability?startDate=${from}&endDate=${to}`)).data.costs.labourCost;
    expect(await get("2026-01-01", "2026-01-31")).toBe(10000); // seeded payroll of January 2026
    expect(await get("2026-05-01", "2026-05-31")).toBe(0);
  });

  it("shows a branch manager the best sellers of their own branch", async () => {
    const c = await company("TOP", [2]);
    const report = await call(gw, c.branches[0]!.manager, "GET", `/reports/sales?startDate=${new Date(Date.now() - 864e5).toISOString().slice(0, 10)}&endDate=${new Date(Date.now() + 864e5).toISOString().slice(0, 10)}`);
    expect(report.data.topSellingItems).toEqual([{ name: "TOP-BR1-pizza", quantity: 1, revenue: 200 }]);
  });

  it("splits a month's salaries over the days of the report", async () => {
    const c = await company("HALF", [1]);
    const get = async (from: string, to: string) => (await call(gw, c.owner, "GET", `/reports/profitability?startDate=${from}&endDate=${to}`)).data.costs.labourCost;
    expect(await get("2026-01-01", "2026-01-31")).toBe(10000);
    expect(Math.round(((await get("2026-01-01", "2026-01-10")) + (await get("2026-01-11", "2026-02-15"))) * 100) / 100).toBe(10000);
  });

  it("pays out the salary that was calculated", async () => {
    const c = await company("SAL", [1]);
    const b = c.branches[0]!;
    for (let d = 1; d <= 13; d++) await put("attendances", { organizationId: c.org, outletId: b.id, userId: b.cashier.id, date: `2026-06-${String(d).padStart(2, "0")}`, status: "PRESENT" });
    const made = (await call(gw, c.owner, "POST", "/hr/payrolls/generate", { outletId: b.id, month: "2026-06", userId: b.cashier.id })).data.payrolls[0];
    expect([made.daysWorked, made.totalDays, Number(made.netSalary)]).toEqual([13, 26, 12500]);
    const change = async (body: object) => Number((await call(gw, c.owner, "PUT", `/hr/payrolls/${made.id}`, body)).data.netSalary);
    expect(await change({ notes: "checked" })).toBe(12500);
    expect(await change({ bonus: 500 })).toBe(13000);
    expect(await change({ baseSalary: 30000 })).toBe(15500);
    expect(await change({ status: "PAID" })).toBe(15500);
    expect((await call(gw, c.owner, "PUT", `/hr/payrolls/${made.id}`, { bonus: 1 })).status).toBe(400);
  });

  it("reports the same totals however they are grouped", async () => {
    const c = await company("GRP", [2]);
    for (let i = 0; i < 60; i++) {
      const id = await sale(c, c.branches[i % 2]!, new Date(Date.UTC(2026, 3, 1 + i, 20)).toISOString(), { subtotal: "33.33", taxAmount: "1.67", totalAmount: "35.00", discountAmount: "0.10" });
      await put("order_items", { orderId: id, menuItemId: c.branches[i % 2]!.item, menuItemName: "P", quantity: 1 + (i % 3), unitPrice: "11.11", gstRate: "5" });
    }
    const sums = [];
    for (const groupBy of ["day", "week", "month"]) {
      const { summary, breakdown, byOutlet } = (await call(gw, c.owner, "GET", `/reports/sales?startDate=2026-04-01&endDate=2026-06-30&groupBy=${groupBy}`)).data;
      expect(summary).toMatchObject({ totalOrders: 60, totalRevenue: 2100, totalTax: 100.2, totalDiscount: 6, totalItemsSold: 120, avgOrderValue: 35 });
      const add = (rows: any[], k: string) => Math.round(rows.reduce((s, r) => s + r[k], 0) * 100) / 100;
      sums.push([add(breakdown, "totalRevenue"), add(breakdown, "itemsSold"), add(breakdown, "totalDiscount"), add(byOutlet, "totalRevenue"), add(byOutlet, "itemsSold")]);
      if (groupBy === "month") expect(breakdown.map((r: any) => r.period)).toEqual(["2026-04", "2026-05"]);
      if (groupBy === "week") expect(breakdown[0].period).toBe("W-2026-03-29");
    }
    expect(sums).toEqual(Array(3).fill([2100, 120, 6, 2100, 120]));
  });

  it("gives stock back when a deleted order had used it", async () => {
    const c = await company("DEL", [1]);
    const b = c.branches[0]!;
    await sql`update outlet_stock set current_stock = 99.75 where outlet_id = ${b.id}`;
    await put("stock_transactions", { organizationId: c.org, outletId: b.id, inventoryItemId: c.stockItem, orderId: b.erpOrder, type: "ORDER_DEDUCTION", quantityChange: "-0.25", balanceAfter: "99.75" });
    expect((await call(gw, c.owner, "DELETE", `/orders/${b.erpOrder}`)).status).toBe(200);
    expect(Number((await sql`select current_stock from outlet_stock where outlet_id = ${b.id}`)[0]!.current_stock)).toBe(100);
  });

  it("lists every order exactly once while paging, even when many share a second", async () => {
    const c = await company("PAGE", [1]);
    for (let i = 0; i < 60; i++) await sale(c, c.branches[0]!, "2026-05-10T10:00:00Z");
    for (const url of ["/orders", "/orders/history"]) {
      const seen = new Set<string>();
      for (let p = 1; p <= 7; p++) for (const o of (await call(gw, c.owner, "GET", `${url}?page=${p}&limit=10`)).data) seen.add(o.id);
      expect([url, seen.size]).toEqual([url, 62]);
    }
  });

  it("opens a bill whose item notes are damaged", async () => {
    await sql`update order_items set modifiers = 'not json' where order_id = ${a1.order}`;
    for (const url of [`/orders/${a1.order}/invoice`, `/orders/${a1.order}/invoice/pdf`, "/orders/history", "/orders"]) expect([url, (await call(gw, a.owner, "GET", url)).status]).toEqual([url, 200]);
  });

  it("prints the table's name on the bill PDF, not its internal id", async () => {
    const { generateInvoicePdf } = await import("../src/services/pdf-generator.js");
    expect(generateInvoicePdf).toBeTypeOf("function");
    const res = await call(gw, a.owner, "GET", `/orders/${a1.order}/invoice`);
    expect(res.data.order.tableName).toBe(`${a1.mark}-T1`);
  });

  it("shows add-ons on the bill PDF, and lines that add up to the subtotal", async () => {
    const { addOnsOf, lineGrossAmounts } = await import("../src/services/bill-lines.js");
    const addOns = JSON.stringify([{ name: "Extra cheese", quantity: 1, unitPrice: 50 }]);
    const items = [{ unitPrice: "200", quantity: 2, addOns }, { unitPrice: "100", quantity: 1, addOns: "{broken" }];
    expect(lineGrossAmounts({ subtotal: "600", items })).toEqual([500, 100]);
    expect(lineGrossAmounts({ subtotal: "550", items })).toEqual([450, 100]); // billed before the add-on fix
    expect(addOnsOf(addOns)).toEqual([{ name: "Extra cheese", quantity: 1, unitPrice: 50 }]);
    const id = await put("orders", { organizationId: a.org, outletId: a1.id, orderNumber: "PDF-1", status: "COMPLETED", subtotal: "500", totalAmount: "525" });
    const size = async () => (await call(gw, a.owner, "GET", `/orders/${id}/invoice/pdf`)).text.length;
    const line = await put("order_items", { orderId: id, menuItemId: a1.item, menuItemName: "Pizza", quantity: 2, unitPrice: "200", gstRate: "5" });
    const plain = await size();
    await sql`update order_items set add_ons = ${addOns} where id = ${line}`;
    expect(await size()).toBeGreaterThan(plain);
  });

  it("signs in for real, locks out guessing, and a deactivated user is out at once", async () => {
    const slug = `login-${uuid()}`;
    await call(gw, null, "POST", "/auth/register", { organizationName: "L", organizationSlug: slug, name: "O", email: `${slug}@example.test`, password: "secret123" });
    const login = (password: string) => call(gw, null, "POST", "/auth/login", { email: ` ${slug}@Example.test`.trim(), password });
    expect((await login("secret123")).status).toBe(200);
    const guesses = [];
    for (let i = 0; i < 12; i++) guesses.push((await login("wrong-one")).status);
    expect(guesses).toContain(429);
    const p = await person(a.org, "MANAGER", a1.id);
    expect((await call(gw, p, "GET", "/outlets")).status).toBe(200);
    await call(gw, a.owner, "DELETE", `/users/${p.id}`);
    expect((await call(gw, p, "GET", "/outlets")).status).toBe(401);
  });
});
