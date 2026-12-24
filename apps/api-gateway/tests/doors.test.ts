import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import bcrypt from "bcrypt";
import { Queue } from "bullmq";
import { io, type Socket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company, type Branch, type Company } from "./company.js";
import { call, enabled, POS_KEY, put, REDIS_URL, sleep, sql, startGateway, uuid, type Gateway } from "./harness.js";

const PASSWORD = "Right-password-1";

/** What comes in from outside without an ERP login: sign-in, tills, live connections, aggregators, update checks. */
describe.skipIf(!enabled)("the doors to the outside", () => {
  let gw: Gateway, a: Company, b: Branch, b2: Branch, github: http.Server;
  let lookups = 0;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    github = http.createServer(() => { lookups++; }).listen(0, "127.0.0.1");
    await new Promise((r) => github.once("listening", r));
    // On Railway the edge names the visitor in X-Real-IP
    gw = await startGateway({ RAILWAY_ENVIRONMENT: "test", POS_UPDATE_GITHUB_API: `http://127.0.0.1:${(github.address() as AddressInfo).port}` });
    a = await company("AAA");
    [b, b2] = a.branches as [Branch, Branch];
    await sql`update outlets set pos_key_hash = null`;
    await sql`update integration_configs set webhook_secret = null`;
    await sql`update users set password_hash = ${await bcrypt.hash(PASSWORD, 4)}`;
  });
  afterAll(async () => { for (const s of sockets) s.close(); github?.close(); github?.closeAllConnections(); await gw?.stop(); await sql.end(); });

  const till = (at: Branch = b, key = POS_KEY) => ({ "x-pos-api-key": key, "x-outlet-id": at.id });
  const connect = (auth: Record<string, unknown>, to = gw, options = {}) =>
    new Promise<Socket>((ok, no) => {
      const s = io(to.base, { auth, transports: ["websocket"], reconnection: false, forceNew: true, ...options });
      sockets.push(s);
      s.once("connect", () => ok(s));
      s.once("connect_error", no);
    });
  const until = async (what: string, check: () => unknown, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!(await check())) { if (Date.now() > end) throw new Error(`Never happened: ${what}`); await sleep(50); }
  };

  describe("signing in", () => {
    const login = async (email: string, password: string, from: string, forged = "203.0.113.1") =>
      (await call(gw, null, "POST", "/auth/login", { email, password }, { "x-real-ip": from, "x-forwarded-for": forged })).status;
    const mail = async (id: string) => (await sql`select email from users where id = ${id}`)[0]!.email as string;

    it("a stranger's guesses do not lock the owner out", async () => {
      const owner = await mail(a.owner.id);
      const guesses = [];
      for (let i = 0; i < 15; i++) guesses.push(await login(owner, "wrong-password", "198.51.100.1"));
      expect(guesses.slice(10)).toEqual(Array(5).fill(429));
      expect(await login(owner, PASSWORD, "198.51.100.2")).toBe(200);
    });

    it("guessing is slowed down even when every request claims another address", async () => {
      const seen = [];
      for (let i = 0; i < 50; i++) seen.push(await login(`nobody${i}@example.test`, "wrong-password", "198.51.100.3", `203.0.113.${i}`));
      expect(seen.filter((s) => s === 401)).toHaveLength(30);
      // spread over really different addresses the account itself is protected
      const victim = await mail(b.cashier.id);
      const spread = await Promise.all(Array.from({ length: 130 }, (_, i) => login(victim, "wrong-password", `192.0.2.${i}`)));
      expect(spread.filter((s) => s === 401)).toHaveLength(100);
    });

    it("sixty people behind one office address can all sign in", async () => {
      const people = [a.head, b.manager, b.waiter, b.chef, b2.manager];
      const mails = await Promise.all(people.map((p) => mail(p.id)));
      const seen = [];
      for (let i = 0; i < 60; i++) seen.push(await login(mails[i % 5]!, PASSWORD, "198.51.100.9"));
      expect(new Set(seen)).toEqual(new Set([200]));
    });
  });

  describe("tills", () => {
    const push = (events: unknown[], at = b) => call(gw, null, "POST", "/sync/push", { events }, till(at));
    const event = (localTimestamp: unknown) => ({ id: uuid(), eventType: "ORDER_SNAPSHOT", payload: { orderId: uuid() }, localTimestamp });

    it("takes a sale whatever the till's clock says", async () => {
      for (const time of ["-002000-01-01T00:00:00Z", "+200000-01-01T00:00:00Z", "not a date", 5, null, undefined]) {
        const e = event(time);
        expect([time, (await push([e])).status]).toEqual([time, 200]);
        const [saved] = await sql`select local_timestamp from sync_queue where payload like ${`%${e.id}%`}`;
        expect(Math.abs(saved!.local_timestamp.getTime() - Date.now())).toBeLessThan(24 * 36e5);
      }
    });

    it("refuses absurdly nested data for good, so the till does not repeat it for ever", async () => {
      const deep = "[".repeat(200_000) + "]".repeat(200_000);
      const res = await call(gw, null, "POST", "/sync/push", `{"events":[{"id":"d","eventType":"ORDER_SNAPSHOT","payload":{"a":${deep}}}]}`, till());
      expect(res.status).toBe(400);
      expect((await call(gw, null, "POST", "/auth/login", `{"email":"\\u0000","a":${deep}}`)).status).toBe(400);
    });

    it("a full database means 'later', not 'wrong'", async () => {
      await sql`create or replace function full_disk() returns trigger as $$ begin raise exception 'full' using errcode = '53100'; end $$ language plpgsql`;
      await sql`create trigger full_disk before insert on sync_queue for each row execute function full_disk()`;
      const res = await push([event(new Date().toISOString())]);
      await sql`drop trigger full_disk on sync_queue`;
      expect(res.status).toBe(503);
    });

    it("keeps one heartbeat row per branch when it reports many times at once", async () => {
      await sql`delete from pos_heartbeats where outlet_id = ${b.id}`;
      const res = await Promise.all(Array.from({ length: 12 }, () => call(gw, null, "POST", "/sync/heartbeat", {}, till())));
      expect(new Set(res.map((r) => r.status))).toEqual(new Set([200]));
      expect((await sql`select 1 from pos_heartbeats where outlet_id = ${b.id}`).length).toBe(1);
    });

    it("cancels or deletes an order only if the till will hear of it", async () => {
      await sql`create or replace function broken() returns trigger as $$ begin raise exception 'broken'; end $$ language plpgsql`;
      const order = await put("orders", { organizationId: a.org, outletId: b2.id, orderNumber: "B-77", status: "PLACED" });
      const status = async () => (await sql`select status from orders where id = ${order}`)[0]?.status;
      await sql`create trigger broken before insert on sync_queue for each row execute function broken()`;
      const cancel = await call(gw, a.owner, "PUT", `/orders/${order}`, { status: "CANCELLED" });
      const afterCancel = await status();
      const remove = await call(gw, a.owner, "DELETE", `/orders/${order}`);
      const afterDelete = await status();
      await sql`drop trigger broken on sync_queue`;
      expect([cancel.status, afterCancel, remove.status, afterDelete]).toEqual([500, "PLACED", 500, "PLACED"]);

      expect((await call(gw, a.owner, "PUT", `/orders/${order}`, { status: "CANCELLED" })).status).toBe(200);
      expect((await call(gw, a.owner, "DELETE", `/orders/${order}`)).status).toBe(200);
      const commands = (await call(gw, null, "GET", "/sync/commands", undefined, till(b2))).data.map((c: any) => [c.payload.action, c.payload.orderId]);
      expect(commands).toEqual([["UPDATE", order], ["DELETE", order]]);
    });
  });

  describe("update checks", () => {
    const ask = () => call(gw, null, "GET", "/pos/update?current=1.0.0", undefined, till());

    it("a hanging GitHub is asked once, and holds up nobody twice", async () => {
      const all = await Promise.all(Array.from({ length: 30 }, ask));
      expect([new Set(all.map((r) => r.status)), lookups]).toEqual([new Set([503]), 1]);
      expect((await ask()).ms).toBeLessThan(500);
    });

    it("thirty tills at opening time share one look-up", async () => {
      const hash = createHash("sha256").update("x").digest("hex");
      let base = "";
      const calls: string[] = [];
      const good = http.createServer((req, res) => {
        calls.push(req.url!);
        const name = "gusto-pos-update-1.2.0.tar.gz";
        if (req.url!.endsWith("sha")) return void res.end(`${hash}  ${name}`);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify([{ tag_name: "pos-v1.2.0", draft: false, prerelease: false, body: "", published_at: "", assets: [{ name, size: 1, browser_download_url: `${base}/file` }, { name: `${name}.sha256`, size: 1, browser_download_url: `${base}/sha` }] }]));
      }).listen(0, "127.0.0.1");
      await new Promise((r) => good.once("listening", r));
      base = `http://127.0.0.1:${(good.address() as AddressInfo).port}`;
      const other = await startGateway({ POS_UPDATE_GITHUB_API: base });
      const all = await Promise.all(Array.from({ length: 30 }, () => call(other, null, "GET", "/pos/update?current=1.0.0", undefined, till())));
      await other.stop();
      good.close();
      expect(new Set(all.map((r) => `${r.data?.install} ${r.data?.release?.version} ${r.data?.release?.sha256 === hash}`))).toEqual(new Set(["true 1.2.0 true"]));
      expect(calls).toHaveLength(2);
    });
  });

  describe("live connections", () => {
    it("passes on only what a till may say, and saves the last status of a burst", async () => {
      const [pos, boss] = [await connect({ posApiKey: POS_KEY, outletId: b.id }), await connect({ token: a.owner.token })];
      const heard: any[] = [];
      boss.on("cloud:sync_update", (e) => heard.push(e));
      for (const odd of [null, 1, "x", [], { eventType: {}, payload: "x".repeat(300_000) }, { eventType: "DELETION_DECISION", payload: {} },
        { eventType: "TABLE_STATUS_CHANGED", payload: { tableId: {}, status: "OCCUPIED" } }, { eventType: "TABLE_STATUS_CHANGED", payload: { tableName: "a\u0000", status: "OCCUPIED" } },
        { eventType: "TABLE_STATUS_CHANGED", payload: { tableId: b2.table, status: "OCCUPIED" } }]) pos.emit("sync:push_realtime", odd);
      pos.emit("sync:push_realtime", { count: 3, organizationId: uuid() });
      await until("the upload notice", () => heard.some((e) => e.count === 3));
      expect(heard.filter((e) => e.count === 3)[0].organizationId).toBe(a.org);
      expect(heard.filter((e) => e.eventType)).toEqual([]);
      expect((await sql`select status from dining_tables where id = ${b2.table}`)[0]!.status).toBe("AVAILABLE");

      for (let i = 0; i < 3000; i++) pos.emit("sync:push_realtime", { eventType: "TABLE_STATUS_CHANGED", payload: { tableId: b.table, status: i % 2 ? "OCCUPIED" : "AVAILABLE" } });
      pos.emit("sync:push_realtime", { eventType: "TABLE_STATUS_CHANGED", payload: { tableId: b.table, status: "CLEANING" } });
      const page = await call(gw, a.owner, "GET", "/orders?limit=5");
      expect(page.ms).toBeLessThan(1000);
      await until("the last status", () => heard.at(-1)?.payload?.status === "CLEANING");
      await sleep(200);
      expect((await sql`select status from dining_tables where id = ${b.table}`)[0]!.status).toBe("CLEANING");
    });

    it("drops a till at once when its key is replaced or withdrawn", async () => {
      const issue = async () => (await call(gw, a.owner, "POST", `/outlets/${b2.id}/pos-key`)).data.posApiKey as string;
      const shared = await connect({ posApiKey: POS_KEY, outletId: b2.id });
      const first = await issue();
      await until("the shared key is refused", () => !shared.connected);
      await expect(connect({ posApiKey: POS_KEY, outletId: b2.id })).rejects.toThrow(/own POS key/);
      const pos = await connect({ posApiKey: first, outletId: b2.id });
      const bystander = await connect({ posApiKey: POS_KEY, outletId: b.id });
      await issue();
      await until("the old key is refused", () => !pos.connected);
      await expect(connect({ posApiKey: first, outletId: b2.id })).rejects.toThrow(/Unauthorized/);
      expect(bystander.connected).toBe(true);
      await call(gw, a.owner, "DELETE", `/outlets/${b2.id}/pos-key`);
    });

    it("tills come back by themselves after the gateway was restarted", async () => {
      const mine = await startGateway();
      const pos = await connect({ posApiKey: POS_KEY, outletId: b.id }, mine, { reconnection: true, reconnectionDelay: 100 });
      const left = new Promise((r) => pos.once("disconnect", r));
      await mine.stop("SIGTERM");
      expect(await left).not.toBe("io server disconnect"); // after that one a client never returns
      expect(pos.active).toBe(true);
      pos.close();
    });

    it("sends the online orders a till missed while it was away, but not old or answered ones", async () => {
      const queue = new Queue("webhook-processing", { connection: { host: "127.0.0.1", port: Number(new URL(REDIS_URL).port), db: Number(new URL(REDIS_URL).pathname.slice(1)) } });
      const raw = (id: string) => JSON.stringify({ order_id: id, restaurant_id: "R", status: "placed", items: [{ name: "P", quantity: 1, price: 100 }], subtotal: 100, total: 105 });
      const add = (id: string, more = {}) => put("online_orders", { organizationId: a.org, outletId: b.id, provider: "ZOMATO", externalOrderId: id, itemsPayload: "[]", rawWebhookPayload: raw(id), receivedAt: new Date(), ...more });
      const missed = await add("MISSED");
      const others = [await add("OLD", { receivedAt: new Date(Date.now() - 6e5) }), await add("DONE", { status: "ACCEPTED" }), await add("BAD", { rawWebhookPayload: "{}" })];
      await connect({ posApiKey: POS_KEY, outletId: b.id });
      const jobs = async () => (await queue.getJobs(["waiting"])).filter((j) => [missed, ...others].includes(j.data.onlineOrderId));
      await until("the missed order is sent", async () => (await jobs()).length > 0);
      await sleep(200);
      expect((await jobs()).map((j) => [j.data.onlineOrderId, j.data.payload.order_id])).toEqual([[missed, "MISSED"]]);
      await queue.close();
    });
  });

  describe("aggregator orders", () => {
    const send = (more: Record<string, unknown>) =>
      call(gw, null, "POST", "/integrations/webhooks/zomato", { order_id: uuid(), restaurant_id: `R-${b.mark}`, status: "placed", items: [{ name: "P", quantity: 1, price: 100 }], subtotal: 100, total: 105, ...more });
    const saved = async (id: string) => (await sql`select * from online_orders where external_order_id = ${id}`)[0];

    it("refuses orders that cannot be cooked or billed, and keeps ones with long texts", async () => {
      for (const bad of [{ order_id: "" }, { order_id: "  " }, { items: [] }, { total: -5 }, { subtotal: -1 }, { items: [{ name: "P", quantity: 1, price: -1 }] }]) expect([bad, (await send(bad)).status]).toEqual([bad, 400]);
      expect((await send({ order_id: 7781, customer: { name: "x".repeat(400), phone: "+91 98000 00000 / 98000 11111 ext 22" } })).status).toBe(200);
      expect((await saved("7781"))!.customer_phone).toBe("+91 98000 00000 / 98");
    });

    it("closes an order the aggregator cancels, and tells the till", async () => {
      const pos = await connect({ posApiKey: POS_KEY, outletId: b.id });
      const heard: any[] = [];
      pos.on("cloud:sync_update", (e) => heard.push(e));
      const id = uuid();
      await send({ order_id: id });
      expect((await send({ order_id: id, status: "CANCELLED", items: [] })).status).toBe(200);
      const row = (await saved(id))!;
      expect(row.status).toBe("CANCELLED");
      await until("the till hears of it", () => heard.some((e) => e.eventType === "ONLINE_ORDER_AUTO_REJECTED" && e.payload.onlineOrderId === row.id));
      // delivered late, once more: it stays cancelled
      await send({ order_id: id });
      expect((await saved(id))!.status).toBe("CANCELLED");
    });

    it("moves an online order forward only", async () => {
      const id = uuid();
      await send({ order_id: id });
      const row = (await saved(id))!.id;
      const set = async (status: string) => (await call(gw, b.cashier, "PATCH", `/integrations/online-orders/${row}/status`, { status })).status;
      expect([await set("ACCEPTED"), await set("ACCEPTED"), await set("DELIVERED")]).toEqual([200, 200, 200]);
      expect([await set("RECEIVED"), await set("PREPARING"), await set("CANCELLED")]).toEqual([409, 409, 409]);
      expect((await call(gw, b.cashier, "PATCH", `/integrations/online-orders/${uuid()}/status`, { status: "ACCEPTED" })).status).toBe(404);
    });
  });
});
