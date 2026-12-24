/**
 * A restaurant company with every kind of record in every branch. Free-text
 * fields carry a marker naming the branch, so a leak shows up in the response.
 */
import { person, put, sql, uuid, type Person } from "./harness.js";

export interface Branch {
  id: string; franchise: string; mark: string; prefix: string;
  manager: Person; cashier: Person; waiter: Person; chef: Person;
  category: string; item: string; item2: string; group: string; table: string; order: string; erpOrder: string; recipe: string;
  config: string; online: string; feedback: string; shift: string; attendance: string; payroll: string;
  po: string; grn: string; deletion: string;
}
export interface Company {
  org: string; mark: string; owner: Person; head: Person; franchises: string[]; branches: Branch[];
  customer: string; coupon: string; couponCode: string; vendor: string; stockItem: string; stockItem2: string; taxRule: string;
}

export async function company(name: string, branchesPerFranchise = [2, 1]): Promise<Company> {
  const org = uuid();
  const mark = `ORG-${name}`;
  await put("organizations", { id: org, name: mark, slug: `s-${org}` });
  const c: Company = {
    org, mark, franchises: [], branches: [],
    owner: await person(org, "OWNER", null, `${mark}-owner`),
    head: await person(org, "MANAGER", null, `${mark}-head`),
    customer: await put("customers", { organizationId: org, name: `${mark}-customer`, phone: "9811111111", loyaltyPoints: 100 }),
    couponCode: `SAVE${name}`,
    coupon: await put("coupons", { organizationId: org, code: `SAVE${name}`, type: "FLAT", value: "50", validFrom: new Date(Date.now() - 864e5), validUntil: new Date(Date.now() + 864e5) }),
    vendor: await put("vendors", { organizationId: org, name: `${mark}-vendor` }),
    stockItem: await put("inventory_items", { organizationId: org, name: `${mark}-dough`, unit: "kg", costPerUnit: "40" }),
    stockItem2: await put("inventory_items", { organizationId: org, name: `${mark}-cheese`, unit: "kg", costPerUnit: "400" }),
    taxRule: await put("tax_rules", { organizationId: org, name: `${mark}-gst`, type: "GST", percentage: "5" }),
  };
  await put("loyalty_transactions", { organizationId: org, customerId: c.customer, type: "ADJUST", points: 100, balanceAfter: 100, description: `${mark}-loyalty` });
  let n = 0;
  for (const [f, count] of branchesPerFranchise.entries()) {
    const franchise = await put("franchises", { organizationId: org, name: `${mark}-F${f + 1}-franchise` });
    c.franchises.push(franchise);
    for (let i = 0; i < count; i++) c.branches.push(await branch(c, franchise, `${name}-BR${++n}`, `X${n}`));
  }
  return c;
}

