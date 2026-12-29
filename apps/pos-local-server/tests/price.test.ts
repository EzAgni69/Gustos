/** Another price for one item on one bill: "for this order the cold drink is 90 instead of 70". */
import { afterAll, beforeAll, expect, it } from "vitest";
import { ITEMS, Pos, fakeCloud, line, until, uuid, type FakeCloud } from "./harness.js";

let cloud: FakeCloud;
let pos: Pos;
beforeAll(async () => {
  cloud = await fakeCloud();
  pos = await new Pos({ API_GATEWAY_URL: cloud.url, CLOUD_API_URL: cloud.url, CLOUD_SYNC_ENABLED: "true", CLOUD_SYNC_INTERVAL_MS: "700" }).start();
});
afterAll(async () => {
  await pos.dispose();
  await cloud.close();
});

const url = (o: any, i = 0) => `/orders/${o.id}/items/${o.items[i].id}/price`;
const setPrice = (o: any, unitPrice: unknown, i = 0) => pos.ok("PATCH", url(o, i), { unitPrice });
const lastPrint = () => JSON.stringify(JSON.parse(pos.read("select template_data t from print_queue where template_type='BILL' order by rowid desc limit 1")[0].t));
const changes = (id: string) => pos.read(`select payload p, user_id u from event_log where order_id='${id}' and event_type='ITEM_PRICE_CHANGED' order by rowid`).map((r: any) => ({ ...JSON.parse(r.p), user: r.u }));

it("changes this bill only: total, payment, print, history and cloud follow; menu and other orders do not", async () => {
  const other = await pos.order({ items: [line(2, 1)] });
  const o = await pos.order({ items: [line(0, 1), line(2, 2)] }); // already sent to the kitchen
  const cola = o.items.findIndex((i: any) => i.menuItemName === "Cola");
  const kots = pos.read("select count(*) n from kitchen_order_tickets")[0].n;
  const after = await setPrice(o, 90, cola);
  expect(after.subtotal).toBe(380);
  expect(after.totalAmount).toBe(422.4); // 200 + 5% and 180 + 18%
  expect(pos.read("select count(*) n from kitchen_order_tickets")[0].n).toBe(kots); // nothing for the kitchen to do

  const bill = await pos.ok("POST", `/orders/${o.id}/checkout`, { paymentMode: "CASH" });
  expect(bill.totalAmount).toBe(422.4);
  await pos.ok("POST", `/print/bill/${o.id}`, {});
  expect(lastPrint()).toMatch(/180\.00/);

  expect(changes(o.id)).toEqual([expect.objectContaining({ menuItemName: "Cola", quantity: 2, from: 60, to: 90, user: expect.any(String) })]);
  expect((await pos.ok("GET", `/orders/${other.id}`)).items[0].unitPrice).toBe(60);
  expect(pos.read(`select price from menu_items where id='${ITEMS[2]!.id}'`)[0].price).toBe(60);
  await until(async () => (await pos.request("POST", "/sync/push", {})) && cloud.received.some((e) => e.payload?.orderId === o.id && e.payload.items?.some((i: any) => i.menuItemName === "Cola" && i.unitPrice === 90)), 20_000, "the cloud to get the new price");
}, 40_000);

it("charges the new price when the bill was already printed for the guest", async () => {
  const o = await pos.order({ items: [line(0, 1)] });
  await pos.ok("POST", `/print/pre-check/${o.id}`, {});
  await setPrice(o, 250);
  expect((await pos.ok("POST", `/orders/${o.id}/checkout`, { paymentMode: "CASH" })).totalAmount).toBe(262.5);
});

it("works together with add-ons, splitting, discounts and quantity", async () => {
  const o = await pos.order({ items: [line(0, 3, { addOns: [{ name: "Cheese", quantity: 1, unitPrice: 50, amount: 50 }] })], fire: false });
  expect((await setPrice(o, 100)).subtotal).toBe(450);
  expect((await pos.ok("PATCH", `/orders/${o.id}/items/${o.items[0].id}`, { quantity: 4 })).subtotal).toBe(600);
  const split = await pos.ok("POST", `/orders/${o.id}/items/${o.items[0].id}/split`, { splitQuantity: 1 });
  expect(split.items.map((i: any) => i.unitPrice)).toEqual([100, 100]);
  // A ₹400 discount on a line that then costs less than that: free, never negative
  await pos.ok("PATCH", `/orders/${o.id}/items/${o.items[0].id}/discount`, { discount: { type: "FLAT", value: 400 } });
  expect((await setPrice(o, 1)).totalAmount).toBeGreaterThanOrEqual(0);
});

it("remembers a price that was changed before the bill was saved", async () => {
  const o = await pos.order({ items: [line(2, 1, { unitPrice: 90, priceChangedFrom: 60 }), line(0, 1, { priceChangedFrom: 200 })], fire: false });
  expect(changes(o.id)).toEqual([expect.objectContaining({ menuItemName: "Cola", from: 60, to: 90 })]);
});

it("is for cashiers and managers only", async () => {
  const o = await pos.order({ items: [line(2, 1)] });
  for (const role of ["waiter", "kitchen"] as const) expect((await pos.request("PATCH", url(o), { unitPrice: 1 }, role)).status).toBe(403);
  for (const role of ["cashier", "manager"] as const) expect((await pos.request("PATCH", url(o), { unitPrice: 90 }, role)).status).toBe(200);
  expect(changes(o.id)).toHaveLength(1); // the same price again is no change
});

it("refuses wrong prices, closed bills, removed items and items of another bill", async () => {
  const o = await pos.order({ items: [line(2, 1), line(0, 1)] });
  for (const bad of [-1, "90", null, undefined, 1e9, {}, [90]]) expect((await pos.request("PATCH", url(o), { unitPrice: bad })).status).toBe(400);
  const other = await pos.order({ items: [line(0, 1)] });
  expect((await pos.request("PATCH", `/orders/${o.id}/items/${other.items[0].id}/price`, { unitPrice: 5 })).status).toBe(400);
  expect((await pos.request("PATCH", `/orders/${uuid()}/items/${o.items[0].id}/price`, { unitPrice: 5 })).status).toBe(400);
  expect((await setPrice(o, 90.456)).items.find((i: any) => i.id === o.items[0].id).unitPrice).toBe(90.46);
  await pos.ok("POST", `/orders/${o.id}/checkout`, { paymentMode: "CASH" });
  expect((await pos.request("PATCH", url(o), { unitPrice: 5 })).status).toBe(400);
  // An order from Zomato/Swiggy: the platform has already charged the guest
  pos.write((db) => db.prepare("update orders set notes=? where id=?").run(`onlineOrderId:${uuid()} | Zomato: 1`, other.id));
  expect((await pos.request("PATCH", url(other), { unitPrice: 5 })).status).toBe(400);
});
