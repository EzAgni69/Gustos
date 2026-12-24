import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OTHER_ROUTES, ROUTES, type Route } from "./catalogue.js";
import { company, type Branch, type Company } from "./company.js";
import { call, enabled, fingerprint, sql, startGateway, type Gateway, type Person } from "./harness.js";

const LEVELS = ["CHEF", "WAITER", "CASHIER", "MANAGER", "OWNER"] as const;
const label = (r: Route) => `${r.method} ${r.path}`;

describe.skipIf(!enabled)("who can see and change what", () => {
  let gw: Gateway, a: Company, b: Company, a1: Branch, a2: Branch, a3: Branch;
  beforeAll(async () => {
    gw = await startGateway();
    [a, b] = [await company("AAA"), await company("BBB")];
    [a1, a2, a3] = a.branches as [Branch, Branch, Branch];
  });
  afterAll(async () => { await gw?.stop(); await sql.end(); });

  it("knows every route the gateway serves", () => {
    const declared = new Set<string>();
    for (const file of fs.readdirSync(new URL("../src/routes", import.meta.url))) {
      const text = fs.readFileSync(new URL(`../src/routes/${file}`, import.meta.url), "utf8");
      for (const m of text.matchAll(/fastify\.(get|post|put|patch|delete)\(\s*["`]\/api\/v1([^"`]+)["`]/g)) {
        for (const verb of m[2]!.includes("${verb}") ? ["approve", "reject"] : [""]) declared.add(`${m[1]!.toUpperCase()} ${m[2]!.replace("${verb}", verb)}`);
      }
    }
    const known = new Set([...ROUTES.map(label), ...OTHER_ROUTES]);
    expect([...declared].filter((r) => !known.has(r))).toEqual([]);
    expect([...known].filter((r) => !declared.has(r))).toEqual([]);
  });

  it("never sends a password, PIN, POS key or integration secret to anyone", async () => {
    const leaks: string[] = [];
    for (const r of ROUTES.filter((r) => r.method === "GET")) {
      for (const who of [a.owner, a1.manager, a1.waiter]) {
        const res = await call(gw, who, "GET", r.url(a, a1));
        if (/LEAKED|7391|passwordHash|posKeyHash/.test(res.text)) leaks.push(`${label(r)} as ${who.role}`);
      }
    }
    expect(leaks).toEqual([]);
  });

  it("shows a branch user nothing of another branch or franchise", async () => {
    const leaks: string[] = [];
    // transfer-targets names the other branches on purpose (see branches.test.ts)
    for (const r of ROUTES.filter((r) => r.method === "GET" && r.path !== "/inventory/transfer-targets")) {
      for (const who of [a1.manager, a1.cashier, a1.waiter, a1.chef]) {
        const res = await call(gw, who, "GET", r.url(a, a1));
        for (const other of [a2.mark, a3.mark, `${a.mark}-F2`, "BBB"]) if (res.text.includes(other)) leaks.push(`${label(r)} as ${who.role} shows ${other}`);
      }
    }
    expect(leaks).toEqual([]);
  });

  it("shows the owner and head office every branch, and never another company", async () => {
    const problems: string[] = [];
    for (const url of ["/outlets?limit=500", "/users?limit=500", "/orders?limit=500", "/purchase-orders?limit=100", "/orders/export/csv", "/hr/payrolls?limit=500", "/stock/transactions?limit=500", "/deletion-requests?limit=200"]) {
      for (const who of [a.owner, a.head]) {
        const res = await call(gw, who, "GET", url);
        for (const br of a.branches) if (!res.text.includes(br.mark)) problems.push(`${url} as ${who.role} misses ${br.mark}`);
      }
    }
    for (const r of ROUTES.filter((r) => r.method === "GET")) {
      if ((await call(gw, a.owner, "GET", r.url(a, a1))).text.includes("BBB")) problems.push(`${label(r)} shows company BBB`);
    }
    expect(problems).toEqual([]);
  });

  it("refuses every ?outletId= trick a branch user can try", async () => {
    const leaks: string[] = [];
    for (const r of ROUTES.filter((r) => r.method === "GET" && !r.record && r.path !== "/inventory/transfer-targets")) {
      const base = r.url(a, a1).replace(/[?&]outletId=[^&]+/, (m) => (m[0] === "?" ? "?x=1" : ""));
      const glue = base.includes("?") ? "&" : "?";
      for (const trick of [`outletId=${a2.id}`, `outletId=${a2.id.toUpperCase()}`, `outletId=${a1.id}&outletId=${a2.id}`, `outletId=all`, `outletId=`, `outletId[]=${a2.id}`, `OUTLETID=${a2.id}`]) {
        const res = await call(gw, a1.manager, "GET", base + glue + trick);
        if (res.status >= 500 || res.text.includes(a2.mark)) leaks.push(`${label(r)} ?${trick.slice(0, 12)} → ${res.status}`);
      }
    }
    expect(leaks).toEqual([]);
  });

  // The whole database is fingerprinted: a refused request must not change a single row.
  const attack = async (attackers: { who: Person; name: string }[], routes: Route[], target: () => [Company, Branch]) => {
    const problems: string[] = [];
    const before = await fingerprint();
    for (const r of routes) {
      const [c, br] = target();
      for (const { who, name } of attackers) {
        const res = await call(gw, who, r.method, r.url(c, br), r.body?.(c, br));
        if (![400, 401, 403, 404].includes(res.status)) problems.push(`${label(r)} as ${name} → ${res.status}`);
        else if (res.text.includes(br.mark) || res.text.includes(c.mark)) problems.push(`${label(r)} as ${name} names the record`);
      }
    }
    const after = await fingerprint();
    const changed = Object.keys(after).filter((t) => after[t] !== before[t]);
    if (changed.length) problems.push(`changed tables: ${changed.join(", ")}`);
    return problems;
  };

  it("another company's owner can neither read nor change any record, even knowing its id", async () => {
    // Lists without a record in the URL answer with the caller's own data: only by-id and write routes are attacks
    const routes = ROUTES.filter((r) => (r.record || (r.method !== "GET" && r.path !== "/franchises" && !["/customers", "/vendors", "/crm/coupons", "/users"].includes(r.path))) || r.path === "/franchises/:id");
    expect(await attack([{ who: b.owner, name: "other owner" }, { who: b.head, name: "other head office" }], routes, () => [a, a1])).toEqual([]);
  });

  it("another branch's manager can neither read nor change a branch's records", async () => {
    const routes = ROUTES.filter((r) => r.record === "branch" || (r.method !== "GET" && !r.record && !["/customers", "/vendors", "/inventory/transfer", "/crm/loyalty/adjust"].includes(r.path)));
    expect(await attack([{ who: a2.manager, name: "sister branch" }, { who: a3.manager, name: "other franchise" }], routes, () => [a, a1])).toEqual([]);
  });

  it("a branch manager cannot change what every branch shares", async () => {
    expect(await attack([{ who: a1.manager, name: "branch manager" }], ROUTES.filter((r) => r.headOffice), () => [a, a1])).toEqual([]);
  });

  it("nobody below the required role gets in", async () => {
    const problems: string[] = [];
    const before = await fingerprint();
    const people = { CHEF: a1.chef, WAITER: a1.waiter, CASHIER: a1.cashier, MANAGER: a1.manager };
    for (const r of ROUTES) {
      for (const [role, who] of Object.entries(people)) {
        if (LEVELS.indexOf(role as (typeof LEVELS)[number]) >= LEVELS.indexOf(r.role)) continue;
        const res = await call(gw, who, r.method, r.url(a, a1), r.body?.(a, a1));
        if (res.status !== 403) problems.push(`${label(r)} as ${role} → ${res.status}`);
      }
      const anon = await call(gw, null, r.method, r.url(a, a1), r.body?.(a, a1));
      if (anon.status !== 401) problems.push(`${label(r)} without login → ${anon.status}`);
    }
    const after = await fingerprint();
    const changed = Object.keys(after).filter((t) => after[t] !== before[t]);
    expect({ problems, changed }).toEqual({ problems: [], changed: [] });
  });

  it("every route works for the people it is meant for", async () => {
    const problems: string[] = [];
    for (const r of [...ROUTES].sort((x, y) => Number(x.method === "DELETE") - Number(y.method === "DELETE"))) {
      if (["DELETE /outlets/:id", "DELETE /franchises/:id", "POST /deletion-requests/:id/reject"].includes(label(r))) continue; // see branches.test.ts
      const c = await company(`OK${ROUTES.indexOf(r)}`, [2]);
      const br = c.branches[0]!;
      const who = r.role === "OWNER" ? c.owner : r.headOffice ? c.head : { CHEF: br.chef, WAITER: br.waiter, CASHIER: br.cashier, MANAGER: br.manager }[r.role];
      if (r.path === "/hr/payrolls/generate") await sql`update users set outlet_id = ${br.id} where id = ${br.chef.id}`;
      const res = await call(gw, who, r.method, r.url(c, br), r.body?.(c, br));
      // A vendor with purchase orders and a category with sold dishes cannot be deleted
      if (["DELETE /vendors/:id", "DELETE /menu/categories/:id"].includes(label(r)) ? res.status !== 409 : res.status >= 300 && label(r) !== "GET /reports/tally-export") problems.push(`${label(r)} as ${who.role} → ${res.status} ${res.text.slice(0, 120)}`);
    }
    expect(problems).toEqual([]);
  });
});
