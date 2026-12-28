/** The internet: gone, slow, half-working, or sending rubbish. */
import http from "node:http";
import { Server } from "socket.io";
import { afterEach, expect, it } from "vitest";
import { FakeCloud, ITEMS, Pos, STAFF, TABLES, fakeCloud, freePort, line, sleep, until, uuid } from "./harness.js";

let pos: Pos, cloud: FakeCloud;
async function open(options: { cloud?: boolean; seed?: boolean } = {}) {
  const port = await freePort();
  if (options.cloud !== false) cloud = await fakeCloud(port);
  const url = `http://127.0.0.1:${port}`;
  pos = await new Pos({ API_GATEWAY_URL: url, CLOUD_API_URL: url, CLOUD_SYNC_ENABLED: "true", CLOUD_SYNC_INTERVAL_MS: "600000" }).start({ seed: options.seed });
  return port;
}
afterEach(async () => { await pos?.dispose(); await cloud?.close().catch(() => {}); });
const push = () => pos.ok("POST", "/sync/push", {});
const pull = () => pos.request("POST", "/sync/pull", {});
const waiting = () => pos.read("select count(*) n from sync_outbox where status in ('PENDING','FAILED')")[0].n;

it("works a full evening offline and uploads every bill once when the line is back", async () => {
  const port = await open({ cloud: false });
  const t = Date.now();
  await Promise.all(Array.from({ length: 10 }, async (_, w) => {
    for (let i = 0; i < 12; i++) {
      const o = await pos.order({ table: w < 6 ? TABLES[w]!.id : undefined, items: [line(i % 4, 2)] });
      await pos.ok("POST", `/orders/${o.id}/checkout`, { paymentMode: "CASH" });
    }
  }));
  expect(Date.now() - t).toBeLessThan(20_000);
  cloud = await fakeCloud(port);
  // The line drops a few times while catching up
  let n = 0;
  cloud.onPush = () => (++n % 37 === 0 ? 503 : 200);
  await until(async () => { await push(); return waiting() === 0; }, 40_000, "the upload");
  const done = cloud.received.filter((e) => e.eventType === "ORDER_COMPLETED").map((e) => e.payload.orderId);
  expect(new Set(done).size).toBe(120);
  expect(done).toHaveLength(120);
}, 90_000);

it("keeps uploading new sales when the cloud refuses a whole page of old ones", async () => {
  await open();
  pos.write((db) => {
    const put = db.prepare("insert into sync_outbox (id,event_type,payload,status,retry_count,created_at) values (?,?,?,'PENDING',0,?)");
    for (let i = 0; i < 60; i++) put.run(uuid(), "BROKEN", "{}", `2020-01-01T00:00:${String(i % 60).padStart(2, "0")}.000Z`);
  });
  cloud.onPush = (e) => (e.eventType === "BROKEN" ? 400 : 200);
  await push(); await push();
  const o = await pos.order({});
  await pos.ok("POST", `/orders/${o.id}/checkout`, { paymentMode: "CASH" });
  await push(); await push();
  expect(cloud.received.some((e) => e.eventType === "ORDER_COMPLETED" && e.payload.orderId === o.id)).toBe(true);
});

it("sends events in the order they happened, even within the same millisecond", async () => {
  await open();
  const ids = Array.from({ length: 120 }, () => uuid());
  pos.write((db) => { const put = db.prepare("insert into sync_outbox (id,event_type,payload,status,retry_count,created_at) values (?,'E','{}','PENDING',0,'2020-01-01T00:00:00.000Z')"); for (const id of ids) put.run(id); });
  await push();
  expect(cloud.received.filter((e) => e.eventType === "E").map((e) => e.id)).toEqual(ids);
});

it("sets up a brand new till from the cloud", async () => {
  await open({ seed: false });
  expect((await pos.request("GET", "/auth/users", undefined, null)).body.data).toEqual([]);
  await until(() => pos.read("select count(*) n from local_users")[0].n > 0, 15_000, "the first download");
  expect((await pos.ok("GET", "/menu/items")).length).toBe(4);
  const o = await pos.order({ table: TABLES[0]!.id });
  await pos.ok("POST", `/orders/${o.id}/checkout`, { paymentMode: "CASH" });
}, 40_000);

it("takes the good part of a download when one row in it is bad", async () => {
  await open();
  cloud.data.menuItems[0]!.price = null;
  cloud.data.menuItems[1]!.categoryId = uuid();
  cloud.data.menuItems[2]!.price = 75;
  cloud.data.menuItems.push({ id: null, name: {} }, null as never);
  cloud.data.diningTables.push({ id: uuid(), name: null, capacity: null } as never, null as never);
  cloud.data.users.push({ id: uuid(), name: null, role: null, pin: "1234", isActive: true }, null as never);
  cloud.data.users[3]!.name = "Renamed Waiter";
  expect((await pull()).body.data).not.toBeNull();
  const price = (id: string) => pos.read("select price p from menu_items where id=?", id)[0]?.p;
  expect(price(ITEMS[2]!.id)).toBe(75);
  expect(price(ITEMS[0]!.id)).toBe(200); // the last good price stays
  expect(price(ITEMS[1]!.id)).toBe(349.5);
  expect(pos.read("select name n from local_users where id=?", STAFF.waiter.id)[0].n).toBe("Renamed Waiter");
});

