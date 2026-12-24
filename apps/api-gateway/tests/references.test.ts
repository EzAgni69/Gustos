import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROUTES } from "./catalogue.js";
import { company, type Branch, type Company } from "./company.js";
import { call, enabled, sql, startGateway, uuid, type Gateway } from "./harness.js";

/** A form can be tampered with: every id inside a request must belong to the caller's company and branch. */
describe.skipIf(!enabled)("ids inside requests", () => {
  let gw: Gateway, a: Company, b: Company;
  beforeAll(async () => {
    gw = await startGateway();
    [a, b] = [await company("AAA"), await company("BBB")];
  });
  afterAll(async () => { await gw?.stop(); await sql.end(); });

  const isId = (v: unknown) => typeof v === "string" && /^[0-9a-f]{8}-/.test(v) && v.length === 36;
  /** Every body that names ids, with one id at a time swapped for another branch's. */
  function* swaps(body: Record<string, unknown>, foreign: Record<string, unknown>): Generator<[string, Record<string, unknown>]> {
    for (const [k, v] of Object.entries(body)) {
      const f = foreign[k];
      if (isId(v) && v !== f && isId(f)) yield [k, { ...body, [k]: f }];
      else if (Array.isArray(v) && isId(v[0]) && Array.isArray(f)) yield [k, { ...body, [k]: f }];
      else if (Array.isArray(v) && v[0] && typeof v[0] === "object" && Array.isArray(f)) for (const [inner, x] of swaps(v[0], f[0])) yield [`${k}.${inner}`, { ...body, [k]: [x] }];
    }
  }
  const BUSINESS_ANSWERS = [400, 403, 404, 409];

  async function tamper(other: () => [Company, Branch], skip: (path: string, field: string) => boolean) {
    const problems: string[] = [];
    for (const r of ROUTES.filter((r) => r.body && r.method !== "GET" && r.path !== "/crm/coupons/validate")) {
      const [fc, fb] = other();
      const br = a.branches[0]!;
      const own = r.body!(a, br);
      for (const [field, body] of swaps(own, r.body!(fc, fb))) {
        if (skip(r.path, field)) continue;
        const res = await call(gw, a.owner, r.method, r.url(a, br), body);
        if (!BUSINESS_ANSWERS.includes(res.status)) problems.push(`${r.method} ${r.path} accepts a foreign ${field} (${res.status})`);
      }
    }
    return problems;
  }

  it("refuses another company's records", async () => {
    // orderId on loyalty/feedback: also covered here; restaurantId / code / pin are not ids
    expect(await tamper(() => [b, b.branches[0]!], (_, f) => f === "restaurantId" || f === "code")).toEqual([]);
  });

  it("refuses records of a sister branch where one branch's records must match", async () => {
    const sharedOrChoice = new Set(["outletId", "fromOutletId", "toOutletId", "franchiseId", "copyMenuFromOutletId", "restaurantId", "code", "outletIds",
      // staff may help out at a sister branch; an order can earn points at any branch
      "waiterId"]);
    expect(await tamper(() => [a, a.branches[1]!], (p, f) => sharedOrChoice.has(f) || p.startsWith("/crm") || ["/recipes menuItemId", "/hr/attendance/clock-out attendanceId"].includes(`${p} ${f}`))).toEqual([]);
  });

  it("does not let one company take over another's aggregator orders", async () => {
    const id = `R-${uuid()}`;
    const mine = await call(gw, a.owner, "POST", "/integrations/configs", { outletId: a.branches[2]!.id, provider: "SWIGGY", restaurantId: id });
    expect(mine.status).toBe(201);
    expect((await call(gw, b.owner, "POST", "/integrations/configs", { outletId: b.branches[2]!.id, provider: "SWIGGY", restaurantId: id })).status).toBe(409);
    expect((await call(gw, a.owner, "PUT", `/integrations/configs/${mine.data.id}`, { restaurantId: id, isActive: false })).status).toBe(200);
  });

  it("refuses records that do not exist", async () => {
    const problems: string[] = [];
    for (const r of ROUTES.filter((r) => r.body && r.path !== "/crm/coupons/validate")) {
      const own = r.body!(a, a.branches[0]!);
      const nobody = JSON.parse(JSON.stringify(own).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, () => uuid()));
      for (const [field, body] of swaps(own, nobody)) {
        if (field === "restaurantId" || field === "code") continue;
        const res = await call(gw, a.owner, r.method, r.url(a, a.branches[0]!), body);
        if (!BUSINESS_ANSWERS.includes(res.status)) problems.push(`${r.method} ${r.path} accepts an unknown ${field} (${res.status})`);
      }
    }
    expect(problems).toEqual([]);
  });
});
