/** Every rupee: bills, add-ons, splits, discounts, payments and the cash drawer. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pos, TABLES, line } from "./harness.js";

const pos = new Pos();
beforeAll(() => pos.start(), 60_000);
afterAll(() => pos.dispose());

const cheese = { name: "Extra Cheese", quantity: 1, unitPrice: 50, amount: 50 };
const pay = (id: string, body: object = { paymentMode: "CASH" }) => pos.ok("POST", `/orders/${id}/checkout`, body);
/** Text of the last thing sent to a printer. */
const lastPrint = () => JSON.stringify(JSON.parse(pos.read("select template_data t from print_queue where template_type='BILL' order by rowid desc limit 1")[0].t));

describe("add-ons", () => {
  it("are charged for every unit, as the POS and Captain screens show", async () => {
    const o = await pos.order({ items: [line(0, 2, { addOns: [cheese] })] });
    expect(o.subtotal).toBe(500); // (200 + 50) x 2
    const bill = await pay(o.id);
    expect(bill.totalAmount).toBe(525);
  });

  it("keep the bill the same when a line is split in two", async () => {
    const o = await pos.order({ items: [line(0, 4, { addOns: [cheese] })] });
    const after = await pos.ok("POST", `/orders/${o.id}/items/${o.items[0].id}/split`, { splitQuantity: 1 });
    expect(after.totalAmount).toBe(o.totalAmount);
  });

  it("follow the quantity when it changes", async () => {
    const o = await pos.order({ items: [line(0, 1, { addOns: [cheese] })], fire: false });
    const after = await pos.ok("PATCH", `/orders/${o.id}/items/${o.items[0].id}`, { quantity: 3 });
    expect(after.subtotal).toBe(750);
  });

  it("show on the printed bill so its lines add up to the subtotal", async () => {
    const o = await pos.order({ items: [line(0, 3, { addOns: [{ ...cheese, quantity: 2, amount: 100 }] })] });
    await pay(o.id);
    await pos.ok("POST", `/print/bill/${o.id}`, {});
    expect(lastPrint()).toMatch(/300\.00/); // 3 pizzas x 2 cheese x 50
    expect(lastPrint()).toMatch(/900\.00/);
  });
});

it("reprints a bill from before the add-on fix exactly as it was paid", async () => {
  const o = await pos.order({ items: [line(0, 2, { addOns: [cheese] })] });
  await pay(o.id);
  // The old rule: 2 x 200 + one cheese = 450, not 500
  pos.write((db) => db.prepare("update invoices set subtotal=450, cgst_amount=11.25, sgst_amount=11.25, total_amount=472.5 where order_id=?").run(o.id));
  await pos.ok("POST", `/print/reprint/${o.id}`, {});
  expect(lastPrint()).toMatch(/472\.50/);
  expect(lastPrint()).toMatch(/450\.00/);
  expect(lastPrint()).toMatch(/50\.00/);
  expect(lastPrint()).not.toMatch(/100\.00/);
});

describe("the bill shown to the guest is the bill they pay", () => {
  it("includes discounts on single items", async () => {
    const o = await pos.order({ items: [line(0, 2), line(2, 1)] });
    await pos.ok("PATCH", `/orders/${o.id}/items/${o.items[0].id}/discount`, { discount: { type: "PERCENTAGE", value: 50 } });
    const pre = await pos.ok("POST", `/print/pre-check/${o.id}`, {});
    await pos.ok("POST", `/print/bill/${o.id}`, {});
    const printed = lastPrint();
    const paid = await pay(o.id);
    expect(pre.totals.grandTotal).toBe(paid.totalAmount);
    expect(printed).toContain(paid.totalAmount.toFixed(2));
  });

  it("includes add-ons", async () => {
    const o = await pos.order({ items: [line(0, 1, { addOns: [cheese] })] });
    const pre = await pos.ok("POST", `/print/pre-check/${o.id}`, {});
    expect(pre.totals.grandTotal).toBe((await pay(o.id)).totalAmount);
  });

  it("is zero for a complimentary order", async () => {
    const o = await pos.order({});
    await pos.ok("POST", `/orders/${o.id}/complimentary`, { reason: "birthday", approvedBy: "Manager" });
    const pre = await pos.ok("POST", `/print/pre-check/${o.id}`, {});
    expect(pre.totals.grandTotal).toBe(0);
    expect((await pay(o.id)).totalAmount).toBe(0);
  });

  it("does not hand out a receipt for a bill that was voided", async () => {
    const o = await pos.order({});
    await pay(o.id);
    await pos.ok("POST", `/orders/${o.id}/void-settled`, { reason: "wrong", approvedBy: "Manager" });
    expect((await pos.request("POST", `/print/reprint/${o.id}`, {})).status).toBe(400);
  });
});

