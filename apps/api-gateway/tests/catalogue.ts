/** Every route of the gateway, with a valid request for it. isolation.test.ts fails when a new route is missing here. */
import type { Branch, Company } from "./company.js";
import { uuid } from "./harness.js";

export interface Route {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** as declared in the source */
  path: string;
  /** least role allowed */
  role: "CHEF" | "WAITER" | "CASHIER" | "MANAGER" | "OWNER";
  /** the record named in the URL belongs to a branch / is shared by the whole organization */
  record?: "branch" | "org";
  /** changing it affects every branch: refused to branch managers */
  headOffice?: boolean;
  url: (c: Company, b: Branch) => string;
  body?: (c: Company, b: Branch) => Record<string, unknown>;
}

const DAY = { from: "2020-01-01", to: "2030-12-31" };
const r = (method: Route["method"], path: string, role: Route["role"], url: Route["url"], body?: Route["body"], extra: Partial<Route> = {}): Route => ({ method, path, role, url, body, ...extra });
const q = (path: string, extra = "") => (_: Company, b: Branch) => `${path}?outletId=${b.id}${extra}`;
const branchRec = { record: "branch" } as const;
const orgRec = { record: "org" } as const;

export const ROUTES: Route[] = [
  r("GET", "/organizations/:id", "CHEF", (c) => `/organizations/${c.org}`, undefined, orgRec),
  r("PUT", "/organizations/:id", "OWNER", (c) => `/organizations/${c.org}`, (c) => ({ name: c.mark, gstNumber: "24AAAAA0000A1Z5", timezone: "Asia/Kolkata", currency: "INR", notificationSettings: "{}", billingSettings: "{}" }), orgRec),
  r("GET", "/organizations/:id/tax-rules", "CHEF", (c) => `/organizations/${c.org}/tax-rules`, undefined, orgRec),
  r("POST", "/organizations/:id/tax-rules", "OWNER", (c) => `/organizations/${c.org}/tax-rules`, () => ({ name: "Service", type: "SERVICE_CHARGE", percentage: 5, isCgstSgstSplit: false, zone: "AC", isActive: true }), orgRec),
  r("DELETE", "/organizations/:id/tax-rules/:ruleId", "OWNER", (c) => `/organizations/${c.org}/tax-rules/${c.taxRule}`, undefined, orgRec),

  r("GET", "/franchises", "CHEF", () => "/franchises"),
  r("POST", "/franchises", "OWNER", () => "/franchises", () => ({ name: "New franchise" })),
  r("GET", "/franchises/:id", "CHEF", (_, b) => `/franchises/${b.franchise}`),
  r("PUT", "/franchises/:id", "OWNER", (_, b) => `/franchises/${b.franchise}`, () => ({ name: "Renamed" }), orgRec),
  r("DELETE", "/franchises/:id", "OWNER", (_, b) => `/franchises/${b.franchise}`, undefined, orgRec),

  r("GET", "/outlets", "CHEF", () => "/outlets?limit=500"),
  r("POST", "/outlets", "MANAGER", () => "/outlets", (c, b) => ({ franchiseId: b.franchise, name: "Branch", address: "Road", phone: "1", gstNumber: "1", fssaiLicenseNo: "11223344556677", greetingMessage: "Hi", logoImagePath: "x", billPrefix: uuid().slice(0, 7).toUpperCase(), copyMenuFromOutletId: b.id }), { headOffice: true }),
  r("GET", "/outlets/:id", "CHEF", (_, b) => `/outlets/${b.id}`, undefined, branchRec),
  r("PUT", "/outlets/:id", "MANAGER", (_, b) => `/outlets/${b.id}`, (_, b) => ({ name: b.mark + "-outlet", address: "Road", phone: "1", gstNumber: "1", fssaiLicenseNo: "11223344556677", greetingMessage: "Hi", logoImagePath: "x" }), branchRec),
  r("DELETE", "/outlets/:id", "OWNER", (_, b) => `/outlets/${b.id}`, undefined, branchRec),
  r("POST", "/outlets/:id/pos-key", "OWNER", (_, b) => `/outlets/${b.id}/pos-key`, undefined, branchRec),
  r("DELETE", "/outlets/:id/pos-key", "OWNER", (_, b) => `/outlets/${b.id}/pos-key`, undefined, branchRec),

  r("GET", "/users", "MANAGER", () => "/users?limit=500"),
  r("POST", "/users", "MANAGER", () => "/users", (_, b) => ({ outletId: b.id, name: "New", email: `${uuid()}@example.test`, phone: "1", pin: "1234", role: "WAITER" })),
  r("GET", "/users/:id", "MANAGER", (_, b) => `/users/${b.chef.id}`, undefined, branchRec),
  r("PUT", "/users/:id", "MANAGER", (_, b) => `/users/${b.chef.id}`, (_, b) => ({ outletId: b.id, name: b.mark + "-CHEF", email: `${b.chef.id}@example.test`, phone: "1", pin: "4321", role: "CHEF", isActive: true }), branchRec),
  r("DELETE", "/users/:id", "MANAGER", (_, b) => `/users/${b.chef.id}`, undefined, branchRec),

  r("GET", "/menu/categories", "CHEF", q("/menu/categories")),
  r("POST", "/menu/categories", "MANAGER", () => "/menu/categories", (_, b) => ({ outletId: b.id, name: "Soups", sortOrder: 1 })),
  r("PUT", "/menu/categories/:id", "MANAGER", (_, b) => `/menu/categories/${b.category}`, (_, b) => ({ name: b.mark + "-category", sortOrder: 2, isActive: true }), branchRec),
  r("DELETE", "/menu/categories/:id", "MANAGER", (_, b) => `/menu/categories/${b.category}`, undefined, branchRec),
  r("GET", "/menu/items", "CHEF", q("/menu/items", "&limit=500")),
  r("POST", "/menu/items", "MANAGER", () => "/menu/items", (_, b) => ({ categoryId: b.category, outletId: b.id, name: "Soup", description: "Hot", variants: '[{"name":"Large","price":250}]', price: 120.5, gstRate: "5", isVeg: true, isAvailable: true, sortOrder: 1 })),
  r("GET", "/menu/items/:id", "CHEF", (_, b) => `/menu/items/${b.item}`, undefined, branchRec),
  r("PUT", "/menu/items/:id", "MANAGER", (_, b) => `/menu/items/${b.item}`, (_, b) => ({ categoryId: b.category, name: b.mark + "-pizza", description: "Hot", variants: '[{"name":"Large","price":250}]', price: 200, gstRate: "5", isVeg: true, isAvailable: true, sortOrder: 1 }), branchRec),
  r("DELETE", "/menu/items/:id", "MANAGER", (_, b) => `/menu/items/${b.item2}`, undefined, branchRec),
  r("GET", "/menu/addon-groups", "CHEF", q("/menu/addon-groups")),
  r("POST", "/menu/addon-groups", "MANAGER", () => "/menu/addon-groups", (_, b) => ({ outletId: b.id, name: "Dips", categoryIds: [b.category], menuItemIds: [b.item], variantNames: ["Large"], maxSelections: 3, sortOrder: 1, isActive: true, options: [{ name: "Mayo", price: 20, variantPrices: { Large: 30 }, maxQty: 2, isAvailable: true, sortOrder: 1 }] })),
  r("PUT", "/menu/addon-groups/:id", "MANAGER", (_, b) => `/menu/addon-groups/${b.group}`, (_, b) => ({ name: b.mark + "-addons", categoryIds: [b.category], options: [{ name: b.mark + "-Mayo", price: 20 }] }), branchRec),
  r("DELETE", "/menu/addon-groups/:id", "MANAGER", (_, b) => `/menu/addon-groups/${b.group}`, undefined, branchRec),

  r("GET", "/tables", "CHEF", q("/tables")),
  r("POST", "/tables", "MANAGER", () => "/tables", (_, b) => ({ outletId: b.id, name: "T9", capacity: 4, section: "AC", sortOrder: 1, width: 2, height: 2, shape: "ROUND" })),
  r("PUT", "/tables/layout", "MANAGER", () => "/tables/layout", (_, b) => ({ outletId: b.id, tables: [{ id: b.table, posX: 1, posY: 1, width: 2, height: 2, shape: "SQUARE" }] })),
  r("PUT", "/tables/sections", "MANAGER", () => "/tables/sections", (_, b) => ({ outletId: b.id, from: null, to: "Hall" })),
  r("PUT", "/tables/:id", "MANAGER", (_, b) => `/tables/${b.table}`, (_, b) => ({ name: b.mark + "-T1", capacity: 6, section: "Hall", sortOrder: 1, width: 2, height: 2, shape: "SQUARE" }), branchRec),
  r("PATCH", "/tables/:id/status", "WAITER", (_, b) => `/tables/${b.table}/status`, () => ({ status: "CLEANING" }), branchRec),
  r("DELETE", "/tables/:id", "MANAGER", (_, b) => `/tables/${b.table}`, undefined, branchRec),

  r("GET", "/customers", "WAITER", () => "/customers?limit=500"),
  r("POST", "/customers", "WAITER", () => "/customers", () => ({ name: "Guest", phone: uuid().slice(0, 12), email: "g@example.test", notes: "n" })),
  r("GET", "/customers/summary", "WAITER", () => "/customers/summary"),
  r("GET", "/customers/:id", "WAITER", (c) => `/customers/${c.customer}`, undefined, orgRec),
  r("PUT", "/customers/:id", "CASHIER", (c) => `/customers/${c.customer}`, (c) => ({ name: c.mark + "-customer", phone: "9811111111", email: "g@example.test", notes: "n" }), orgRec),
  r("DELETE", "/customers/:id", "MANAGER", (c) => `/customers/${c.customer}`, undefined, { record: "org", headOffice: true }),

  r("GET", "/inventory", "MANAGER", () => "/inventory?limit=500"),
  r("POST", "/inventory", "MANAGER", () => "/inventory", (_, b) => ({ outletId: b.id, name: "Rice", unit: "kg", currentStock: 5, minimumStock: 1, costPerUnit: 60, expiryDate: "2030-01-01" })),
  r("POST", "/inventory/transfer", "MANAGER", () => "/inventory/transfer", (c, b) => ({ fromOutletId: b.id, toOutletId: c.branches.find((x) => x.id !== b.id)?.id ?? b.id, inventoryItemId: c.stockItem, quantity: 1, notes: "n" })),
  r("GET", "/inventory/transfer-targets", "MANAGER", () => "/inventory/transfer-targets"),
  r("GET", "/inventory/:id", "MANAGER", (c) => `/inventory/${c.stockItem}`, undefined, orgRec),
  r("PUT", "/inventory/:id", "MANAGER", (c) => `/inventory/${c.stockItem}`, (_, b) => ({ outletId: b.id, currentStock: 90, minimumStock: 4 }), orgRec),
  r("DELETE", "/inventory/:id", "MANAGER", (c) => `/inventory/${c.stockItem2}`, undefined, { record: "org", headOffice: true }),
  r("GET", "/stock/transactions", "MANAGER", () => "/stock/transactions?limit=500"),
  r("GET", "/recipes", "MANAGER", () => "/recipes"),
  r("POST", "/recipes", "MANAGER", () => "/recipes", (c, b) => ({ menuItemId: b.item, ingredients: [{ inventoryItemId: c.stockItem, quantity: 0.25, unit: "kg" }] })),
  r("DELETE", "/recipes/:id", "MANAGER", (_, b) => `/recipes/${b.recipe}`, undefined, branchRec),
  r("GET", "/vendors", "MANAGER", () => "/vendors"),
  r("POST", "/vendors", "MANAGER", () => "/vendors", () => ({ name: "Dairy", contactName: "D", phone: "1", email: "d@example.test", address: "a", gstNumber: "1" })),
  r("GET", "/vendors/:id", "MANAGER", (c) => `/vendors/${c.vendor}`, undefined, orgRec),
  r("PUT", "/vendors/:id", "MANAGER", (c) => `/vendors/${c.vendor}`, (c) => ({ name: c.mark + "-vendor", contactName: "D", phone: "1", email: "d@example.test", address: "a", gstNumber: "1" }), { record: "org", headOffice: true }),
  r("DELETE", "/vendors/:id", "MANAGER", (c) => `/vendors/${c.vendor}`, undefined, { record: "org", headOffice: true }),

  r("GET", "/purchase-orders", "MANAGER", () => "/purchase-orders?limit=100"),
  r("POST", "/purchase-orders", "MANAGER", () => "/purchase-orders", (c, b) => ({ outletId: b.id, vendorId: c.vendor, expectedDeliveryDate: "2030-01-01", notes: "n", items: [{ inventoryItemId: c.stockItem, quantity: 2, unitPrice: 40 }] })),
  r("GET", "/purchase-orders/:id", "MANAGER", (_, b) => `/purchase-orders/${b.po}`, undefined, branchRec),
  r("PUT", "/purchase-orders/:id", "MANAGER", (_, b) => `/purchase-orders/${b.po}`, (c, b) => ({ vendorId: c.vendor, expectedDeliveryDate: "2030-01-01", notes: b.mark + "-po", items: [{ inventoryItemId: c.stockItem, quantity: 3, unitPrice: 40 }] }), branchRec),
  r("PATCH", "/purchase-orders/:id/status", "MANAGER", (_, b) => `/purchase-orders/${b.po}/status`, () => ({ status: "CANCELLED" }), branchRec),
  r("DELETE", "/purchase-orders/:id", "MANAGER", (_, b) => `/purchase-orders/${b.po}`, undefined, branchRec),
  r("GET", "/grns", "MANAGER", () => "/grns?limit=100"),
  r("GET", "/grns/:id", "MANAGER", (_, b) => `/grns/${b.grn}`, undefined, branchRec),
  r("POST", "/grns", "MANAGER", () => "/grns", (c, b) => ({ outletId: b.id, receivedDate: "2026-01-01", notes: "n", items: [{ inventoryItemId: c.stockItem, receivedQuantity: 2, unitPrice: 40 }] })),

  r("GET", "/orders", "MANAGER", () => "/orders?limit=500"),
  r("POST", "/orders", "MANAGER", () => "/orders", (c, b) => ({ outletId: b.id, tableId: b.table, orderType: "DINE_IN", status: "PLACED", items: [{ menuItemId: b.item, quantity: 2, notes: "n", modifiers: ["m"], addOns: [{ name: "Cheese", quantity: 1, unitPrice: 30, amount: 30 }] }], paymentMode: "CASH", customerId: c.customer, customerName: "G", waiterId: b.waiter.id, notes: "n" })),
  r("GET", "/orders/:id", "MANAGER", (_, b) => `/orders/${b.order}`, undefined, branchRec),
  r("PUT", "/orders/:id", "MANAGER", (_, b) => `/orders/${b.erpOrder}`, (c, b) => ({ tableId: b.table, orderType: "DINE_IN", status: "PLACED", items: [{ menuItemId: b.item, quantity: 1 }], paymentMode: "CASH", customerId: c.customer, customerName: "G", waiterId: b.waiter.id, notes: "n" }), branchRec),
  r("DELETE", "/orders/:id", "MANAGER", (_, b) => `/orders/${b.erpOrder}`, undefined, branchRec),
  r("GET", "/orders/history", "MANAGER", () => "/orders/history?limit=500"),
  r("GET", "/orders/:id/invoice", "MANAGER", (_, b) => `/orders/${b.order}/invoice`, undefined, branchRec),
  r("GET", "/orders/:id/invoice/pdf", "MANAGER", (_, b) => `/orders/${b.order}/invoice/pdf`, undefined, branchRec),
  r("GET", "/orders/summary", "MANAGER", () => "/orders/summary"),
  r("GET", "/orders/export/csv", "MANAGER", () => "/orders/export/csv"),

  r("GET", "/integrations/configs", "MANAGER", () => "/integrations/configs"),
  r("POST", "/integrations/configs", "OWNER", () => "/integrations/configs", (_, b) => ({ outletId: b.id, provider: "SWIGGY", apiKey: "k", apiSecret: "s", webhookSecret: "w", restaurantId: uuid(), isActive: true, config: "{}" })),
  r("PUT", "/integrations/configs/:id", "OWNER", (_, b) => `/integrations/configs/${b.config}`, () => ({ apiKey: "k", apiSecret: "s", webhookSecret: "w", restaurantId: "r", isActive: true, config: "{}" }), branchRec),
  r("DELETE", "/integrations/configs/:id", "OWNER", (_, b) => `/integrations/configs/${b.config}`, undefined, branchRec),
  r("GET", "/integrations/online-orders", "CASHIER", q("/integrations/online-orders", "&limit=500")),
  r("GET", "/integrations/online-orders/:id", "CASHIER", (_, b) => `/integrations/online-orders/${b.online}`, undefined, branchRec),
  r("PATCH", "/integrations/online-orders/:id/status", "CASHIER", (_, b) => `/integrations/online-orders/${b.online}/status`, () => ({ status: "ACCEPTED" }), branchRec),

  r("GET", "/crm/feedbacks", "MANAGER", () => "/crm/feedbacks?limit=500"),
  r("POST", "/crm/feedbacks", "WAITER", () => "/crm/feedbacks", (c, b) => ({ customerId: c.customer, orderId: b.order, outletId: b.id, rating: 5, comment: "Good", source: "IN_APP" })),
  r("GET", "/crm/coupons", "MANAGER", () => "/crm/coupons?limit=500"),
  r("POST", "/crm/coupons", "MANAGER", () => "/crm/coupons", (_, b) => ({ code: uuid().slice(0, 20), description: "d", type: "PERCENTAGE", value: 10, minOrderAmount: 1, maxDiscountAmount: 100, usageLimit: 5, outletIds: [b.id], validFrom: "2026-01-01", validUntil: "2030-01-01", isActive: true }), { headOffice: true }),
  r("PUT", "/crm/coupons/:id", "MANAGER", (c) => `/crm/coupons/${c.coupon}`, () => ({ description: "d", value: 50, minOrderAmount: 0, maxDiscountAmount: 100, usageLimit: 500, validFrom: "2026-01-01", validUntil: "2030-01-01", isActive: true }), { record: "org", headOffice: true }),
  r("DELETE", "/crm/coupons/:id", "MANAGER", (c) => `/crm/coupons/${c.coupon}`, undefined, { record: "org", headOffice: true }),
  r("POST", "/crm/coupons/validate", "WAITER", () => "/crm/coupons/validate", (c, b) => ({ code: c.couponCode, outletId: b.id, orderAmount: 500 })),
  r("GET", "/crm/loyalty/:customerId", "WAITER", (c) => `/crm/loyalty/${c.customer}`, undefined, orgRec),
  r("GET", "/crm/loyalty/:customerId/history", "CASHIER", (c) => `/crm/loyalty/${c.customer}/history`),
  r("POST", "/crm/loyalty/earn", "CASHIER", () => "/crm/loyalty/earn", (c, b) => ({ customerId: c.customer, orderId: b.order, orderAmount: 210 })),
  r("POST", "/crm/loyalty/redeem", "CASHIER", () => "/crm/loyalty/redeem", (c, b) => ({ customerId: c.customer, orderId: b.order, points: 1 })),
  r("POST", "/crm/loyalty/adjust", "MANAGER", () => "/crm/loyalty/adjust", (c) => ({ customerId: c.customer, points: 5, description: "d" })),

  r("GET", "/hr/shifts", "MANAGER", q("/hr/shifts")),
  r("POST", "/hr/shifts", "MANAGER", () => "/hr/shifts", (_, b) => ({ outletId: b.id, name: "Night", startTime: "18:00", endTime: "23:00", isActive: true })),
  r("PUT", "/hr/shifts/:id", "MANAGER", (_, b) => `/hr/shifts/${b.shift}`, (_, b) => ({ name: b.mark + "-shift", startTime: "09:00", endTime: "17:00", isActive: true }), branchRec),
  r("DELETE", "/hr/shifts/:id", "MANAGER", (_, b) => `/hr/shifts/${b.shift}`, undefined, branchRec),
  r("GET", "/hr/attendance", "MANAGER", q("/hr/attendance", "&limit=500")),
  r("POST", "/hr/attendance", "MANAGER", () => "/hr/attendance", (_, b) => ({ userId: b.chef.id, outletId: b.id, shiftId: b.shift, date: "2026-02-03", status: "PRESENT", clockIn: "2026-02-03T04:00:00Z", clockOut: "2026-02-03T14:00:00Z", notes: "n" })),
  r("PUT", "/hr/attendance/:id", "MANAGER", (_, b) => `/hr/attendance/${b.attendance}`, () => ({ status: "PRESENT", clockIn: "2026-02-03T04:00:00Z", clockOut: "2026-02-03T14:00:00Z", notes: "n" }), branchRec),
  r("POST", "/hr/attendance/clock-in", "WAITER", () => "/hr/attendance/clock-in", (_, b) => ({ userId: b.cashier.id, outletId: b.id, shiftId: b.shift })),
  r("POST", "/hr/attendance/clock-out", "WAITER", () => "/hr/attendance/clock-out", (_, b) => ({ attendanceId: b.attendance })),
  r("GET", "/hr/payrolls", "MANAGER", () => "/hr/payrolls?limit=500"),
  r("POST", "/hr/payrolls/generate", "OWNER", () => "/hr/payrolls/generate", (_, b) => ({ outletId: b.id, month: "2026-02", userId: b.chef.id })),
  r("GET", "/hr/payrolls/:id", "MANAGER", (_, b) => `/hr/payrolls/${b.payroll}`, undefined, branchRec),
  r("PUT", "/hr/payrolls/:id", "OWNER", (_, b) => `/hr/payrolls/${b.payroll}`, () => ({ baseSalary: 12000, deductions: 10, bonus: 10, overtimeRate: 10, status: "APPROVED", notes: "n" }), branchRec),

  r("GET", "/reports/sales", "MANAGER", () => `/reports/sales?startDate=${DAY.from}&endDate=${DAY.to}&groupBy=month`),
  r("GET", "/reports/inventory", "MANAGER", () => "/reports/inventory"),
  r("GET", "/reports/profitability", "OWNER", () => `/reports/profitability?startDate=${DAY.from}&endDate=${DAY.to}`),
  r("GET", "/reports/dashboard", "MANAGER", () => "/reports/dashboard"),
  r("GET", "/reports/tally-export", "MANAGER", q("/reports/tally-export", "&date=2026-01-01")),

  r("GET", "/deletion-requests", "MANAGER", () => "/deletion-requests?limit=200"),
  r("GET", "/deletion-requests/summary", "MANAGER", () => "/deletion-requests/summary"),
  r("POST", "/deletion-requests/:id/approve", "OWNER", (_, b) => `/deletion-requests/${b.deletion}/approve`, () => ({ note: "ok" }), branchRec),
  r("POST", "/deletion-requests/:id/reject", "OWNER", (_, b) => `/deletion-requests/${b.deletion}/reject`, () => ({ note: "no" }), branchRec),
  r("GET", "/sync/status", "MANAGER", () => "/sync/status"),
];

/** Routes that do not use an ERP login: covered by auth / POS tests instead. */
export const OTHER_ROUTES = [
  "POST /auth/register", "POST /auth/login", "GET /auth/me", "POST /sync/push", "GET /sync/pull", "GET /sync/commands",
  "POST /sync/commands/ack", "POST /sync/heartbeat", "GET /pos/update", "POST /integrations/webhooks/zomato",
];