export async function branch(c: Pick<Company, "org" | "vendor" | "stockItem" | "customer">, franchise: string, mark: string, prefix: string): Promise<Branch> {
  const org = c.org;
  const id = await put("outlets", { franchiseId: franchise, organizationId: org, name: `${mark}-outlet`, address: `${mark}-address`, phone: "0281", billPrefix: prefix, posKeyHash: `LEAKED-KEYHASH-${uuid()}`.slice(0, 64) });
  const at = { organizationId: org, outletId: id };
  const staff = async (role: string) => person(org, role, id, `${mark}-${role}`);
  const [manager, cashier, waiter, chef] = [await staff("MANAGER"), await staff("CASHIER"), await staff("WAITER"), await staff("CHEF")];
  const category = await put("menu_categories", { outletId: id, name: `${mark}-category` });
  const item = await put("menu_items", { outletId: id, categoryId: category, name: `${mark}-pizza`, price: "200" });
  const item2 = await put("menu_items", { outletId: id, categoryId: category, name: `${mark}-pasta`, price: "300" });
  const group = await put("addon_groups", { outletId: id, name: `${mark}-addons` });
  await put("addon_options", { groupId: group, name: `${mark}-cheese`, price: "30" });
  const table = await put("dining_tables", { outletId: id, name: `${mark}-T1`, capacity: 4 });
  const bill = { ...at, status: "COMPLETED", subtotal: "200", taxAmount: "10", totalAmount: "210", paymentMode: "CASH", customerName: `${mark}-guest`, notes: `${mark}-note`, tableId: table, waiterId: waiter.id };
  const order = await put("orders", { ...bill, orderNumber: `POS-${mark}` });
  const erpOrder = await put("orders", { ...bill, orderNumber: `ORD-${mark}`, status: "PLACED", tableId: null, paymentMode: null });
  for (const o of [order, erpOrder]) await put("order_items", { orderId: o, menuItemId: item, menuItemName: `${mark}-pizza`, quantity: 1, unitPrice: "200", gstRate: "5" });
  await put("invoices", { orderId: order, outletId: id, invoiceNumber: `INV-${mark}`, subtotal: "200", totalAmount: "210", paymentMode: "CASH", isPaid: true });
  const recipe = await put("recipes", { menuItemId: item });
  await put("recipe_ingredients", { recipeId: recipe, inventoryItemId: c.stockItem, quantity: "0.25", unit: "kg" });
  await put("outlet_stock", { ...at, inventoryItemId: c.stockItem, currentStock: "100", minimumStock: "5" });
  await put("stock_transactions", { ...at, inventoryItemId: c.stockItem, type: "MANUAL_ADD", quantityChange: "100", balanceAfter: "100", notes: `${mark}-opening` });
  const po = await put("purchase_orders", { ...at, vendorId: c.vendor, poNumber: `PO-${mark}`, notes: `${mark}-po` });
  await put("purchase_order_items", { purchaseOrderId: po, inventoryItemId: c.stockItem, quantity: "10", unitPrice: "40", totalPrice: "400" });
  const grn = await put("goods_received_notes", { ...at, grnNumber: `GRN-${mark}`, notes: `${mark}-grn` });
  await put("grn_items", { grnId: grn, inventoryItemId: c.stockItem, receivedQuantity: "1", unitPrice: "40", totalPrice: "40" });
  await put("pos_heartbeats", { outletId: id, lastSeen: new Date(), latencyMs: 10, status: "ONLINE", posVersion: `${mark}` });
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  return {
    id, franchise, mark, prefix, manager, cashier, waiter, chef, category, item, item2, group, table, order, erpOrder, recipe, po, grn,
    config: await put("integration_configs", { ...at, provider: "ZOMATO", restaurantId: `R-${mark}`, apiKey: "LEAKED-APIKEY", apiSecret: "LEAKED-SECRET", webhookSecret: "LEAKED-WEBHOOK", isActive: true, config: `"${mark}-config"` }),
    online: await put("online_orders", { ...at, provider: "ZOMATO", externalOrderId: `EXT-${mark}`, customerName: `${mark}-online`, itemsPayload: "[]" }),
    feedback: await put("feedbacks", { ...at, rating: 4, comment: `${mark}-feedback`, orderId: order, customerId: c.customer }),
    shift: await put("shifts", { ...at, name: `${mark}-shift`, startTime: "09:00", endTime: "17:00" }),
    attendance: await put("attendances", { ...at, userId: waiter.id, date: today, notes: `${mark}-attendance`, clockIn: new Date(Date.now() - 36e5) }),
    payroll: await put("payrolls", { ...at, userId: waiter.id, month: "2026-01", baseSalary: "10000", totalDays: 26, daysWorked: 26, netSalary: "10000", notes: `${mark}-payroll` }),
    deletion: await put("deletion_requests", { ...at, orderId: order, orderNumber: `POS-${mark}`, action: "CANCEL_ORDER", reason: `${mark}-reason` }),
  };
}

/** Every record of one table for one outlet, e.g. to compare before/after. */
export const rows = (table: string, outlet: string) => sql`select * from ${sql(table)} where outlet_id = ${outlet} order by id`;