describe("paying", () => {
  it("takes the money once when Pay is pressed 25 times at once", async () => {
    const o = await pos.order({ table: TABLES[0]!.id });
    const all = await Promise.all(Array.from({ length: 25 }, () => pos.request("POST", `/orders/${o.id}/checkout`, { paymentMode: "CASH" })));
    expect(all.filter((r) => r.status === 200)).toHaveLength(1);
    expect(all.every((r) => r.status === 200 || r.status === 400)).toBe(true);
    expect(pos.read("select count(*) n from invoices where order_id=?", o.id)[0].n).toBe(1);
  });

  it("gives every bill its own number, without gaps", async () => {
    const orders = await Promise.all(Array.from({ length: 40 }, () => pos.order({ fire: false })));
    await Promise.all(orders.map((o) => pay(o.id, { paymentMode: "UPI" })));
    const numbers = pos.read("select invoice_number n from invoices").map((r) => Number(r.n.slice(-4))).sort((a, b) => a - b);
    expect(numbers).toEqual(numbers.map((_, i) => i + 1));
  });

  it("refuses payments that make no sense", async () => {
    const o = await pos.order({});
    for (const bad of [
      {}, { paymentMode: "BITCOIN" }, { paymentMode: "CASH", tenderedAmount: 1 }, { paymentMode: "CASH", tenderedAmount: "lots" },
      { paymentMode: "CASH", tipAmount: -50 }, { paymentMode: "CASH", tipAmount: "x" }, { paymentMode: "SPLIT" },
      { paymentMode: "SPLIT", paymentSplits: [{ mode: "CASH", amount: 1 }, { mode: "UPI", amount: 1 }] },
      { paymentMode: "SPLIT", paymentSplits: [{ mode: "CASH", amount: 500 }, { mode: "UPI", amount: -290 }] },
    ]) {
      expect((await pos.request("POST", `/orders/${o.id}/checkout`, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await pay(o.id, { paymentMode: "CASH", tenderedAmount: 500 })).changeDue).toBe(290);
  });
});

describe("moving food between bills", () => {
  it("keeps a percentage discount when the bill is split", async () => {
    const o = await pos.order({ table: TABLES[1]!.id, items: [line(0, 1), line(1, 1)] });
    const before = await pos.ok("PATCH", `/orders/${o.id}/discount`, { discount: { type: "PERCENTAGE", value: 10 } });
    const { sourceOrder, targetOrder } = await pos.ok("POST", `/orders/${o.id}/move-items`, { itemIds: [o.items[0].id] });
    expect(sourceOrder.totalAmount + targetOrder.totalAmount).toBeCloseTo(before.totalAmount, 1);
  });

  it("keeps a complimentary order free when it is split", async () => {
    const o = await pos.order({ table: TABLES[2]!.id, items: [line(0, 1), line(1, 1)] });
    await pos.ok("POST", `/orders/${o.id}/complimentary`, { reason: "vip", approvedBy: "Manager" });
    const { targetOrder } = await pos.ok("POST", `/orders/${o.id}/move-items`, { itemIds: [o.items[0].id] });
    expect((await pay(targetOrder.id)).totalAmount).toBe(0);
  });

  it("keeps the guests' discount when two tables are joined", async () => {
    const a = await pos.order({ table: TABLES[3]!.id, items: [line(0, 2)] });
    const b = await pos.order({ table: TABLES[4]!.id, items: [line(1, 1)] });
    const a2 = await pos.ok("PATCH", `/orders/${a.id}/discount`, { discount: { type: "PERCENTAGE", value: 25 } });
    const joined = await pos.ok("POST", "/tables/merge", { sourceTableId: TABLES[3]!.id, targetTableId: TABLES[4]!.id });
    expect(joined.totalAmount).toBeCloseTo(a2.totalAmount + b.totalAmount, 1);
  });

  it("keeps a flat discount to the rupee when two tables are joined", async () => {
    const a = await pos.order({ table: TABLES[5]!.id, items: [line(0, 1), line(0, 2)] });
    const b = await pos.order({ table: TABLES[6]!.id, items: [line(1, 1)] });
    const a2 = await pos.ok("PATCH", `/orders/${a.id}/discount`, { discount: { type: "FLAT", value: 100 } });
    const joined = await pos.ok("POST", "/tables/merge", { sourceTableId: TABLES[5]!.id, targetTableId: TABLES[6]!.id });
    expect(joined.totalAmount).toBeCloseTo(a2.totalAmount + b.totalAmount, 1);
    expect(joined.discountAmount).toBe(100);
  });

  it("does not quietly charge for a complimentary table when it is joined", async () => {
    const a = await pos.order({ table: TABLES[7]!.id });
    await pos.order({ table: TABLES[8]!.id });
    await pos.ok("POST", `/orders/${a.id}/complimentary`, { reason: "vip", approvedBy: "Manager" });
    const r = await pos.request("POST", "/tables/merge", { sourceTableId: TABLES[7]!.id, targetTableId: TABLES[8]!.id });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/complimentary/i);
  });
});

describe("the cash drawer", () => {
  it("matches the money taken, after a rush with every kind of payment", async () => {
    const shift = await pos.ok("POST", "/shifts/open", { openingFloat: 1000 }, "cashier");
    let cash = 0, sales = 0, n = 0;
    await Promise.all(Array.from({ length: 12 }, async (_, w) => {
      for (let i = 0; i < 8; i++) {
        const k = w * 8 + i;
        const o = await pos.order({ items: [line(k % 4, 1 + (k % 3), k % 5 ? {} : { addOns: [cheese] }), line((k + 1) % 4, 2)] });
        if (k % 4 === 1) await pos.ok("PATCH", `/orders/${o.id}/discount`, { discount: { type: "PERCENTAGE", value: 7.5 } });
        const total = (await pos.ok("GET", `/orders/${o.id}`)).totalAmount as number;
        const tip = k % 6 === 0 ? 25 : 0;
        const half = Math.round(((total + tip) / 2) * 100) / 100;
        const rest = Math.round((total + tip - half) * 100) / 100;
        const kind = k % 4;
        const bill = await pay(o.id,
          kind === 0 ? { paymentMode: "CASH", tipAmount: tip, tenderedAmount: Math.ceil(total + tip) + 100 }
          : kind === 1 ? { paymentMode: "UPI", paymentSubMethod: "GPAY", tipAmount: tip }
          : kind === 2 ? { paymentMode: "CARD", tipAmount: tip }
          : { paymentMode: "SPLIT", tipAmount: tip, paymentSplits: [{ mode: "CASH", amount: half }, { mode: "UPI", amount: rest }] });
        if (k % 16 === 0) { await pos.ok("POST", `/orders/${o.id}/void-settled`, { reason: "wrong table", approvedBy: "Manager" }); continue; }
        if (k % 16 === 1) { // was really paid in cash
          await pos.ok("POST", `/orders/${o.id}/correct-payment`, { paymentMode: "CASH", reason: "wrong button", approvedBy: "Manager" });
          cash += total + tip;
        } else if (kind === 0) cash += total + tip;
        else if (kind === 3) cash += half;
        sales += bill.totalAmount; n++;
      }
    }));
    const report = await pos.ok("POST", `/shifts/${shift.id}/close`, { actualCashInDrawer: 1000 + cash }, "cashier");
    expect(report.totalOrders).toBe(n);
    expect(report.expectedCashInDrawer).toBeCloseTo(1000 + cash, 2);
    expect(report.cashVariance).toBeCloseTo(0, 2);
    expect(report.totalCashSales + report.totalCardSales + report.totalUpiSales + report.totalSplitSales).toBeCloseTo(sales, 1);
  }, 60_000);

  it("counts a bill corrected to part cash, however the mode is spelled", async () => {
    const shift = await pos.ok("POST", "/shifts/open", { openingFloat: 0 }, "cashier");
    const o = await pos.order({});
    await pay(o.id, { paymentMode: "UPI" });
    await pos.ok("POST", `/orders/${o.id}/correct-payment`, { paymentMode: "SPLIT", paymentSplits: [{ mode: "cash", amount: 100 }, { mode: "upi", amount: 110 }], reason: "x", approvedBy: "M" });
    expect((await pos.ok("GET", `/shifts/${shift.id}/x-report`)).expectedCashInDrawer).toBe(100);
    const bad = await pos.request("POST", `/orders/${o.id}/correct-payment`, { paymentMode: "SPLIT", paymentSplits: [{ mode: "GOLD", amount: 100 }, { mode: "UPI", amount: 110 }], reason: "x", approvedBy: "M" });
    expect(bad.status).toBe(400);
    await pos.ok("POST", `/shifts/${shift.id}/close`, { actualCashInDrawer: 100 }, "cashier");
  });
});

