/** Rubbish in: the till must say no clearly, and keep working. */
import { afterAll, beforeAll, expect, it } from "vitest";
import { ITEMS, Pos, TABLES, line, uuid } from "./harness.js";

const pos = new Pos();
beforeAll(() => pos.start(), 60_000);
afterAll(() => pos.dispose());

const JUNK: unknown[] = [undefined, null, "", " ", 0, -1, 1.5, 1e308, true, [], {}, [null], { a: 1 }, "x".repeat(20_000), "'; DROP TABLE orders;--", "\u0000", "🍕", "NaN", ["a", 1]];
const DB_TALK = /Failed query|SQLite|constraint failed|bind|datatype mismatch|Cannot read|is not a function|undefined \(|not iterable|toLowerCase|trim/i;

/** macOS only lets 128 new connections wait at a time; more are cut off before the till sees them. */
async function inBatches(jobs: (() => Promise<void>)[]) {
  for (let i = 0; i < jobs.length; i += 60) await Promise.all(jobs.slice(i, i + 60).map((job) => job()));
}

it("never breaks, whatever is typed into any field of any screen", async () => {
  const problems: string[] = [];
  const o = await pos.order({ table: TABLES[0]!.id, items: [line(0, 5), line(1, 5)] });
  const paid = await pos.order({});
  await pos.ok("POST", `/orders/${paid.id}/checkout`, { paymentMode: "UPI" });
  const shift = await pos.ok("POST", "/shifts/open", { openingFloat: 0 });
  const res = await pos.ok("POST", `/tables/${TABLES[1]!.id}/reservations`, { reservationTime: new Date(Date.now() + 864e5).toISOString() });
  const [i0] = o.items, kot = o.kots[0].id;
  const O = `/orders/${o.id}`, I = `${O}/items/${i0.id}`;
  const screens: Array<[string, string, string[], Record<string, unknown>?]> = [
    ["POST", "/orders", ["clientOrderId", "orderMode", "tableId", "waiterId", "waiterName", "cashierId", "cashierName", "tokenNumbers", "paxCount", "customerId", "customerName", "customerPhone", "notes"], { orderMode: "TAKEAWAY" }],
    ["POST", `${O}/items`, ["items"]],
    ["PATCH", I, ["quantity", "modifiers", "notes"]],
    ["POST", `${I}/split`, ["splitQuantity"]],
    ["POST", `${I}/void`, ["reason", "approvedBy", "voidQuantity"], { reason: "r", approvedBy: "m", voidQuantity: 1 }],
    ["PATCH", `${I}/discount`, ["discount"]],
    ["PATCH", `${O}/discount`, ["discount"]],
    ["PATCH", `${O}/customer`, ["id", "name", "phone"], { name: "A", phone: "9" }],
    ["PATCH", `${O}/waiter`, ["waiterId", "waiterName"], { waiterId: "w", waiterName: "W" }],
    ["PATCH", `${O}/mode`, ["mode", "tableId"], { mode: "DINE_IN" }],
    ["POST", `${O}/move-items`, ["itemIds", "targetOrderId", "targetTableId"], { itemIds: [uuid()] }],
    ["POST", `${O}/kot`, ["itemIds", "station"]],
    ["POST", `${O}/kot/modify`, ["modifications", "station"], { modifications: [{ orderItemId: i0.id, changeType: "NOTE_CHANGE", newValue: "a" }] }],
    ["POST", `${O}/kot/${kot}/cancel`, ["reason", "approvedBy"]],
    ["PATCH", `/kots/${kot}/status`, ["status"]],
    ["PUT", `/kots/${kot}/progress`, ["items"]],
    ["POST", `/menu/items/${ITEMS[3]!.id}/back-on-sale`, ["pin"]],
    ["POST", `/orders/${paid.id}/correct-payment`, ["paymentMode", "paymentSubMethod", "paymentSplits", "reason", "approvedBy"], { reason: "r", approvedBy: "m" }],
    ["POST", `/orders/${paid.id}/reorder`, ["tableId", "orderMode"]],
    ["PATCH", `/tables/${TABLES[2]!.id}/status`, ["status"]],
    ["POST", "/tables/transfer", ["fromTableId", "toTableId"], { fromTableId: TABLES[0]!.id }],
    ["POST", "/tables/swap", ["tableAId", "tableBId"], { tableAId: TABLES[0]!.id }],
    ["POST", "/tables/merge", ["sourceTableId", "targetTableId"], { sourceTableId: TABLES[0]!.id }],
    ["POST", `/tables/${TABLES[1]!.id}/reservations`, ["customerName", "reservationTime", "durationMins"], { reservationTime: new Date(Date.now() + 9e8).toISOString() }],
    ["PUT", `/tables/reservations/${res.id}`, ["customerName", "reservationTime", "durationMins", "status"]],
    ["POST", `/shifts/${uuid()}/close`, ["actualCashInDrawer", "notes"]],
    ["POST", "/shifts/open", ["openingFloat"]],
    ["POST", `/print/bill/${o.id}`, ["source"]],
    ["POST", "/print/open-drawer", ["source"]],
    ["POST", `/expo/orders/${o.id}/bump`, ["force"]],
  ];
  const check = (what: string, r: { status: number; body: any }) => {
    const message = String(r.body?.message ?? "");
    if (r.status >= 500 || (r.status >= 400 && DB_TALK.test(message))) problems.push(`${what} -> ${r.status} ${message.slice(0, 90)}`);
  };
  for (const [method, route, fields, base] of screens) {
    await inBatches(fields.flatMap((f) => JUNK.map((junk, j) => async () =>
      check(`${method} ${route.replace(/[0-9a-f-]{36}/g, ":id")} ${f}=#${j} ${JSON.stringify(junk)?.slice(0, 24)}`, await pos.request(method, route, { ...base, [f]: junk })))));
  }
  // Items inside an order
  await inBatches(["menuItemId", "menuItemName", "variantName", "quantity", "unitPrice", "gstRate", "modifiers", "addOns", "notes", "clientItemId"].flatMap((f) =>
    JUNK.map((junk, j) => async () => check(`item.${f}=#${j} ${JSON.stringify(junk)?.slice(0, 24)}`, await pos.request("POST", `${O}/items`, { items: [{ ...line(), [f]: junk }] })))));
  // Addresses and whole bodies
  for (const route of ["/orders/history?date=2026-13-45", "/orders/history?date[]=1", "/orders/history?date=9999-99-99", "/orders?limit=-5", "/orders?status[]=a&status[]=b", "/orders?tableId[a]=1",
    "/kots?status[]=a", "/kots?status[x]=1", "/menu/items?categoryId[]=1", "/deletion-requests?limit=-9", "/expo/recent?limit=-3", "/shifts/history?limit=NaN", "/sync/queue?limit=x", `/orders/${"x".repeat(3000)}`, "/orders/%00", "/orders/%E0%A4%A"]) {
    check(`GET ${route.slice(0, 50)}`, await pos.request("GET", route));
  }
  for (const raw of ["", "{", "null", "[]", "5", '"x"', "{\"a\":"]) check(`raw ${raw}`, await pos.request("POST", "/orders", undefined, "manager", raw));
  check("4 MB body", await pos.request("POST", "/orders", undefined, "manager", JSON.stringify({ notes: "x".repeat(4e6) })));

  expect([...new Set(problems)].sort()).toEqual([]);
  // And the screens still open
  for (const route of ["/orders", "/orders?active=true", "/tables", "/kots", "/kots/cancelled", "/expo/orders", "/menu/kitchen", "/orders/history", "/tables/reservations", `/shifts/${shift.id}/x-report`]) {
    expect((await pos.request("GET", route)).status, route).toBe(200);
  }
}, 90_000);

it("still opens every screen when one saved row is damaged", async () => {
  const o = await pos.order({ table: TABLES[5]!.id, items: [line(0, 1, { modifiers: ["Spicy"] })] });
  pos.write((db) => {
    db.prepare("update order_items set modifiers='{bad', add_ons='[bad' where order_id=?").run(o.id);
    db.prepare("update kot_items set modifiers='{bad' where kot_id=?").run(o.kots[0].id);
  });
  for (const route of [`/orders/${o.id}`, "/orders", "/kots", "/kots/cancelled", "/expo/orders", `/orders/${o.id}/kots`, `/tables/${TABLES[5]!.id}/order`, "/orders/history"]) {
    expect((await pos.request("GET", route)).status, route).toBe(200);
  }
  for (const route of [`/orders/${o.id}/kot/${o.kots[0].id}/reprint`, `/orders/${o.id}/kot/${o.kots[0].id}/rush`, `/print/bill/${o.id}`, `/print/pre-check/${o.id}`]) {
    expect((await pos.request("POST", route, {})).status, route).toBe(200);
  }
  expect((await pos.request("POST", `/orders/${o.id}/checkout`, { paymentMode: "CASH" })).status).toBe(200);
});

it("does not change a bill that is already paid", async () => {
  const o = await pos.order({});
  await pos.ok("POST", `/orders/${o.id}/checkout`, { paymentMode: "CASH" });
  const before = pos.read("select * from orders where id=?", o.id)[0];
  const I = `/orders/${o.id}/items/${o.items[0].id}`;
  for (const [m, r, b] of [["POST", `/orders/${o.id}/items`, { items: [line()] }], ["PATCH", I, { quantity: 9 }], ["PATCH", I, { notes: "x" }], ["POST", `${I}/void`, { reason: "a", approvedBy: "b" }],
    ["PATCH", `/orders/${o.id}/discount`, { discount: { type: "FLAT", value: 10 } }], ["POST", `/orders/${o.id}/complimentary`, { reason: "a", approvedBy: "b" }], ["POST", `/orders/${o.id}/cancel`, {}],
    ["PATCH", `/orders/${o.id}/mode`, { mode: "DELIVERY" }], ["POST", `/orders/${o.id}/move-items`, { itemIds: [o.items[0].id] }], ["POST", `/orders/${o.id}/undo`, {}]] as const) {
    expect((await pos.request(m, r, b)).status, `${m} ${r}`).toBe(400);
  }
  expect(pos.read("select * from orders where id=?", o.id)[0]).toEqual(before);
});