it("keeps its menu, tables and staff when the cloud answers with nothing", async () => {
  await open();
  const o = await pos.order({ table: TABLES[0]!.id });
  cloud.data = { ...cloud.data, menuCategories: [], menuItems: [], diningTables: [], users: [] };
  await pull();
  expect((await pos.ok("GET", "/menu/items")).length).toBe(4);
  expect((await pos.ok("GET", "/tables")).length).toBe(TABLES.length);
  expect((await pos.request("GET", "/auth/users")).body.data).toHaveLength(5);
  expect(pos.read("select table_id t from orders where id=?", o.id)[0].t).toBe(TABLES[0]!.id);
});

it("does not put a sold-out item back on sale before the cloud has heard of it", async () => {
  await open();
  cloud.onPush = () => 503;
  await pos.ok("PATCH", `/menu/items/${ITEMS[0]!.id}/availability`, { isAvailable: false });
  await pull();
  expect((await pos.ok("GET", "/menu/items")).find((i: any) => i.id === ITEMS[0]!.id).isAvailable).toBe(false);
  cloud.onPush = () => 200;
  await push(); await pull(); // now the owner's word counts again
  expect((await pos.ok("GET", "/menu/items")).find((i: any) => i.id === ITEMS[0]!.id).isAvailable).toBe(true);
});

it("stays quick while the cloud hangs", async () => {
  const port = await freePort();
  const net = await import("node:net");
  const hole = net.createServer((s) => s.on("error", () => {})).listen(port, "127.0.0.1"); // accepts, never answers
  const url = `http://127.0.0.1:${port}`;
  pos = await new Pos({ API_GATEWAY_URL: url, CLOUD_API_URL: url, CLOUD_SYNC_ENABLED: "true" }).start();
  const slow: number[] = [];
  for (let i = 0; i < 40; i++) {
    const o = await pos.order({});
    slow.push((await pos.request("POST", `/orders/${o.id}/checkout`, { paymentMode: "CASH" })).ms);
  }
  expect(Math.max(...slow)).toBeLessThan(500);
  hole.close();
});

it("tells the cloud honestly when an order from the head office cannot be changed, and does good ones once", async () => {
  await open();
  const o = await pos.order({ table: TABLES[0]!.id });
  const paid = await pos.order({});
  await pos.ok("POST", `/orders/${paid.id}/checkout`, { paymentMode: "CASH" });
  cloud.commands = [
    { id: "1", eventType: "ORDER_COMMAND", payload: { action: "UPDATE", orderId: o.id, status: "CANCELLED" } },
    { id: "2", eventType: "ORDER_COMMAND", payload: { action: "UPDATE", orderId: paid.id, status: "CANCELLED" } },
    { id: "3", eventType: "WHAT", payload: null }, { id: "4", eventType: "ORDER_COMMAND", payload: { action: "UPDATE", orderId: {}, notes: 5 } }, null,
  ];
  pos.write(() => {});
  await pos.stop();
  await pos.start({ seed: false, env: { CLOUD_SYNC_INTERVAL_MS: "700" } });
  await until(() => cloud.acks.length >= 4, 15_000, "answers to the head office");
  expect((await pos.ok("GET", `/orders/${o.id}`)).status).toBe("CANCELLED");
  expect((await pos.ok("GET", `/orders/${paid.id}`)).status).toBe("COMPLETED");
  await sleep(100);
  expect((await pos.request("GET", "/tables")).status).toBe(200);
}, 40_000);

it("gets its live connection back after the cloud refused or closed it", async () => {
  const port = await freePort();
  const server = http.createServer((_req, res) => { res.statusCode = 503; res.end(); });
  const live = new Server(server);
  let tries = 0, joined = 0;
  live.use((_s, next) => (++tries === 1 ? next(new Error("Unauthorized")) : next()));
  live.on("connection", () => { joined++; });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  const url = `http://127.0.0.1:${port}`;
  pos = await new Pos({ API_GATEWAY_URL: url, CLOUD_API_URL: url, CLOUD_SYNC_ENABLED: "true", CLOUD_SYNC_INTERVAL_MS: "600000" }).start();
  await until(() => joined === 1, 15_000, "connecting after a refusal");
  live.disconnectSockets(true);
  await until(() => joined === 2, 15_000, "connecting after being closed");
  await live.close();
}, 45_000);

it("prints the FSSAI number from the ERP below the GST number", async () => {
  await open();
  Object.assign(cloud.data.outletConfig, { gstNumber: "24ABCDE1234F1Z5", fssaiLicenseNo: "11223344556677" });
  await pull();
  const o = await pos.order({});
  await pos.ok("POST", `/print/bill/${o.id}`, {});
  const printed = pos.read("select template_data t from print_queue where template_type='BILL' order by rowid desc limit 1")[0].t as string;
  expect(printed).toContain("FSSAI Lic No. 11223344556677");
  expect(printed.indexOf("FSSAI")).toBeGreaterThan(printed.indexOf("24ABCDE1234F1Z5"));
});
