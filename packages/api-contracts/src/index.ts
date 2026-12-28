import { z } from "zod";

// ─── Building blocks for request schemas ───

/** A name people read: surrounding spaces are dropped, and it cannot be only spaces */
const nameText = (max = 255) => z.string().trim().min(1).max(max);
/** Largest amounts and quantities the database columns hold */
const MAX_MONEY = 99_999_999;
const MAX_QUANTITY = 9_999_999;
const MAX_COUNT = 1_000_000;
const sortNumber = z.number().int().min(-MAX_COUNT).max(MAX_COUNT);

/** ?flag=true / ?flag=false. (z.coerce.boolean() turns the text "false" into true.) */
const queryFlag = z.preprocess((v) => {
  const text = String(v).toLowerCase();
  return v === undefined || v === "" ? undefined : ["true", "1", "yes"].includes(text) ? true : ["false", "0", "no"].includes(text) ? false : v;
}, z.boolean().optional());

/** YYYY-MM-DD that exists in the calendar */
const calendarDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v && d.getUTCFullYear() >= 1970;
  }, "This date does not exist");
const calendarMonth = z.string().regex(/^(19[7-9]\d|[2-9]\d{3})-(0[1-9]|1[0-2])$/, "Must be YYYY-MM");
const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Must be a time between 00:00 and 23:59");
/** A moment within a range that makes sense for a restaurant's records */
const moment = z.coerce.date().min(new Date("1970-01-02"), "Date is too early").max(new Date("2199-12-31"), "Date is too late");

const timeZoneName = z
  .string()
  .max(100)
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, "Unknown time zone");

/** Menu sizes, stored as text: '[{"name":"Large","price":250}]' */
const variantsJson = z.string().max(20_000).refine((v) => {
  if (v.trim() === "") return true;
  try {
    return Array.isArray(JSON.parse(v));
  } catch {
    return false;
  }
}, "Sizes must be a list");

// ─── Tenant Hierarchy ───

