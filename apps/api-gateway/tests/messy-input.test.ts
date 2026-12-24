import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROUTES } from "./catalogue.js";
import { company, type Branch, type Company } from "./company.js";
import { call, enabled, put, sql, startGateway, uuid, type Gateway } from "./harness.js";

const NASTY: unknown[] = [
  null, "", " ", "\u0000", "a\u0000b", "x".repeat(70_000), "'; drop table orders; --", "🍕".repeat(200), "\ud800", -1, 0, 0.0001, 1e15, 1e308, -1e15, 2147483648,
  true, [], {}, [null], "NaN", "2026-02-31", "0000-00-00", "+275760-09-13T00:00:00.001Z", "99999-01-01", "ab:cd", "99:99", uuid(), "not-a-uuid",
];

describe.skipIf(!enabled)("messy input", () => {
  let gw: Gateway, a: Company, b: Branch;
  beforeAll(async () => {
    gw = await startGateway();
    a = await company("AAA");
    b = a.branches[0]!;
  });
  afterAll(async () => { await gw?.stop(); await sql.end(); });

  it("answers every wrong value in every form field with a clear refusal, never a crash", async () => {
    const problems = new Set<string>();
    let sent = 0;
    const routes = ROUTES.filter((r) => r.body);
    const attack = async (r: (typeof ROUTES)[number], field: string, body: unknown, bad: unknown) => {
      sent++;
      const res = await call(gw, a.owner, r.method, r.url(a, b), body);
      if (res.status >= 500) problems.add(`${r.method} ${r.path} ${field} = ${JSON.stringify(bad)?.slice(0, 30)} → ${res.status}`);
    };
    await Promise.all(routes.map(async (r) => {
      const own = r.body!(a, b);
      for (const bad of [null, [], "text", 5, "{broken", ""]) await attack(r, "(body)", bad, bad);
      for (const [k, v] of Object.entries(own)) {
        for (const bad of NASTY) await attack(r, k, { ...r.body!(a, b), [k]: bad }, bad);
        if (Array.isArray(v) && v[0] && typeof v[0] === "object") for (const inner of Object.keys(v[0])) for (const bad of NASTY) await attack(r, `${k}.${inner}`, { ...r.body!(a, b), [k]: [{ ...v[0], [inner]: bad }] }, bad);
      }
    }));
    expect(sent).toBeGreaterThan(5000);
    expect([...problems]).toEqual([]);
  });

  it("answers wrong ids and filters in the address with a clear refusal", async () => {
    const problems = new Set<string>();
    const params = ["page", "limit", "search", "status", "date", "month", "startDate", "endDate", "outletId", "minAmount", "maxAmount", "userId", "role", "isActive", "inventoryItemId", "customerId", "sortBy", "groupBy", "franchiseId", "categoryId", "type"];
    const values = ["", "%00", "-1", "0", "1e99", "99999999999999999999", "abc", "2026-99-99", "2026-02-31", "0000-00-00", "2026-13", "%25_%5C", "'", "[]", "NaN", "Infinity", uuid()];
    await Promise.all(ROUTES.filter((r) => r.method === "GET").map(async (r) => {
      const url = r.url(a, b);
      for (const p of params) for (const v of values) {
        const res = await call(gw, a.owner, "GET", `${url}${url.includes("?") ? "&" : "?"}${p}=${v}`);
        if (res.status >= 500) problems.add(`${r.path}?${p}=${v} → ${res.status}`);
        const swapped = url.replace(new RegExp(`${p}=[^&]*`), `${p}=${v}`);
        if (swapped !== url && (await call(gw, a.owner, "GET", swapped)).status >= 500) problems.add(`${r.path}?${p}:=${v} → 500`);
      }
    }));
    for (const r of ROUTES.filter((r) => r.record)) for (const id of ["abc", "%00", "..%2f..", "1'", uuid(), "null"]) {
      const url = r.url(a, b).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, id);
      const res = await call(gw, a.owner, r.method, url, r.body?.(a, b));
      if (res.status >= 500 || res.status < 400) problems.add(`${r.method} ${url} → ${res.status}`);
    }
    expect([...problems]).toEqual([]);
  });

  it("refuses values that make no business sense", async () => {
    const rule = (method: string, url: string, body: object) => [method, url, body] as const;
    const today = new Date(Date.now() - 864e5);
    const bad = [
      rule("POST", "/inventory", { name: "X", unit: "kg", costPerUnit: -5 }),
      rule("POST", "/inventory", { name: "X", unit: "kg", minimumStock: -5 }),
      rule("POST", "/inventory", { name: "   ", unit: "kg" }),
      rule("PUT", `/inventory/${a.stockItem}`, { outletId: b.id, currentStock: -3 }),
      rule("POST", "/crm/coupons", { code: "P500", type: "PERCENTAGE", value: 500, validFrom: "2026-01-01", validUntil: "2030-01-01" }),
      rule("POST", "/crm/coupons", { code: "BACK", type: "FLAT", value: 5, validFrom: "2030-01-01", validUntil: "2026-01-01" }),
      rule("POST", "/crm/coupons", { code: "  ", type: "FLAT", value: 5, validFrom: "2026-01-01", validUntil: "2030-01-01" }),
      rule("POST", "/hr/attendance", { userId: b.chef.id, outletId: b.id, date: "2026-02-31" }),
      rule("POST", "/hr/attendance", { userId: b.chef.id, outletId: b.id, date: "2026-02-10", clockIn: "2026-02-10T10:00:00Z", clockOut: "2026-02-10T08:00:00Z" }),
      rule("PUT", `/hr/attendance/${b.attendance}`, { clockIn: "2026-02-10T10:00:00Z", clockOut: "2026-02-10T08:00:00Z" }),
      rule("PUT", `/hr/attendance/${b.attendance}`, { clockOut: today.toISOString() }),
      rule("POST", "/hr/shifts", { outletId: b.id, name: "Odd", startTime: "25:00", endTime: "99:99" }),
      rule("POST", "/hr/payrolls/generate", { outletId: b.id, month: "2026-13" }),
      rule("PUT", `/organizations/${a.org}`, { timezone: "Mars/Phobos" }),
      rule("POST", "/orders", { outletId: b.id, items: [{ menuItemId: b.item, quantity: 1, addOns: [{ name: "Trick", quantity: 1, unitPrice: -199 }] }] }),
      rule("POST", "/outlets", { franchiseId: b.franchise, name: "   ", address: "R" }),
      rule("POST", "/franchises", { name: "  " }),
      rule("POST", "/customers", { name: " ", phone: " " }),
      rule("POST", "/menu/items", { outletId: b.id, categoryId: b.category, name: "V", price: 10, variants: "not json" }),
      rule("POST", "/tables", { outletId: b.id, name: "  ", capacity: 4 }),
      rule("POST", "/users", { outletId: b.id, name: "No login", email: "n@example.test", role: "SUPER_ADMIN" }),
    ];
    const accepted: string[] = [];
    for (const [method, url, body] of bad) {
      const res = await call(gw, a.owner, method, url, body);
      if (res.status < 400 || res.status >= 500) accepted.push(`${method} ${url.replace(/[0-9a-f-]{36}/, ":id")} ${JSON.stringify(body).replace(/[0-9a-f-]{36}/g, "…").slice(0, 90)} → ${res.status}`);
    }
    expect(accepted).toEqual([]);
  });

  it("accepts an update that changes nothing without crashing", async () => {
    const problems: string[] = [];
    for (const r of ROUTES.filter((r) => r.body && (r.method === "PUT" || r.method === "PATCH"))) {
      const res = await call(gw, a.owner, r.method, r.url(a, b), {});
      if (res.status >= 500) problems.push(`${r.method} ${r.path} → ${res.status}`);
    }
    expect(problems).toEqual([]);
  });

  it("tells the user which field is wrong", async () => {
    const res = await call(gw, a.owner, "POST", "/outlets", { franchiseId: b.franchise, name: "", address: "R" });
    expect(res.body.message).toMatch(/name/i);
  });

  it("searches for % and _ as typed", async () => {
    for (const name of ["50% off lady", "under_score"]) await put("customers", { organizationId: a.org, name, phone: uuid().slice(0, 15) });
    const found = async (s: string) => (await call(gw, a.owner, "GET", `/customers?limit=500&search=${encodeURIComponent(s)}`)).data.map((c: any) => c.name);
    expect(await found("50%")).toEqual(["50% off lady"]);
    expect(await found("r_s")).toEqual(["under_score"]);
  });
});
