/** Who may do what, on a shop Wi-Fi that strangers may be on too. */
import { io, type Socket } from "socket.io-client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Pos, STAFF, TABLES, line, sleep, until } from "./harness.js";

const pos = new Pos();
beforeAll(() => pos.start(), 60_000);
afterAll(() => pos.dispose());
const connect = (auth?: object) => new Promise<Socket>((resolve) => { const s = io(pos.url, { transports: ["websocket"], auth, forceNew: true }); s.on("connect", () => resolve(s)); });

it("lets nobody in without a PIN, except the kitchen screens", async () => {
  const o = await pos.order({ table: TABLES[0]!.id });
  for (const [m, r] of [["GET", "/orders"], ["GET", `/orders/${o.id}`], ["POST", "/orders"], ["GET", "/tables"], ["POST", `/orders/${o.id}/checkout`], ["GET", "/shifts/active"], ["GET", "/sync/queue"], ["POST", "/print/open-drawer"],
    ["GET", "/ORDERS"], ["GET", "/orders/"], ["GET", "/kots/../orders"], ["POST", "/system/install-update"], ["GET", "/deletion-requests"]] as const) {
    expect((await pos.request(m, r, m === "POST" ? {} : undefined, null)).status, `${m} ${r}`).toBe(401);
  }
  expect((await pos.request("GET", "/kots", undefined, null)).status).toBe(200);
  expect((await pos.request("GET", "/kots/cancelled", undefined, null)).status).toBe(200);
  expect((await pos.request("GET", "/expo/orders", undefined, null)).status).toBe(200);
  const forged = await fetch(`${pos.url}/api/orders`, { headers: { "x-user-id": STAFF.owner.id, authorization: "Bearer a.b" } });
  expect(forged.status).toBe(401);
  expect(JSON.stringify((await pos.request("GET", "/auth/users", undefined, null)).body)).not.toMatch(/9001|pin/i);
});

it("keeps manager jobs for managers", async () => {
  const o = await pos.order({});
  const I = `/orders/${o.id}/items/${o.items[0].id}`;
  for (const [m, r, b] of [["PATCH", `/orders/${o.id}/discount`, { discount: { type: "FLAT", value: 1 } }], ["PATCH", `${I}/discount`, { discount: { type: "FLAT", value: 1 } }], ["POST", `/orders/${o.id}/complimentary`, { reason: "a", approvedBy: "b" }],
    ["POST", "/shifts/open", {}], ["GET", "/shifts/history"], ["POST", "/system/install-update", {}], ["POST", "/sync/requeue-dead", {}]] as const) {
    expect((await pos.request(m, r, b, "waiter")).status, `${m} ${r}`).toBe(403);
  }
});

it("does not let a kitchen login take payments, cancel bills or open the drawer", async () => {
  const o = await pos.order({ table: TABLES[1]!.id });
  for (const [m, r, b] of [["POST", `/orders/${o.id}/checkout`, { paymentMode: "CASH" }], ["POST", `/orders/${o.id}/cancel`, {}], ["POST", `/orders/${o.id}/items/${o.items[0].id}/void`, { reason: "a", approvedBy: "b" }], ["POST", "/print/open-drawer", {}]] as const) {
    expect((await pos.request(m, r, b, "kitchen")).status, `${m} ${r}`).toBe(403);
  }
});

it("locks someone out the moment they are removed", async () => {
  await pos.ok("GET", "/orders", undefined, "cashier");
  pos.write((db) => db.prepare("update local_users set is_active=0 where id=?").run(STAFF.cashier.id));
  expect((await pos.request("GET", "/orders", undefined, "cashier")).status).toBe(401);
  pos.write((db) => db.prepare("update local_users set is_active=1 where id=?").run(STAFF.cashier.id));
});

it("does not broadcast guests' names and phone numbers to every device on the Wi-Fi", async () => {
  const stranger = await connect();
  const heard: string[] = [];
  stranger.onAny((...a) => heard.push(JSON.stringify(a)));
  const o = await pos.order({ table: TABLES[2]!.id });
  await pos.ok("PATCH", `/orders/${o.id}/customer`, { name: "Asha Private", phone: "9876512345" });
  await pos.ok("PATCH", `/orders/${o.id}/discount`, { discount: { type: "FLAT", value: 5 } });
  await until(() => heard.some((h) => h.includes("DISCOUNT_APPLIED")), 5000, "the update");
  expect(heard.join()).not.toMatch(/Asha Private|9876512345/);
  stranger.close();
});

it("survives a device that talks nonsense on the live connection", async () => {
  const s = await connect();
  for (const event of ["join:kitchen", "join:captain", "join:pos", "table:lock", "table:unlock", "xyz"]) for (const junk of [null, undefined, 5, "", "x".repeat(50_000), {}, [], { tableId: {} }, { tableId: 5, lockedBy: {} }]) s.emit(event, junk);
  for (let i = 0; i < 5000; i++) s.emit("table:lock", { tableId: `fake-${i}`, lockedBy: "x".repeat(200) });
  await sleep(300);
  expect((await pos.request("GET", "/tables")).status).toBe(200);
  const other = await connect();
  const locks = await new Promise<unknown[]>((resolve) => { other.on("table:locks-sync", resolve); other.emit("join:pos"); });
  expect(locks.length).toBeLessThanOrEqual(TABLES.length);
  s.close(); other.close();
});

it("frees a table lock when the tablet dies", async () => {
  const a = await connect(), b = await connect();
  const t = TABLES[3]!.id;
  a.emit("table:lock", { tableId: t, lockedBy: "A" });
  const unlocked = new Promise((r) => b.on("table:unlocked", r));
  await sleep(100);
  a.close();
  expect(await unlocked).toEqual({ tableId: t });
  b.close();
});

it("slows down PIN guessing without stopping the counter for long", async () => {
  const guess = (pin: string, userId?: string) => fetch(`${pos.url}/api/auth/pin-login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pin, userId }) }).then((r) => r.status);
  const seen: number[] = [];
  for (let i = 0; i < 12; i++) seen.push(await guess(`1${String(i).padStart(3, "0")}`));
  expect(seen).toContain(429);
  // Those already signed in keep working
  expect((await pos.request("POST", "/orders", { orderMode: "TAKEAWAY", items: [line()] })).status).toBe(201);
});