export const organizationSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(255),
  slug: z.string().min(1).max(100),
  gstNumber: z.string().optional(),
  timezone: z.string().default("Asia/Kolkata"),
  currency: z.string().default("INR"),
  notificationSettings: z.string().optional().nullable(),
  billingSettings: z.string().optional().nullable(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export const franchiseSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  name: z.string().min(1).max(255),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export const outletSchema = z.object({
  id: z.string().uuid(),
  franchiseId: z.string().uuid(),
  organizationId: z.string().uuid(),
  name: z.string().min(1).max(255),
  address: z.string(),
  phone: z.string().optional(),
  gstNumber: z.string().optional(),
  fssaiLicenseNo: z.string().max(20).optional(),
  greetingMessage: z.string().max(255).optional(),
  logoImagePath: z.string().optional(),
  isActive: z.boolean().default(true),
  /** Fired orders, KOTs and paid bills can only be removed with the owner's approval */
  requireDeletionApproval: z.boolean().default(false),
  /** Printed in this branch's bill and order numbers (INV-<prefix>-…) */
  billPrefix: z.string().nullable().optional(),
  /** True once the branch has its own POS key */
  hasPosKey: z.boolean().optional(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

// ─── Menu ───

export const menuCategorySchema = z.object({
  id: z.string().uuid(),
  outletId: z.string().uuid(),
  name: z.string().min(1).max(255),
  sortOrder: z.number().int().default(0),
  isActive: z.boolean().default(true),
});

export const menuItemSchema = z.object({
  id: z.string().uuid(),
  categoryId: z.string().uuid(),
  outletId: z.string().uuid(),
  name: z.string().min(1).max(255),
  description: z.string().nullable().optional(),
  variants: z.string().nullable().optional(),
  price: z.number().positive(),
  gstRate: z.enum(["0", "5", "12", "18", "28"]),
  isVeg: z.boolean().default(true),
  isAvailable: z.boolean().default(true),
  sortOrder: z.number().int().default(0),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

// ─── Orders ───

export const orderTypeEnum = z.enum([
  "DINE_IN",
  "TAKEAWAY",
  "DELIVERY",
  "ONLINE",
]);

export const orderStatusEnum = z.enum([
  "DRAFT",
  "PLACED",
  "IN_PROGRESS",
  "READY",
  "SERVED",
  "COMPLETED",
  "CANCELLED",
]);

export const paymentModeEnum = z.enum([
  "CASH",
  "CARD",
  "UPI",
  "ONLINE",
  "SPLIT",
  "OTHER",
]);

export const paymentSubMethodEnum = z.enum([
  "PHONEPE",
  "GPAY",
  "PAYTM",
  "RAZORPAY",
  "OTHER",
]);

export const receiptStatusEnum = z.enum([
  "ORIGINAL",
  "DUPLICATE",
  "TRIPLICATE",
]);

// ─── Split Payment ───

/**
 * A single leg of a split payment.
 * e.g., ₹3000 via UPI (PhonePe) + ₹4310 via Cash = ₹7310 total
 */
export const paymentSplitEntrySchema = z.object({
  /** Payment mode for this leg */
  mode: paymentModeEnum.exclude(["SPLIT"]),
  /** Sub-method detail (e.g., PHONEPE under UPI) */
  subMethod: paymentSubMethodEnum.optional(),
  /** Amount paid via this leg */
  amount: z.number().positive("Split amount must be positive"),
  /** Optional reference/transaction ID */
  reference: z.string().optional(),
});

export const orderItemAddOnSchema = z.object({
  name: z.string(),
  quantity: z.number().int().positive().default(1),
  unitPrice: z.number().default(0),
  amount: z.number().default(0),
});

export const orderItemSchema = z.object({
  id: z.string().uuid(),
  orderId: z.string().uuid(),
  menuItemId: z.string().uuid(),
  menuItemName: z.string(),
  variantName: z.string().optional(),
  quantity: z.number().int().positive(),
  unitPrice: z.number().positive(),
  gstRate: z.string(),
  modifiers: z.array(z.string()).default([]),
  notes: z.string().optional(),
  addOns: z.array(orderItemAddOnSchema).default([]),
  status: orderStatusEnum.default("PLACED"),
});

export const orderSchema = z.object({
  id: z.string().uuid(),
  outletId: z.string().uuid(),
  tableId: z.string().uuid().optional(),
  orderNumber: z.string(),
  orderType: orderTypeEnum.default("DINE_IN"),
  status: orderStatusEnum.default("DRAFT"),
  items: z.array(orderItemSchema).default([]),
  subtotal: z.number().default(0),
  discountAmount: z.number().default(0),
  taxAmount: z.number().default(0),
  totalAmount: z.number().default(0),
  paymentMode: paymentModeEnum.optional(),
  paymentSubMethod: paymentSubMethodEnum.optional(),
  /** Split payment breakdown — required when paymentMode is SPLIT */
  paymentSplits: z.array(paymentSplitEntrySchema).default([]),
  customerId: z.string().uuid().optional(),
  customerName: z.string().optional(),
  waiterId: z.string().uuid().optional(),
  cashierId: z.string().uuid().optional(),
  cashierName: z.string().optional(),
  tokenNumbers: z.array(z.number().int()).default([]),
  notes: z.string().optional(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

// ─── KOT ───

export const kotStatusEnum = z.enum([
  "PENDING",
  "IN_PROGRESS",
  "READY",
  "SERVED",
]);

export const kotSchema = z.object({
  id: z.string().uuid(),
  orderId: z.string().uuid(),
  kotNumber: z.string(),
  items: z.array(
    z.object({
      menuItemName: z.string(),
      quantity: z.number().int().positive(),
      modifiers: z.array(z.string()).default([]),
      notes: z.string().optional(),
    })
  ),
  station: z.string().optional(),
  status: kotStatusEnum.default("PENDING"),
  createdAt: z.coerce.date(),
});

// ─── Invoice ───

export const invoiceSchema = z.object({
  id: z.string().uuid(),
  orderId: z.string().uuid(),
  outletId: z.string().uuid(),
  invoiceNumber: z.string(),
  receiptStatus: receiptStatusEnum.default("ORIGINAL"),
  subtotal: z.number(),
  discountAmount: z.number().default(0),
  cgstRate: z.number().default(2.5),
  cgstAmount: z.number().default(0),
  sgstRate: z.number().default(2.5),
  sgstAmount: z.number().default(0),
  totalQuantity: z.number().int().default(0),
  totalAmount: z.number(),
  paymentMode: paymentModeEnum,
  paymentSubMethod: paymentSubMethodEnum.optional(),
  /** Split payment breakdown — populated when paymentMode is SPLIT */
  paymentSplits: z.array(paymentSplitEntrySchema).default([]),
  isPaid: z.boolean().default(false),
  createdAt: z.coerce.date(),
});

// ─── Dining Table ───

export const tableStatusEnum = z.enum([
  "AVAILABLE",
  "OCCUPIED",
  "RESERVED",
  "CLEANING",
]);

export const tableShapeEnum = z.enum(["SQUARE", "ROUND"]);

/** Floor-plan bounds, in grid cells. Shared by the ERP editor, POS and Captain. */
export const FLOOR_PLAN_MAX_CELLS = 60;
export const TABLE_MAX_SPAN_CELLS = 8;

const gridPos = z.number().int().min(0).max(FLOOR_PLAN_MAX_CELLS - 1);
const gridSpan = z.number().int().min(1).max(TABLE_MAX_SPAN_CELLS);

export const diningTableSchema = z.object({
  id: z.string().uuid(),
  outletId: z.string().uuid(),
  name: z.string().min(1),
  capacity: z.number().int().positive(),
  status: tableStatusEnum.default("AVAILABLE"),
  section: z.string().optional(),
  sortOrder: z.number().int().default(0),
  posX: gridPos.nullable().optional(),
  posY: gridPos.nullable().optional(),
  width: gridSpan.default(2),
  height: gridSpan.default(2),
  shape: tableShapeEnum.default("SQUARE"),
});

/** One table's placement on the floor plan. A null position means "auto-place". */
export const tableLayoutSchema = z.object({
  id: z.string().uuid(),
  posX: gridPos.nullable(),
  posY: gridPos.nullable(),
  width: gridSpan,
  height: gridSpan,
  shape: tableShapeEnum,
});

/** Saves the whole floor plan of an outlet in one request. */
export const saveTableLayoutSchema = z.object({
  outletId: z.string().uuid(),
  tables: z.array(tableLayoutSchema).max(500),
});

export const reservationStatusEnum = z.enum(["ACTIVE", "COMPLETED", "CANCELLED"]);

export const tableReservationSchema = z.object({
  id: z.string().uuid(),
  outletId: z.string().uuid(),
  tableId: z.string().uuid(),
  customerName: z.string().optional().nullable(),
  reservationTime: z.coerce.date(),
  durationMins: z.number().int().positive().default(60),
  status: reservationStatusEnum.default("ACTIVE"),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

// ─── Auth / User ───

export const userRoleEnum = z.enum([
  "SUPER_ADMIN",
  "OWNER",
  "MANAGER",
  "CASHIER",
  "WAITER",
  "CHEF",
]);

export const userSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  outletId: z.string().uuid().optional(),
  name: z.string().min(1).max(255),
  email: z.string().email().optional(),
  phone: z.string().optional(),
  pin: z.string().length(4).optional(),
  role: userRoleEnum,
  isActive: z.boolean().default(true),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

// ─── Customer ───

export const customerSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  name: z.string().min(1).max(255),
  phone: z.string(),
  email: z.string().email().optional(),
  notes: z.string().optional(),
  loyaltyPoints: z.number().int().default(0),
  totalVisits: z.number().int().default(0),
  totalSpend: z.number().default(0),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

// ═══════════════════════════════════════════════
// ─── API Operation Schemas (Create / Update / Query) ───
// ═══════════════════════════════════════════════

// ─── Auth Schemas ───

export const loginRequestSchema = z.object({
  email: z.string().email("Invalid email address"),
  password: z.string().min(6, "Password must be at least 6 characters"),
});

export const registerRequestSchema = z.object({
  // Organization details
  organizationName: nameText(),
  organizationSlug: z
    .string()
    .min(1)
    .max(100)
    .regex(
      /^[a-z0-9-]+$/,
      "Slug must be lowercase alphanumeric with hyphens only"
    ),
  gstNumber: z.string().max(20).optional(),
  // Owner user details
  name: nameText(),
  email: z.string().email("Invalid email address"),
  password: z.string().min(6, "Password must be at least 6 characters"),
  phone: z.string().max(20).optional(),
});

export const authResponseSchema = z.object({
  token: z.string(),
  user: userSchema.omit({ pin: true }),
});

// ─── Pagination & Query ───

export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000_000).default(1),
  limit: z.coerce.number().int().min(1).max(500).default(20),
  sortBy: z.string().optional(),
  order: z.enum(["asc", "desc"]).default("desc"),
});

// ─── Create Schemas ───

export const createOrganizationSchema = z.object({
  name: z.string().min(1).max(255),
  slug: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9-]+$/, "Slug must be lowercase alphanumeric with hyphens only"),
  gstNumber: z.string().max(20).optional(),
});

export const createFranchiseSchema = z.object({
  name: nameText(),
});

/** 1–8 capital letters / digits, e.g. "AND" or "B2" */
export const billPrefixSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{1,8}$/, "Bill prefix must be 1–8 letters or digits");

/** Empty means "not given" (forms send "") */
const optionalBillPrefixSchema = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  billPrefixSchema.optional()
);

/** Printed on every bill, so a typing mistake must not get through */
const fssaiText = z.string().trim().regex(/^(\d{14})?$/, "The FSSAI number has 14 digits");

export const createOutletSchema = z.object({
  franchiseId: z.string().uuid("Invalid franchise ID"),
  name: nameText(),
  address: z.string().trim().min(1, "Address is required").max(1000),
  phone: z.string().max(20).optional(),
  gstNumber: z.string().max(20).optional(),
  fssaiLicenseNo: fssaiText.optional(),
  greetingMessage: z.string().max(255).optional(),
  logoImagePath: z.string().optional(),
  billPrefix: optionalBillPrefixSchema,
  /** Start the new branch with a copy of this branch's menu and add-ons */
  copyMenuFromOutletId: z.string().uuid("Invalid outlet ID").optional(),
});

export const createUserSchema = z.object({
  outletId: z.string().uuid("Invalid outlet ID").optional(),
  name: nameText(),
  email: z.string().email("Invalid email address").optional(),
  phone: z.string().max(20).optional(),
  password: z.string().min(6).optional(),
  pin: z
    .string()
    .length(4, "PIN must be exactly 4 digits")
    .regex(/^\d{4}$/, "PIN must be 4 digits")
    .optional(),
  role: userRoleEnum,
});

export const createMenuCategorySchema = z.object({
  outletId: z.string().uuid("Invalid outlet ID"),
  name: nameText(),
  sortOrder: sortNumber.default(0),
});

export const createMenuItemSchema = z.object({
  categoryId: z.string().uuid("Invalid category ID"),
  outletId: z.string().uuid("Invalid outlet ID"),
  name: nameText(),
  description: z.string().nullable().optional(),
  variants: variantsJson.nullable().optional(),
  price: z.number().positive("Price must be positive").max(MAX_MONEY),
  gstRate: z.enum(["0", "5", "12", "18", "28"]).default("5"),
  isVeg: z.boolean().default(true),
  isAvailable: z.boolean().default(true),
  sortOrder: sortNumber.default(0),
});

/** What the POS and the Captain app call the tables that are in no section. */
export const MAIN_AREA = "Main Area";

/** The section to store for what someone typed; null for the Main Area, which is stored without a name. */
export function tableSection(typed: string | null | undefined): string | null {
  const name = typed?.trim().replace(/\s+/g, " ") ?? "";
  // "DEFAULT" is how the apps mark the Main Area; "Unsectioned" is what the ERP used to call it
  return ["", "main area", "default", "unsectioned"].includes(name.toLowerCase()) ? null : name;
}

const sectionText = z.string().max(100).transform(tableSection);

/** Renames a section of the floor plan, or (`to` = null) puts its tables in the Main Area. */
export const renameTableSectionSchema = z.object({
  outletId: z.string().uuid("Invalid outlet ID"),
  /** As stored; null for the Main Area */
  from: z.string().max(100).nullable(),
  to: sectionText.nullable(),
});

export const createDiningTableSchema = z.object({
  outletId: z.string().uuid("Invalid outlet ID"),
  name: nameText(50),
  capacity: z.number().int().positive("Capacity must be positive").max(1000),
  section: sectionText.nullable().optional(),
  sortOrder: sortNumber.default(0),
  width: gridSpan.optional(),
  height: gridSpan.optional(),
  shape: tableShapeEnum.optional(),
});

export const createCustomerSchema = z.object({
  name: nameText(),
  phone: z.string().trim().min(1).max(20),
  email: z.string().email().max(255).optional(),
  notes: z.string().optional(),
});

export const createTableReservationSchema = z.object({
  tableId: z.string().uuid("Invalid table ID"),
  customerName: z.string().optional().nullable(),
  reservationTime: z.coerce.date(),
  durationMins: z.number().int().positive().default(60),
});

// ─── Update Schemas ───

export const updateOrganizationSchema = z.object({
  name: nameText().optional(),
  gstNumber: z.string().max(20).optional().nullable(),
  timezone: timeZoneName.optional(),
  currency: z.string().max(10).optional(),
  notificationSettings: z.string().optional().nullable(),
  billingSettings: z.string().optional().nullable(),
});

export const updateFranchiseSchema = z.object({
  name: nameText().optional(),
});

export const updateOutletSchema = z.object({
  name: nameText().optional(),
  address: z.string().trim().min(1).max(1000).optional(),
  phone: z.string().max(20).optional().nullable(),
  gstNumber: z.string().max(20).optional().nullable(),
  fssaiLicenseNo: fssaiText.optional().nullable(),
  greetingMessage: z.string().max(255).optional().nullable(),
  logoImagePath: z.string().optional().nullable(),
  isActive: z.boolean().optional(),
  /** Owner only */
  requireDeletionApproval: z.boolean().optional(),
  billPrefix: optionalBillPrefixSchema,
});

export const updateUserSchema = z.object({
  outletId: z.string().uuid().optional().nullable(),
  name: nameText().optional(),
  email: z.string().email().max(255).optional().nullable(),
  phone: z.string().max(20).optional().nullable(),
  password: z.string().min(6).optional(),
  pin: z
    .string()
    .length(4)
    .regex(/^\d{4}$/)
    .optional()
    .nullable(),
  role: userRoleEnum.optional(),
  isActive: z.boolean().optional(),
});

export const updateMenuCategorySchema = z.object({
  name: nameText().optional(),
  sortOrder: sortNumber.optional(),
  isActive: z.boolean().optional(),
});

export const updateMenuItemSchema = z.object({
  categoryId: z.string().uuid().optional(),
  name: nameText().optional(),
  description: z.string().optional().nullable(),
  variants: variantsJson.optional().nullable(),
  price: z.number().positive().max(MAX_MONEY).optional(),
  gstRate: z.enum(["0", "5", "12", "18", "28"]).optional(),
  isVeg: z.boolean().optional(),
  isAvailable: z.boolean().optional(),
  sortOrder: sortNumber.optional(),
});

// ─── Menu Add-ons ───

export const addOnOptionInputSchema = z.object({
  /** Present when editing an existing option; omitted for a new one */
  id: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(255),
  price: z.number().nonnegative().max(100000),
  /** Size-specific prices keyed by variant name, e.g. { '8"': 50, '12"': 100 } */
  variantPrices: z.record(z.string().min(1).max(100), z.number().nonnegative().max(100000)).nullable().optional(),
  maxQty: z.number().int().min(1).max(20).default(1),
  isAvailable: z.boolean().default(true),
  sortOrder: z.number().int().default(0),
});

export const createAddOnGroupSchema = z.object({
  outletId: z.string().uuid("Invalid outlet ID"),
  name: z.string().trim().min(1).max(255),
  categoryIds: z.array(z.string().uuid()).max(200).default([]),
  menuItemIds: z.array(z.string().uuid()).max(1000).default([]),
  /** Sizes the group is offered on (variant names, e.g. '8"'); empty = every size */
  variantNames: z.array(z.string().trim().min(1).max(100)).max(20).default([]),
  /** Most add-ons a guest can pick from this group for one item; null = no limit */
  maxSelections: z.number().int().min(1).max(50).nullable().default(null),
  sortOrder: z.number().int().default(0),
  isActive: z.boolean().default(true),
  options: z.array(addOnOptionInputSchema).max(200).default([]),
});

/** `options`, when sent, is the complete list: options left out are removed. */
export const updateAddOnGroupSchema = createAddOnGroupSchema.omit({ outletId: true }).partial();

export const updateDiningTableSchema = z.object({
  name: nameText(50).optional(),
  capacity: z.number().int().positive().max(1000).optional(),
  section: sectionText.nullable().optional(),
  sortOrder: sortNumber.optional(),
  width: gridSpan.optional(),
  height: gridSpan.optional(),
  shape: tableShapeEnum.optional(),
});

export const updateTableStatusSchema = z.object({
  status: tableStatusEnum,
});

export const updateCustomerSchema = z.object({
  name: nameText().optional(),
  phone: z.string().trim().min(1).max(20).optional(),
  email: z.string().email().max(255).optional().nullable(),
  notes: z.string().optional().nullable(),
});

export const updateTableReservationSchema = z.object({
  customerName: z.string().optional().nullable(),
  reservationTime: z.coerce.date().optional(),
  durationMins: z.number().int().positive().optional(),
  status: reservationStatusEnum.optional(),
});


// ─── Query / Filter Schemas ───

export const listMenuItemsQuerySchema = paginationSchema.extend({
  outletId: z.string().uuid("outletId is required"),
  categoryId: z.string().uuid().optional(),
  isVeg: queryFlag,
  isAvailable: queryFlag,
  search: z.string().optional(),
});

export const listMenuCategoriesQuerySchema = z.object({
  outletId: z.string().uuid("outletId is required"),
});

export const listTablesQuerySchema = z.object({
  outletId: z.string().uuid("outletId is required"),
  status: tableStatusEnum.optional(),
});

export const listUsersQuerySchema = paginationSchema.extend({
  outletId: z.string().uuid().optional(),
  role: userRoleEnum.optional(),
  isActive: queryFlag,
});

export const listOutletsQuerySchema = paginationSchema.extend({
  franchiseId: z.string().uuid().optional(),
  isActive: queryFlag,
  // Branch pickers ask for "all my branches": a chain must not lose the 21st
  limit: z.coerce.number().int().min(1).max(500).default(500),
});

export const listCustomersQuerySchema = paginationSchema.extend({
  search: z.string().optional(),
});

// ─── Standard API Response Wrappers ───

export function apiResponseSchema<T extends z.ZodTypeAny>(dataSchema: T) {
  return z.object({
    success: z.boolean(),
    data: dataSchema,
    message: z.string().optional(),
  });
}

export function paginatedResponseSchema<T extends z.ZodTypeAny>(
  itemSchema: T
) {
  return z.object({
    success: z.boolean(),
    data: z.array(itemSchema),
    pagination: z.object({
      page: z.number(),
      limit: z.number(),
      total: z.number(),
      totalPages: z.number(),
    }),
    message: z.string().optional(),
  });
}

// ─── Type Exports ───

export type Organization = z.infer<typeof organizationSchema>;
export type Franchise = z.infer<typeof franchiseSchema>;
export type Outlet = z.infer<typeof outletSchema>;
export type MenuCategory = z.infer<typeof menuCategorySchema>;
export type MenuItem = z.infer<typeof menuItemSchema>;
export type OrderItemAddOn = z.infer<typeof orderItemAddOnSchema>;
export type OrderItem = z.infer<typeof orderItemSchema>;
export type Order = z.infer<typeof orderSchema>;
export type KOT = z.infer<typeof kotSchema>;
export type Invoice = z.infer<typeof invoiceSchema>;
export type DiningTable = z.infer<typeof diningTableSchema>;
export type TableShape = z.infer<typeof tableShapeEnum>;
export type TableLayout = z.infer<typeof tableLayoutSchema>;
export type SaveTableLayout = z.infer<typeof saveTableLayoutSchema>;
export type User = z.infer<typeof userSchema>;
export type Customer = z.infer<typeof customerSchema>;
export type TableReservation = z.infer<typeof tableReservationSchema>;
export type OrderType = z.infer<typeof orderTypeEnum>;
export type OrderStatus = z.infer<typeof orderStatusEnum>;
export type PaymentMode = z.infer<typeof paymentModeEnum>;
export type PaymentSubMethod = z.infer<typeof paymentSubMethodEnum>;
export type ReceiptStatus = z.infer<typeof receiptStatusEnum>;
export type PaymentSplitEntry = z.infer<typeof paymentSplitEntrySchema>;
export type KOTStatus = z.infer<typeof kotStatusEnum>;
export type TableStatus = z.infer<typeof tableStatusEnum>;
export type ReservationStatus = z.infer<typeof reservationStatusEnum>;
export type UserRole = z.infer<typeof userRoleEnum>;

// API Operation Types
export type LoginRequest = z.infer<typeof loginRequestSchema>;
export type RegisterRequest = z.infer<typeof registerRequestSchema>;
export type AuthResponse = z.infer<typeof authResponseSchema>;
export type Pagination = z.infer<typeof paginationSchema>;
export type CreateOrganization = z.infer<typeof createOrganizationSchema>;
export type CreateFranchise = z.infer<typeof createFranchiseSchema>;
export type CreateOutlet = z.infer<typeof createOutletSchema>;
export type CreateUser = z.infer<typeof createUserSchema>;
export type CreateMenuCategory = z.infer<typeof createMenuCategorySchema>;
export type CreateMenuItem = z.infer<typeof createMenuItemSchema>;
export type CreateDiningTable = z.infer<typeof createDiningTableSchema>;
export type CreateTableReservation = z.infer<typeof createTableReservationSchema>;
export type CreateCustomer = z.infer<typeof createCustomerSchema>;
export type UpdateOrganization = z.infer<typeof updateOrganizationSchema>;
export type UpdateFranchise = z.infer<typeof updateFranchiseSchema>;
export type UpdateOutlet = z.infer<typeof updateOutletSchema>;
export type UpdateUser = z.infer<typeof updateUserSchema>;
export type UpdateMenuCategory = z.infer<typeof updateMenuCategorySchema>;
export type UpdateMenuItem = z.infer<typeof updateMenuItemSchema>;
export type UpdateDiningTable = z.infer<typeof updateDiningTableSchema>;
export type AddOnOptionInput = z.infer<typeof addOnOptionInputSchema>;
export type CreateAddOnGroup = z.infer<typeof createAddOnGroupSchema>;
export type UpdateAddOnGroup = z.infer<typeof updateAddOnGroupSchema>;
export type UpdateTableStatus = z.infer<typeof updateTableStatusSchema>;
export type UpdateTableReservation = z.infer<typeof updateTableReservationSchema>;
export type UpdateCustomer = z.infer<typeof updateCustomerSchema>;

// ─── Inventory ───

export const inventoryItemSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  name: z.string().min(1).max(255),
  unit: z.string().max(50),
  /** Stock at the requested branch, or the total of all branches */
  currentStock: z.number().default(0),
  minimumStock: z.number().default(0),
  costPerUnit: z.number().default(0),
  expiryDate: z.coerce.date().nullable().optional(),
  /** Set when the list was asked for all branches */
  byOutlet: z
    .array(z.object({ outletId: z.string().uuid(), outletName: z.string(), currentStock: z.number(), minimumStock: z.number() }))
    .optional(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export const createInventoryItemSchema = z.object({
  /** Branch that receives the opening stock (required when currentStock > 0) */
  outletId: z.preprocess((v) => (v === "" ? undefined : v), z.string().uuid().optional()),
  name: nameText(),
  unit: z.string().trim().min(1).max(50),
  currentStock: z.number().min(0, "Stock cannot be negative").max(MAX_QUANTITY).default(0),
  minimumStock: z.number().min(0, "Stock cannot be negative").max(MAX_QUANTITY).default(0),
  costPerUnit: z.number().min(0, "Cost cannot be negative").max(MAX_MONEY).default(0),
  expiryDate: moment.nullable().optional(),
});

export const updateInventoryItemSchema = z.object({
  /** Branch whose stock / minimum is being changed (required for those fields) */
  outletId: z.preprocess((v) => (v === "" ? undefined : v), z.string().uuid().optional()),
  name: nameText().optional(),
  unit: z.string().trim().min(1).max(50).optional(),
  currentStock: z.number().min(0, "Stock cannot be negative").max(MAX_QUANTITY).optional(),
  minimumStock: z.number().min(0, "Stock cannot be negative").max(MAX_QUANTITY).optional(),
  costPerUnit: z.number().min(0, "Cost cannot be negative").max(MAX_MONEY).optional(),
  expiryDate: moment.nullable().optional(),
});

export const listInventoryQuerySchema = paginationSchema.extend({
  search: z.string().optional(),
  /** A branch id, or "all" / absent for every branch */
  outletId: z.string().optional(),
});

export const stockTransferSchema = z
  .object({
    fromOutletId: z.string().uuid(),
    toOutletId: z.string().uuid(),
    inventoryItemId: z.string().uuid(),
    quantity: z.number().min(0.001, "Quantity must be at least 0.001").max(MAX_QUANTITY),
    notes: z.string().max(500).optional(),
  })
  .refine((v) => v.fromOutletId !== v.toOutletId, { message: "Pick two different branches", path: ["toOutletId"] });

export type StockTransfer = z.infer<typeof stockTransferSchema>;

export type InventoryItem = z.infer<typeof inventoryItemSchema>;
export type CreateInventoryItem = z.infer<typeof createInventoryItemSchema>;
export type UpdateInventoryItem = z.infer<typeof updateInventoryItemSchema>;

// ─── Recipes ───

export const recipeIngredientSchema = z.object({
  id: z.string().uuid(),
  recipeId: z.string().uuid(),
  inventoryItemId: z.string().uuid(),
  inventoryItemName: z.string().optional(),
  quantity: z.number().positive(),
  unit: z.string(),
});

export const recipeSchema = z.object({
  id: z.string().uuid(),
  menuItemId: z.string().uuid(),
  menuItemName: z.string().optional(),
  createdAt: z.coerce.date(),
  ingredients: z.array(recipeIngredientSchema).default([]),
});

export const createRecipeSchema = z.object({
  menuItemId: z.string().uuid(),
  ingredients: z.array(
    z.object({
      inventoryItemId: z.string().uuid(),
      quantity: z.number().min(0.001).max(MAX_QUANTITY),
      unit: z.string().trim().min(1).max(50),
    })
  ).min(1, "At least one ingredient is required"),
});

export type RecipeIngredient = z.infer<typeof recipeIngredientSchema>;
export type Recipe = z.infer<typeof recipeSchema>;
export type CreateRecipe = z.infer<typeof createRecipeSchema>;

// ─── Stock Transactions ───

export const stockTransactionTypeEnum = z.enum([
  "ORDER_DEDUCTION",
  "MANUAL_ADD",
  "MANUAL_REMOVE",
  "PURCHASE_ORDER",
  "ADJUSTMENT",
]);

export const stockTransactionSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  outletId: z.string().uuid().nullable().optional(),
  outletName: z.string().nullable().optional(),
  inventoryItemId: z.string().uuid(),
  inventoryItemName: z.string().optional(),
  orderId: z.string().uuid().optional().nullable(),
  type: stockTransactionTypeEnum,
  quantityChange: z.number(),
  balanceAfter: z.number(),
  notes: z.string().optional().nullable(),
  createdAt: z.coerce.date(),
});

export const listStockTransactionsQuerySchema = paginationSchema.extend({
  inventoryItemId: z.string().uuid().optional(),
  outletId: z.string().optional(),
  type: stockTransactionTypeEnum.optional(),
});

export type StockTransaction = z.infer<typeof stockTransactionSchema>;
export type StockTransactionType = z.infer<typeof stockTransactionTypeEnum>;

// ─── Orders ───

/** An add-on on an order typed in the ERP: it can never lower the bill */
const orderItemAddOnInputSchema = orderItemAddOnSchema.extend({
  name: nameText(),
  quantity: z.number().int().positive().max(1000).default(1),
  unitPrice: z.number().min(0, "Price cannot be negative").max(MAX_MONEY).default(0),
});

export const createOrderSchema = z.object({
  outletId: z.string().uuid(),
  tableId: z.string().uuid().optional(),
  orderType: orderTypeEnum.default("DINE_IN"),
  status: orderStatusEnum.default("DRAFT"),
  items: z.array(z.object({
    menuItemId: z.string().uuid(),
    quantity: z.number().int().positive().max(10_000),
    variantName: z.string().max(255).optional(),
    notes: z.string().max(2000).optional(),
    modifiers: z.array(z.string().max(500)).max(50).default([]),
    addOns: z.array(orderItemAddOnInputSchema).max(50).default([]),
  })).default([]),
  paymentMode: paymentModeEnum.optional(),
  paymentSubMethod: paymentSubMethodEnum.optional(),
  paymentSplits: z.array(paymentSplitEntrySchema).default([]),
  customerId: z.string().uuid().optional(),
  customerName: z.string().max(255).optional(),
  waiterId: z.string().uuid().optional(),
  cashierId: z.string().uuid().optional(),
  cashierName: z.string().optional(),
  tokenNumbers: z.array(z.number().int()).default([]),
  notes: z.string().optional(),
});

export const updateOrderSchema = z.object({
  tableId: z.string().uuid().optional().nullable(),
  orderType: orderTypeEnum.optional(),
  status: orderStatusEnum.optional(),
  items: z.array(z.object({
    menuItemId: z.string().uuid(),
    quantity: z.number().int().positive().max(10_000),
    variantName: z.string().max(255).optional(),
    notes: z.string().max(2000).optional(),
    modifiers: z.array(z.string().max(500)).max(50).default([]),
    addOns: z.array(orderItemAddOnInputSchema).max(50).default([]),
  })).optional(),
  paymentMode: paymentModeEnum.optional().nullable(),
  paymentSubMethod: paymentSubMethodEnum.optional().nullable(),
  paymentSplits: z.array(paymentSplitEntrySchema).optional(),
  customerId: z.string().uuid().optional().nullable(),
  customerName: z.string().max(255).optional().nullable(),
  waiterId: z.string().uuid().optional().nullable(),
  cashierId: z.string().uuid().optional().nullable(),
  cashierName: z.string().optional().nullable(),
  tokenNumbers: z.array(z.number().int()).optional(),
  notes: z.string().optional().nullable(),
});

export const listOrdersQuerySchema = paginationSchema.extend({
  outletId: z.string().optional(),
  status: orderStatusEnum.optional(),
  search: z.string().optional(),
});

// ─── Enhanced Order History (Phase 1 — Analytics & Bill Reprinting) ───

export const orderHistoryQuerySchema = paginationSchema.extend({
  outletId: z.string().optional(),
  startDate: calendarDay.optional(),
  endDate: calendarDay.optional(),
  status: orderStatusEnum.optional(),
  paymentMode: paymentModeEnum.optional(),
  orderMode: orderTypeEnum.optional(),
  search: z.string().optional(),
  minAmount: z.coerce.number().finite().optional(),
  maxAmount: z.coerce.number().finite().optional(),
  sortBy: z.enum(["date", "amount", "orderNumber"]).default("date"),
  order: z.enum(["asc", "desc"]).default("desc"),
});

export const invoiceDetailSchema = z.object({
  invoice: invoiceSchema,
  order: orderSchema,
  outlet: z.object({
    id: z.string().uuid(),
    name: z.string(),
    address: z.string(),
    phone: z.string().optional(),
    gstNumber: z.string().optional(),
    fssaiLicenseNo: z.string().optional(),
  }),
  organization: z.object({
    id: z.string().uuid(),
    name: z.string(),
    gstNumber: z.string().optional(),
  }),
});

export type OrderHistoryQuery = z.infer<typeof orderHistoryQuerySchema>;
export type InvoiceDetail = z.infer<typeof invoiceDetailSchema>;

export type CreateOrder = z.infer<typeof createOrderSchema>;
export type UpdateOrder = z.infer<typeof updateOrderSchema>;

// ─── Integration (Zomato) ───

export const integrationProviderEnum = z.enum([
  "ZOMATO",
  "SWIGGY",
  "RAZORPAY",
]);

export const integrationConfigSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  outletId: z.string().uuid(),
  provider: integrationProviderEnum,
  apiKey: z.string().optional(),
  apiSecret: z.string().optional(),
  webhookSecret: z.string().optional(),
  restaurantId: z.string().optional(),
  isActive: z.boolean().default(false),
  config: z.string().optional(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export const createIntegrationConfigSchema = z.object({
  outletId: z.string().uuid("Invalid outlet ID"),
  provider: integrationProviderEnum,
  apiKey: z.string().optional(),
  apiSecret: z.string().optional(),
  webhookSecret: z.string().optional(),
  restaurantId: z.string().max(100).optional(),
  isActive: z.boolean().default(false),
  config: z.string().optional(),
});

export const updateIntegrationConfigSchema = z.object({
  apiKey: z.string().optional().nullable(),
  apiSecret: z.string().optional().nullable(),
  webhookSecret: z.string().optional().nullable(),
  restaurantId: z.string().max(100).optional().nullable(),
  isActive: z.boolean().optional(),
  config: z.string().optional().nullable(),
});

export const listIntegrationConfigsQuerySchema = z.object({
  outletId: z.string().uuid().optional(),
  provider: integrationProviderEnum.optional(),
});

// Zomato Webhook Payload — models a typical Zomato order push
export const zomatoWebhookOrderSchema = z.object({
  order_id: z.union([z.string(), z.number()]).transform((v) => String(v).trim()).pipe(z.string().min(1)),
  restaurant_id: z.union([z.string(), z.number()]).transform(String).pipe(z.string().min(1)),
  status: z.string(),
  customer: z.object({
    name: z.string().optional(),
    phone: z.string().optional(),
    address: z.string().optional(),
  }).optional(),
  items: z.array(z.object({
    /** The aggregator's own item id — matched against the outlet's menu mappings */
    item_id: z.union([z.string(), z.number()]).transform(String).optional(),
    name: z.string(),
    quantity: z.number().int().positive(),
    price: z.number().nonnegative(),
    instructions: z.string().optional(),
  })),
  subtotal: z.number().nonnegative(),
  total: z.number().nonnegative(),
  commission: z.number().optional(),
});

export type IntegrationConfig = z.infer<typeof integrationConfigSchema>;
export type CreateIntegrationConfig = z.infer<typeof createIntegrationConfigSchema>;
export type UpdateIntegrationConfig = z.infer<typeof updateIntegrationConfigSchema>;
export type IntegrationProvider = z.infer<typeof integrationProviderEnum>;
export type ZomatoWebhookOrder = z.infer<typeof zomatoWebhookOrderSchema>;

// ─── Online Orders ───

export const onlineOrderStatusEnum = z.enum([
  "RECEIVED",
  "ACCEPTED",
  "PREPARING",
  "READY_FOR_PICKUP",
  "PICKED_UP",
  "DELIVERED",
  "CANCELLED",
  "REJECTED",
]);

export const onlineOrderSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  outletId: z.string().uuid(),
  orderId: z.string().uuid().optional(),
  provider: integrationProviderEnum,
  externalOrderId: z.string(),
  status: onlineOrderStatusEnum.default("RECEIVED"),
  customerName: z.string().optional(),
  customerPhone: z.string().optional(),
  deliveryAddress: z.string().optional(),
  subtotal: z.number().default(0),
  totalAmount: z.number().default(0),
  commissionAmount: z.number().default(0),
  receivedAt: z.coerce.date(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export const listOnlineOrdersQuerySchema = paginationSchema.extend({
  outletId: z.string().uuid("outletId is required"),
  provider: integrationProviderEnum.optional(),
  status: onlineOrderStatusEnum.optional(),
});

export const updateOnlineOrderStatusSchema = z.object({
  status: onlineOrderStatusEnum,
});

export type OnlineOrder = z.infer<typeof onlineOrderSchema>;
export type OnlineOrderStatus = z.infer<typeof onlineOrderStatusEnum>;

// ─── CRM: Feedback ───

export const feedbackSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  customerId: z.string().uuid().optional(),
  orderId: z.string().uuid().optional(),
  outletId: z.string().uuid().optional(),
  rating: z.number().int().min(1).max(5),
  comment: z.string().optional(),
  source: z.string().default("IN_APP"),
  createdAt: z.coerce.date(),
});

export const createFeedbackSchema = z.object({
  customerId: z.string().uuid().optional(),
  orderId: z.string().uuid().optional(),
  outletId: z.string().uuid().optional(),
  rating: z.number().int().min(1, "Rating must be 1-5").max(5, "Rating must be 1-5"),
  comment: z.string().optional(),
  source: z.enum(["IN_APP", "WHATSAPP", "SMS"]).default("IN_APP"),
});

export const listFeedbacksQuerySchema = paginationSchema.extend({
  outletId: z.string().uuid().optional(),
  customerId: z.string().uuid().optional(),
  minRating: z.coerce.number().int().min(1).max(5).optional(),
});

export type Feedback = z.infer<typeof feedbackSchema>;
export type CreateFeedback = z.infer<typeof createFeedbackSchema>;

// ─── CRM: Coupons ───

export const couponTypeEnum = z.enum(["PERCENTAGE", "FLAT"]);

export const couponSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  code: z.string(),
  description: z.string().optional(),
  type: couponTypeEnum,
  value: z.number().positive(),
  minOrderAmount: z.number().optional(),
  maxDiscountAmount: z.number().optional(),
  usageLimit: z.number().int().optional(),
  usedCount: z.number().int().default(0),
  outletIds: z.string().optional(), // JSON
  validFrom: z.coerce.date(),
  validUntil: z.coerce.date(),
  isActive: z.boolean().default(true),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export const createCouponSchema = z.object({
  code: z.string().trim().min(1).max(50).transform(val => val.toUpperCase()),
  description: z.string().max(1000).optional(),
  type: couponTypeEnum,
  value: z.number().positive("Value must be positive").max(MAX_MONEY),
  minOrderAmount: z.number().min(0).max(MAX_MONEY).optional(),
  maxDiscountAmount: z.number().min(0).max(MAX_MONEY).optional(),
  usageLimit: z.number().int().positive().max(1_000_000_000).optional(),
  outletIds: z.array(z.string().uuid()).optional(),
  validFrom: moment,
  validUntil: moment,
  isActive: z.boolean().default(true),
});

export const updateCouponSchema = z.object({
  description: z.string().optional().nullable(),
  value: z.number().positive().max(MAX_MONEY).optional(),
  minOrderAmount: z.number().min(0).max(MAX_MONEY).optional().nullable(),
  maxDiscountAmount: z.number().min(0).max(MAX_MONEY).optional().nullable(),
  usageLimit: z.number().int().positive().max(1_000_000_000).optional().nullable(),
  outletIds: z.array(z.string().uuid()).optional(),
  validFrom: moment.optional(),
  validUntil: moment.optional(),
  isActive: z.boolean().optional(),
});

export const validateCouponSchema = z.object({
  code: z.string().trim().min(1).max(50).transform(val => val.toUpperCase()),
  outletId: z.string().uuid(),
  orderAmount: z.number().positive().max(MAX_MONEY),
});

export const listCouponsQuerySchema = paginationSchema.extend({
  isActive: queryFlag,
  search: z.string().optional(),
});

export type Coupon = z.infer<typeof couponSchema>;
export type CreateCoupon = z.infer<typeof createCouponSchema>;
export type UpdateCoupon = z.infer<typeof updateCouponSchema>;
export type ValidateCoupon = z.infer<typeof validateCouponSchema>;
export type CouponType = z.infer<typeof couponTypeEnum>;

// ─── CRM: Loyalty ───

export const loyaltyTransactionTypeEnum = z.enum([
  "EARN",
  "REDEEM",
  "ADJUST",
  "EXPIRE",
]);

export const loyaltyTransactionSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  customerId: z.string().uuid(),
  orderId: z.string().uuid().optional(),
  type: loyaltyTransactionTypeEnum,
  points: z.number().int(),
  balanceAfter: z.number().int(),
  description: z.string().optional(),
  createdAt: z.coerce.date(),
});

export const earnLoyaltySchema = z.object({
  customerId: z.string().uuid(),
  orderId: z.string().uuid(),
  orderAmount: z.number().positive().max(MAX_MONEY),
});

export const redeemLoyaltySchema = z.object({
  customerId: z.string().uuid(),
  orderId: z.string().uuid().optional(),
  points: z.number().int().positive("Points must be positive").max(MAX_COUNT * 100),
});

export const adjustLoyaltySchema = z.object({
  customerId: z.string().uuid(),
  points: z.number().int().min(-MAX_COUNT * 100).max(MAX_COUNT * 100), // positive or negative
  description: z.string().min(1, "Adjustment reason is required"),
});

export const listLoyaltyTransactionsQuerySchema = paginationSchema.extend({
  customerId: z.string().uuid("customerId is required"),
  type: loyaltyTransactionTypeEnum.optional(),
});

export type LoyaltyTransaction = z.infer<typeof loyaltyTransactionSchema>;
export type EarnLoyalty = z.infer<typeof earnLoyaltySchema>;
export type RedeemLoyalty = z.infer<typeof redeemLoyaltySchema>;
export type AdjustLoyalty = z.infer<typeof adjustLoyaltySchema>;
export type LoyaltyTransactionType = z.infer<typeof loyaltyTransactionTypeEnum>;

// ─── HR: Shifts ───

export const shiftSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  outletId: z.string().uuid(),
  name: z.string(),
  startTime: z.string(), // HH:mm
  endTime: z.string(), // HH:mm
  isActive: z.boolean().default(true),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export const createShiftSchema = z.object({
  outletId: z.string().uuid("Invalid outlet ID"),
  name: nameText(100),
  startTime: clockTime,
  endTime: clockTime,
  isActive: z.boolean().default(true),
});

export const updateShiftSchema = z.object({
  name: nameText(100).optional(),
  startTime: clockTime.optional(),
  endTime: clockTime.optional(),
  isActive: z.boolean().optional(),
});

export const listShiftsQuerySchema = z.object({
  outletId: z.string().uuid("outletId is required"),
});

export type Shift = z.infer<typeof shiftSchema>;
export type CreateShift = z.infer<typeof createShiftSchema>;
export type UpdateShift = z.infer<typeof updateShiftSchema>;

// ─── HR: Attendance ───

export const attendanceStatusEnum = z.enum([
  "PRESENT",
  "ABSENT",
  "HALF_DAY",
  "LEAVE",
]);

export const attendanceSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  userId: z.string().uuid(),
  outletId: z.string().uuid(),
  shiftId: z.string().uuid().optional(),
  date: z.string(), // YYYY-MM-DD
  status: attendanceStatusEnum.default("PRESENT"),
  clockIn: z.coerce.date().optional(),
  clockOut: z.coerce.date().optional(),
  hoursWorked: z.number().optional(),
  overtimeHours: z.number().default(0),
  notes: z.string().optional(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export const createAttendanceSchema = z.object({
  userId: z.string().uuid(),
  outletId: z.string().uuid(),
  shiftId: z.string().uuid().optional(),
  date: calendarDay,
  status: attendanceStatusEnum.default("PRESENT"),
  clockIn: moment.optional(),
  clockOut: moment.optional(),
  notes: z.string().optional(),
});

export const updateAttendanceSchema = z.object({
  status: attendanceStatusEnum.optional(),
  clockIn: moment.optional().nullable(),
  clockOut: moment.optional().nullable(),
  notes: z.string().optional().nullable(),
});

export const clockInSchema = z.object({
  userId: z.string().uuid(),
  outletId: z.string().uuid(),
  shiftId: z.string().uuid().optional(),
});

export const clockOutSchema = z.object({
  attendanceId: z.string().uuid(),
});

export const listAttendanceQuerySchema = paginationSchema.extend({
  outletId: z.string().uuid("outletId is required"),
  userId: z.string().uuid().optional(),
  date: calendarDay.optional(),
  month: calendarMonth.optional(), // YYYY-MM
  status: attendanceStatusEnum.optional(),
});

export type Attendance = z.infer<typeof attendanceSchema>;
export type CreateAttendance = z.infer<typeof createAttendanceSchema>;
export type UpdateAttendance = z.infer<typeof updateAttendanceSchema>;
export type AttendanceStatus = z.infer<typeof attendanceStatusEnum>;

// ─── HR: Payroll ───

export const payrollStatusEnum = z.enum([
  "DRAFT",
  "CALCULATED",
  "APPROVED",
  "PAID",
]);

export const payrollSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  userId: z.string().uuid(),
  outletId: z.string().uuid(),
  month: z.string(), // "2026-07"
  baseSalary: z.number(),
  daysWorked: z.number().int(),
  totalDays: z.number().int(),
  overtimeHours: z.number().default(0),
  overtimeRate: z.number().default(0),
  deductions: z.number().default(0),
  bonus: z.number().default(0),
  netSalary: z.number(),
  status: payrollStatusEnum.default("DRAFT"),
  paidAt: z.coerce.date().optional(),
  notes: z.string().optional(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export const generatePayrollSchema = z.object({
  outletId: z.string().uuid("Invalid outlet ID"),
  month: calendarMonth,
  userId: z.string().uuid().optional(), // optional: generate for single user
});

export const updatePayrollSchema = z.object({
  baseSalary: z.number().positive().max(MAX_MONEY).optional(),
  deductions: z.number().min(0).max(MAX_MONEY).optional(),
  bonus: z.number().min(0).max(MAX_MONEY).optional(),
  overtimeRate: z.number().min(0).max(MAX_MONEY).optional(),
  status: payrollStatusEnum.optional(),
  notes: z.string().optional().nullable(),
});

export const listPayrollsQuerySchema = paginationSchema.extend({
  outletId: z.string().uuid().optional(),
  userId: z.string().uuid().optional(),
  month: calendarMonth.optional(),
  status: payrollStatusEnum.optional(),
});

export type Payroll = z.infer<typeof payrollSchema>;
export type GeneratePayroll = z.infer<typeof generatePayrollSchema>;
export type UpdatePayroll = z.infer<typeof updatePayrollSchema>;
export type PayrollStatus = z.infer<typeof payrollStatusEnum>;

// ─── Reporting ───

export const salesReportQuerySchema = z.object({
  outletId: z.string().optional(),
  startDate: calendarDay,
  endDate: calendarDay,
  groupBy: z.enum(["day", "week", "month"]).default("day"),
});

export const inventoryReportQuerySchema = z.object({
  /** A branch id, or "all" / absent for every branch */
  outletId: z.string().optional(),
  lowStockOnly: queryFlag.transform((v) => v ?? false),
});

export const profitabilityReportQuerySchema = z.object({
  outletId: z.string().optional(),
  startDate: calendarDay,
  endDate: calendarDay,
});

export type SalesReportQuery = z.infer<typeof salesReportQuerySchema>;
export type InventoryReportQuery = z.infer<typeof inventoryReportQuerySchema>;
export type ProfitabilityReportQuery = z.infer<typeof profitabilityReportQuerySchema>;

// ─── ERP: Vendors & PO ───

export const vendorSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  name: z.string().min(1).max(255),
  contactName: z.string().optional().nullable(),
  phone: z.string().optional().nullable(),
  email: z.string().email().optional().nullable(),
  address: z.string().optional().nullable(),
  gstNumber: z.string().optional().nullable(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export const purchaseOrderStatusEnum = z.enum([
  "DRAFT",
  "SENT",
  "PARTIAL",
  "FULFILLED",
  "CANCELLED",
]);

export const purchaseOrderSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  outletId: z.string().uuid(),
  vendorId: z.string().uuid(),
  poNumber: z.string(),
  status: purchaseOrderStatusEnum.default("DRAFT"),
  totalAmount: z.number().default(0),
  expectedDeliveryDate: z.coerce.date().optional().nullable(),
  notes: z.string().optional().nullable(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export const purchaseOrderItemSchema = z.object({
  id: z.string().uuid(),
  purchaseOrderId: z.string().uuid(),
  inventoryItemId: z.string().uuid(),
  quantity: z.number(),
  unitPrice: z.number(),
  totalPrice: z.number(),
});

export const goodsReceivedNoteSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  outletId: z.string().uuid(),
  purchaseOrderId: z.string().uuid().optional().nullable(),
  grnNumber: z.string(),
  receivedDate: z.coerce.date(),
  notes: z.string().optional().nullable(),
  createdAt: z.coerce.date(),
});

export const grnItemSchema = z.object({
  id: z.string().uuid(),
  grnId: z.string().uuid(),
  inventoryItemId: z.string().uuid(),
  receivedQuantity: z.number(),
  unitPrice: z.number(),
  totalPrice: z.number(),
});

export type Vendor = z.infer<typeof vendorSchema>;
export const createVendorSchema = z.object({
  name: nameText(),
  contactName: z.string().max(255).optional().nullable(),
  phone: z.string().max(20).optional().nullable(),
  email: z.string().email().max(255).optional().nullable(),
  address: z.string().max(1000).optional().nullable(),
  gstNumber: z.string().max(20).optional().nullable(),
});
export const updateVendorSchema = createVendorSchema.partial();
export type CreateVendor = z.infer<typeof createVendorSchema>;
export type UpdateVendor = z.infer<typeof updateVendorSchema>;
export type PurchaseOrder = z.infer<typeof purchaseOrderSchema>;
export type PurchaseOrderItem = z.infer<typeof purchaseOrderItemSchema>;
export type GoodsReceivedNote = z.infer<typeof goodsReceivedNoteSchema>;
export type GRNItem = z.infer<typeof grnItemSchema>;

// ── Procurement requests ──

const procurementLineSchema = z.object({
  inventoryItemId: z.string().uuid(),
  quantity: z.number().min(0.001).max(1_000_000),
  unitPrice: z.number().min(0).max(10_000_000),
});

export const createPurchaseOrderSchema = z.object({
  outletId: z.string().uuid(),
  vendorId: z.string().uuid(),
  expectedDeliveryDate: moment.optional().nullable(),
  notes: z.string().max(2000).optional().nullable(),
  items: z.array(procurementLineSchema).min(1, "Add at least one item").max(200),
});

export const updatePurchaseOrderSchema = z.object({
  vendorId: z.string().uuid().optional(),
  expectedDeliveryDate: moment.optional().nullable(),
  notes: z.string().max(2000).optional().nullable(),
  items: z.array(procurementLineSchema).min(1).max(200).optional(),
});

/** Status changes a person may make. PARTIAL / FULFILLED are set by receiving goods. */
export const updatePurchaseOrderStatusSchema = z.object({
  status: z.enum(["SENT", "CANCELLED"]),
});

export const createGrnSchema = z.object({
  outletId: z.string().uuid(),
  purchaseOrderId: z.string().uuid().optional().nullable(),
  receivedDate: moment.optional(),
  notes: z.string().max(2000).optional().nullable(),
  items: z
    .array(
      z.object({
        inventoryItemId: z.string().uuid(),
        receivedQuantity: z.number().min(0.001).max(1_000_000),
        unitPrice: z.number().min(0).max(10_000_000),
      })
    )
    .min(1, "Add at least one received item")
    .max(200),
});

export const listProcurementQuerySchema = z.object({
  outletId: z.string().optional(),
  status: purchaseOrderStatusEnum.optional(),
  vendorId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).max(10_000_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export type CreatePurchaseOrder = z.infer<typeof createPurchaseOrderSchema>;
export type UpdatePurchaseOrder = z.infer<typeof updatePurchaseOrderSchema>;
export type CreateGrn = z.infer<typeof createGrnSchema>;

/** A purchase order as returned by the API, with its vendor and lines. */
export interface PurchaseOrderDetail extends PurchaseOrder {
  vendorName: string;
  outletName?: string;
  items: (PurchaseOrderItem & { inventoryItemName: string; unit: string; receivedQuantity: number })[];
}

/** A goods-received note as returned by the API, with its lines. */
export interface GrnDetail extends GoodsReceivedNote {
  poNumber?: string | null;
  vendorName?: string | null;
  totalValue: number;
  items: (GRNItem & { inventoryItemName: string; unit: string })[];
}

/** Sync health of one outlet's POS, as shown in the ERP's Edge Sync Monitor. */
export interface OutletSyncStatus {
  outletId: string;
  outletName: string;
  /** ONLINE: heard from recently · DEGRADED: late · OFFLINE: silent · NEVER: never connected */
  status: "ONLINE" | "DEGRADED" | "OFFLINE" | "NEVER";
  lastSeen: string | null;
  secondsSinceLastSeen: number | null;
  latencyMs: number | null;
  /** Events waiting on the POS to reach the cloud, as last reported by the POS */
  pendingUploads: number | null;
  /** Events the cloud kept rejecting, parked on the POS */
  deadUploads: number | null;
  /** ERP edits waiting to be applied by the POS */
  pendingCommands: number;
  posVersion: string | null;
}

// ─── Compliance / Tax Rules ───

export const taxRuleSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  name: z.string(),
  type: z.string(), // "GST", "VAT", "SERVICE_CHARGE"
  percentage: z.number(),
  isCgstSgstSplit: z.boolean().default(false),
  zone: z.string().optional().nullable(),
  isActive: z.boolean().default(true),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export const createTaxRuleSchema = z.object({
  name: nameText(100),
  type: z.enum(["GST", "VAT", "SERVICE_CHARGE"]),
  percentage: z.number().min(0).max(100),
  isCgstSgstSplit: z.boolean().default(false),
  zone: z.string().max(100).optional(),
  isActive: z.boolean().default(true),
});

export type TaxRule = z.infer<typeof taxRuleSchema>;
export type CreateTaxRule = z.infer<typeof createTaxRuleSchema>;

// ─── Role Permissions ───

export const rolePermissionSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  role: userRoleEnum,
  permissions: z.string(), // JSON string
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type RolePermission = z.infer<typeof rolePermissionSchema>;

// ─── Pos Heartbeats ───

export const posHeartbeatSchema = z.object({
  id: z.string().uuid(),
  outletId: z.string().uuid(),
  lastSeen: z.coerce.date(),
  latencyMs: z.number(),
  status: z.string(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type PosHeartbeat = z.infer<typeof posHeartbeatSchema>;

// ─── Kitchen stations ───
export * from "./kds-stations.js";

// ─── Deletion approvals (branch → main branch) ───

export const DELETION_ACTIONS = ["CANCEL_ORDER", "VOID_ITEM", "CANCEL_KOT", "VOID_SETTLED_BILL"] as const;
export type DeletionAction = (typeof DELETION_ACTIONS)[number];

/**
 * PENDING      waiting for the owner
 * APPROVED     owner approved (executionStatus says whether the POS carried it out)
 * REJECTED     owner refused; the order stays as it is
 * UNAUTHORIZED the branch removed it without asking; the cloud kept the sale
 */
export const DELETION_REQUEST_STATUSES = ["PENDING", "APPROVED", "REJECTED", "UNAUTHORIZED"] as const;
export type DeletionRequestStatus = (typeof DELETION_REQUEST_STATUSES)[number];

export const listDeletionRequestsQuerySchema = z.object({
  status: z.enum(DELETION_REQUEST_STATUSES).optional(),
  outletId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).max(10_000_000).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const decideDeletionRequestSchema = z.object({
  note: z.string().trim().max(500).optional(),
});

export interface DeletionRequest {
  id: string;
  outletId: string;
  outletName: string | null;
  orderId: string;
  orderNumber: string;
  action: DeletionAction;
  targetLabel: string | null;
  quantity: number | null;
  amount: number;
  paymentMode: string | null;
  reason: string;
  requestedByName: string | null;
  requestedByRole: string | null;
  requestedAt: string;
  status: DeletionRequestStatus;
  decidedByName: string | null;
  decisionNote: string | null;
  decidedAt: string | null;
  executionStatus: "APPLIED" | "FAILED" | null;
  executionMessage: string | null;
}

export type DecideDeletionRequest = z.infer<typeof decideDeletionRequestSchema>;
