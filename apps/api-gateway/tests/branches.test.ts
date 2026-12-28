import { io, type Socket } from "socket.io-client";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company, rows, type Branch, type Company } from "./company.js";
import { call, enabled, person, POS_KEY, put, REDIS_URL, sleep, sql, startGateway, type Gateway } from "./harness.js";

describe.skipIf(!enabled)("opening, running and closing branches", () => {
  let gw: Gateway, a: Company, a1: Branch, a2: Branch, a3: Branch;
  beforeAll(async () => {
    gw = await startGateway();
    a = await company("AAA");
    [a1, a2, a3] = a.branches as [Branch, Branch, Branch];
  });
  afterAll(async () => { await gw?.stop(); await sql.end(); });
  const names = (res: { data: any }) => (res.data as any[]).map((x) => x.name);
  const newBranch = (extra: Record<string, unknown> = {}) => ({ franchiseId: a1.franchise, name: "New", address: "Road", ...extra });

  it("opens 15 branches at the same moment, each with its own bill prefix", async () => {
    const res = await Promise.all(Array.from({ length: 15 }, (_, i) => call(gw, a.owner, "POST", "/outlets", newBranch({ name: `Rush ${i}` }))));
    expect(res.map((r) => r.status)).toEqual(Array(15).fill(201));
    expect(new Set(res.map((r) => r.data.billPrefix)).size).toBe(15);
  });

  it("renames and removes a section of the floor plan, for its own branch only", async () => {
    const c = await company("ROOMS", [2]);
    const [one, two] = c.branches as [Branch, Branch];
    await sql`delete from dining_tables where outlet_id in ${sql([one.id, two.id])}`;
    const table = (outletId: string, name: string, section: string | null, posX: number | null = 3) => put("dining_tables", { outletId, name, capacity: 4, section, posX, posY: posX });
    for (const b of [one, two]) for (const [n, s] of [["T1", "Indoor"], ["T2", "Indoor"], ["T3", "Outdoor"], ["T4", null]] as const) await table(b.id, n, s);
    const plan = async (b: Branch) => Object.fromEntries((await sql`select name, section, pos_x from dining_tables where outlet_id = ${b.id} order by name`).map((t) => [t.name, [t.section, t.pos_x]]));
    const change = (from: string | null, to: string | null, who = one.manager, b = one) => call(gw, who, "PUT", "/tables/sections", { outletId: b.id, from, to });
    const before = await plan(two);

    expect((await change("Indoor", "  AC   Hall ")).status).toBe(200); // the tables keep their places
    expect(await plan(one)).toEqual({ T1: ["AC Hall", 3], T2: ["AC Hall", 3], T3: ["Outdoor", 3], T4: [null, 3] });
    await change(null, "ac hall"); // joins the one there is, and is placed anew
    expect((await plan(one)).T4).toEqual(["AC Hall", null]);
    await change("Outdoor", null); // removed: nobody is in the Main Area, so the room stays as it was
    expect((await plan(one)).T3).toEqual([null, 3]);
    await change("AC Hall", "Unsectioned");
    expect(new Set(Object.values(await plan(one)).map(([s]) => s))).toEqual(new Set([null]));
    expect((await change("Indoor", "X")).status).toBe(404);

    expect((await change("Indoor", "X", one.manager, two)).status).toBeGreaterThanOrEqual(400);
    expect((await change("Indoor", "X", a.owner, two)).status).toBeGreaterThanOrEqual(400);
    expect(await plan(two)).toEqual(before);

    // Two managers at once: one name wins, the room is never split
    await Promise.all(["Red", "Blue", "Green"].map((name) => change("Indoor", name, c.owner, two)));
    const now = await plan(two);
    expect(now.T1[0]).toBe(now.T2[0]);
    expect(["Red", "Blue", "Green"]).toContain(now.T1[0]);
  });

  it("refuses a bill prefix another branch uses, however it is typed", async () => {
    expect((await call(gw, a.owner, "POST", "/outlets", newBranch({ billPrefix: ` ${a1.prefix.toLowerCase()} ` }))).status).toBe(409);
    expect((await call(gw, a.owner, "PUT", `/outlets/${a2.id}`, { billPrefix: a1.prefix })).status).toBe(409);
  });

  it("assigns floor staff to the first branch when the second one opens, even if two open at once", async () => {
    const solo = await company("SOLO", [1]);
    await sql`update users set outlet_id = null where organization_id = ${solo.org} and role <> 'OWNER'`;
    const open = () => call(gw, solo.owner, "POST", "/outlets", { franchiseId: solo.franchises[0], name: "B", address: "R" });
    const res = await Promise.all([open(), open(), open()]);
    expect(res.map((r) => r.status)).toEqual([201, 201, 201]);
    const staff = await sql`select role, outlet_id from users where organization_id = ${solo.org} and role in ('CASHIER','WAITER','CHEF')`;
    expect(staff.map((s) => s.outlet_id)).toEqual(staff.map(() => solo.branches[0]!.id));
  });

  it("copies a menu so the two branches never share a row", async () => {
    const res = await call(gw, a.owner, "POST", "/outlets", newBranch({ name: "Copy", copyMenuFromOutletId: a1.id }));
    expect(res.data.menuCopied).toMatchObject({ categories: 1, items: 2, addOnGroups: 1, addOnOptions: 1 });
    const items = await call(gw, a.owner, "GET", `/menu/items?outletId=${res.data.id}`);
    await call(gw, a.owner, "PUT", `/menu/items/${items.data[0].id}`, { price: 999 });
    expect((await call(gw, a.owner, "GET", `/menu/items?outletId=${a1.id}`)).data.map((i: any) => Number(i.price)).sort()).toEqual([200, 300]);
  });

  it("a copied menu keeps its recipes, so stock goes down at the new branch too", async () => {
    const res = await call(gw, a.owner, "POST", "/outlets", newBranch({ name: "CopyR", copyMenuFromOutletId: a1.id }));
    const copied = await sql`select ri.inventory_item_id, ri.quantity from recipes r join menu_items m on m.id = r.menu_item_id join recipe_ingredients ri on ri.recipe_id = r.id where m.outlet_id = ${res.data.id}`;
    expect(copied.map((r) => [r.inventory_item_id, Number(r.quantity)])).toEqual([[a.stockItem, 0.25]]);
  });

  it("refuses to delete a branch that has sales, and keeps every bill", async () => {
    const before = [await rows("orders", a1.id), await rows("invoices", a1.id), await rows("stock_transactions", a1.id)];
    const res = await call(gw, a.owner, "DELETE", `/outlets/${a1.id}`);
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/deactivate/i);
    expect([await rows("orders", a1.id), await rows("invoices", a1.id), await rows("stock_transactions", a1.id)]).toEqual(before);
  });

  it("refuses to delete a franchise whose branches have sales", async () => {
    expect((await call(gw, a.owner, "DELETE", `/franchises/${a3.franchise}`)).status).toBe(409);
    expect((await rows("orders", a3.id)).length).toBe(2);
  });

  it("deletes an unused branch and an unused franchise", async () => {
    const f = await call(gw, a.owner, "POST", "/franchises", { name: "Mistake" });
    const o = await call(gw, a.owner, "POST", "/outlets", newBranch({ franchiseId: f.data.id, name: "Oops", copyMenuFromOutletId: a1.id }));
    expect((await call(gw, a.owner, "DELETE", `/franchises/${f.data.id}`)).status).toBe(409);
    expect((await call(gw, a.owner, "DELETE", `/outlets/${o.data.id}`)).status).toBe(200);
    expect((await call(gw, a.owner, "DELETE", `/franchises/${f.data.id}`)).status).toBe(200);
  });

  it("never turns a branch manager into head office when their branch goes", async () => {
    const o = await call(gw, a.owner, "POST", "/outlets", newBranch({ name: "Short-lived" }));
    const boss = await person(a.org, "MANAGER", o.data.id);
    const res = await call(gw, a.owner, "DELETE", `/outlets/${o.data.id}`);
    expect(res.status).toBe(409); // staff must be moved first
    expect(names(await call(gw, boss, "GET", "/outlets"))).toEqual(["Short-lived"]);
    await call(gw, a.owner, "PUT", `/users/${boss.id}`, { outletId: a1.id });
    expect((await call(gw, a.owner, "DELETE", `/outlets/${o.data.id}`)).status).toBe(200);
  });

  it("a closed branch keeps its history but takes no new work", async () => {
    const c = await company("CLOSE");
    const [open, closed] = c.branches as [Branch, Branch];
    expect((await call(gw, c.owner, "PUT", `/outlets/${closed.id}`, { isActive: false })).status).toBe(200);
    expect((await call(gw, c.owner, "GET", `/orders?outletId=${closed.id}`)).body.pagination.total).toBe(2);
    const work: [string, object][] = [
      ["/orders", { outletId: closed.id, items: [{ menuItemId: closed.item, quantity: 1 }] }],
      ["/purchase-orders", { outletId: closed.id, vendorId: c.vendor, items: [{ inventoryItemId: c.stockItem, quantity: 1, unitPrice: 1 }] }],
      ["/inventory/transfer", { fromOutletId: open.id, toOutletId: closed.id, inventoryItemId: c.stockItem, quantity: 1 }],
      ["/users", { outletId: closed.id, name: "N", role: "WAITER" }],
    ];
    for (const [url, body] of work) expect([url, (await call(gw, c.owner, "POST", url, body)).status]).toEqual([url, 400]);
    // its leftover stock can still be sent back
    expect((await call(gw, c.owner, "POST", "/inventory/transfer", { fromOutletId: closed.id, toOutletId: open.id, inventoryItemId: c.stockItem, quantity: 100 })).status).toBe(200);
    // sales still waiting on its till are accepted
    await sql`update outlets set pos_key_hash = null where organization_id = ${c.org}`;
    const push = await call(gw, null, "GET", `/sync/pull?outletId=${closed.id}`, undefined, { "x-pos-api-key": POS_KEY });
    expect(push.status).toBe(200);
  });

  it("only the owner or head office opens and closes branches", async () => {
    expect((await call(gw, a1.manager, "PUT", `/outlets/${a1.id}`, { isActive: false })).status).toBe(403);
    expect((await call(gw, a1.manager, "PUT", `/outlets/${a1.id}`, { address: "New road" })).status).toBe(200);
    expect((await call(gw, a.head, "PUT", `/outlets/${a1.id}`, { requireDeletionApproval: true })).status).toBe(403);
  });

  it("filters branches and staff by active and inactive", async () => {
    const gone = await put("outlets", { franchiseId: a1.franchise, organizationId: a.org, name: "Closed one", isActive: false });
    const on = (await call(gw, a.owner, "GET", "/outlets?isActive=true&limit=500")).data;
    const off = (await call(gw, a.owner, "GET", "/outlets?isActive=false&limit=500")).data;
    expect(off.map((o: any) => o.id)).toEqual([gone]);
    expect(on.some((o: any) => o.id === gone)).toBe(false);
  });

  it("applies a move to another branch at once, on every request", async () => {
    const m = await person(a.org, "MANAGER", a1.id);
    expect(names(await call(gw, m, "GET", "/outlets"))).toHaveLength(1);
    await call(gw, a.owner, "PUT", `/users/${m.id}`, { outletId: a2.id });
    expect((await call(gw, m, "GET", `/orders/${a1.order}`)).status).toBe(404);
    expect((await call(gw, m, "GET", `/orders/${a2.order}`)).status).toBe(200);
  });

  it("moves stock between branches without showing one branch the other's levels", async () => {
    const res = await call(gw, a1.manager, "POST", "/inventory/transfer", { fromOutletId: a1.id, toOutletId: a2.id, inventoryItemId: a.stockItem, quantity: 1 });
    expect(res.status).toBe(200);
    expect(res.data.from.currentStock).toBe(99);
    expect(res.data.to.currentStock ?? null).toBeNull();
    expect((await call(gw, a1.manager, "POST", "/inventory/transfer", { fromOutletId: a2.id, toOutletId: a1.id, inventoryItemId: a.stockItem, quantity: 1 })).status).toBe(403);
  });

  it("lets a branch user pick the branch to send stock to, by name only", async () => {
    const res = await call(gw, a1.manager, "GET", "/inventory/transfer-targets");
    expect(res.status).toBe(200);
    expect(res.data.map((o: any) => o.id)).toContain(a2.id);
    expect(res.data.map((o: any) => o.id)).not.toContain(a1.id);
    expect(Object.keys(res.data[0]).sort()).toEqual(["id", "name"]);
  });

  it("branch totals add up to the company total", async () => {
    const range = "startDate=2020-01-01&endDate=2030-12-31";
    const all = (await call(gw, a.owner, "GET", `/reports/sales?${range}`)).data;
    const each = await Promise.all(a.branches.map(async (b) => (await call(gw, a.owner, "GET", `/reports/sales?${range}&outletId=${b.id}`)).data.summary.totalRevenue));
    expect(all.summary.totalRevenue).toBe(each.reduce((x, y) => x + y, 0));
    expect(all.byOutlet.reduce((s: number, o: any) => s + o.totalRevenue, 0)).toBe(all.summary.totalRevenue);
    const mine = (await call(gw, a1.manager, "GET", `/reports/sales?${range}`)).data;
    expect(mine.byOutlet.map((o: any) => o.outletId)).toEqual([a1.id]);
    expect(mine.summary.totalRevenue).toBe(210);
  });

  it("names the branch on every line of an all-branch export", async () => {
    const csv = (await call(gw, a.owner, "GET", "/orders/export/csv")).text;
    for (const b of a.branches) expect(csv).toMatch(new RegExp(`POS-${b.mark}".*${b.mark}-outlet`));
  });

  it("each till only gets its own branch's menu, tables and floor staff", async () => {
    const res = await call(gw, null, "GET", `/sync/pull?outletId=${a3.id}`, undefined, { "x-pos-api-key": POS_KEY });
    // a3 has its own key, so the shared one is refused
    expect(res.status).toBe(401);
    await sql`update outlets set pos_key_hash = null where id = ${a3.id}`;
    const key = (await call(gw, a.owner, "POST", `/outlets/${a3.id}/pos-key`)).data.posApiKey;
    const pull = await call(gw, null, "GET", `/sync/pull?outletId=${a3.id}`, undefined, { "x-pos-api-key": key });
    expect(pull.status).toBe(200);
    for (const other of [a1, a2]) expect(pull.text).not.toContain(other.mark);
    expect((await call(gw, null, "GET", `/sync/pull?outletId=${a2.id}`, undefined, { "x-pos-api-key": key })).status).toBe(403);
    expect((await call(gw, a.owner, "DELETE", `/outlets/${a3.id}/pos-key`)).status).toBe(200);
    expect((await call(gw, null, "GET", `/sync/pull?outletId=${a3.id}`, undefined, { "x-pos-api-key": key })).status).toBe(401);
  });

  it("sends the branch's FSSAI number to its till, and refuses a mistyped one", async () => {
    const c = await company("FSSAI", [1]);
    const [b] = c.branches as [Branch];
    await sql`update outlets set pos_key_hash = null where id = ${b.id}`;
    const save = (fssaiLicenseNo: string | null) => call(gw, c.owner, "PUT", `/outlets/${b.id}`, { fssaiLicenseNo });
    const onTill = async () => (await call(gw, null, "GET", `/sync/pull?outletId=${b.id}`, undefined, { "x-pos-api-key": POS_KEY })).data.outletConfig.fssaiLicenseNo;
    expect((await save(" 11223344556677 ")).status).toBe(200);
    expect(await onTill()).toBe("11223344556677");
    for (const wrong of ["1122334455667", "112233445566778", "1122334455667A"]) expect((await save(wrong)).status).toBe(400);
    expect(await onTill()).toBe("11223344556677");
    expect((await save(null)).status).toBe(200);
    expect(await onTill()).toBeNull();
  });

  describe("live updates", () => {
    const listen = async (token: string) => {
      const s: Socket = io(gw.base, { auth: { token }, transports: ["websocket"], reconnection: false });
      const got: string[] = [];
      s.on("cloud:sync_update", (d) => got.push(d.outletId));
      await new Promise<void>((ok, no) => { s.on("connect", ok); s.on("connect_error", no); });
      return { s, got };
    };
    const announce = async (outletId: string) => {
      const r = new Redis(REDIS_URL);
      await r.publish("sync-events", JSON.stringify({ eventType: "ORDER_CREATED", organizationId: a.org, outletId, payload: {} }));
      await r.quit();
      await sleep(300);
    };

    it("reach only the people of that branch", async () => {
      const [one, two, boss] = await Promise.all([listen(a1.manager.token), listen(a2.manager.token), listen(a.owner.token)]);
      two.s.emit("join:store", { outletId: a1.id });
      await sleep(200);
      await announce(a1.id);
      expect([one.got, two.got, boss.got]).toEqual([[a1.id], [], [a1.id]]);
      for (const x of [one, two, boss]) x.s.close();
    });

    it("stop for someone who is moved to another branch or deactivated", async () => {
      const m = await person(a.org, "MANAGER", a1.id);
      const { s, got } = await listen(m.token);
      await call(gw, a.owner, "PUT", `/users/${m.id}`, { outletId: a2.id });
      await sleep(300);
      await announce(a1.id);
      expect(got).not.toContain(a1.id);
      s.close();
      const again = await listen(m.token);
      await call(gw, a.owner, "DELETE", `/users/${m.id}`);
      await sleep(300);
      await announce(a2.id);
      expect(again.got).toEqual([]);
      again.s.close();
    });
  });

  it("keeps two companies with the same branch names, prefixes and phone numbers apart", async () => {
    const twin = await company("AAA");
    const res = await call(gw, twin.owner, "GET", "/orders?limit=500");
    expect(res.data.every((o: any) => o.organizationId === twin.org)).toBe(true);
    expect((await call(gw, twin.owner, "POST", "/customers", { name: "Same", phone: "9822222222" })).status).toBe(201);
    expect((await call(gw, a.owner, "POST", "/customers", { name: "Same", phone: "9822222222" })).status).toBe(201);
  });
});
