/**
 * Gusto Core Logic — Tax, Cart, Payment & Receipt Calculations
 *
 * This module contains all shared business logic that must remain
 * consistent across POS (local), Cloud API, and Admin Dashboard.
 * NEVER duplicate this logic — import from @gusto/core-logic.
 */

import type {
  ReceiptData,
  ReceiptItem,
  ReceiptAddOn,
  TaxLine,
  PaymentSplitLine,
} from "@gusto/printer";

// ─── GST Tax Engine ───

export type GSTRate = "0" | "5" | "12" | "18" | "28";

export interface TaxBreakdown {
  cgst: number;
  sgst: number;
  totalTax: number;
  taxRate: GSTRate;
}

/**
 * Calculate GST tax split (CGST + SGST) for a given amount.
 * Indian GST is split equally between Central GST and State GST.
 */
export function calculateGST(amount: number, rate: GSTRate): TaxBreakdown {
  const rateNum = Number(rate);
  const halfRate = rateNum / 2;
  const cgst = roundCurrency((amount * halfRate) / 100);
  const sgst = roundCurrency((amount * halfRate) / 100);

  return {
    cgst,
    sgst,
    totalTax: roundCurrency(cgst + sgst),
    taxRate: rate,
  };
}

/**
 * Intra-state supply → CGST + SGST (half each).
 * Inter-state supply → IGST (full rate).
 */
export type GSTSupplyType = "INTRA_STATE" | "INTER_STATE";

export interface GSTSplit {
  taxableAmount: number;
  taxRate: GSTRate;
  supplyType: GSTSupplyType;
  cgst: number;
  sgst: number;
  igst: number;
  totalTax: number;
}

/**
 * Calculate the full GST split (CGST/SGST or IGST) for a taxable amount.
 * Intra-state reuses calculateGST so the two always agree.
 */
export function calculateGSTSplit(
  taxableAmount: number,
  rate: GSTRate,
  supplyType: GSTSupplyType = "INTRA_STATE"
): GSTSplit {
  if (supplyType === "INTER_STATE") {
    const igst = roundCurrency((taxableAmount * Number(rate)) / 100);
    return { taxableAmount: roundCurrency(taxableAmount), taxRate: rate, supplyType, cgst: 0, sgst: 0, igst, totalTax: igst };
  }
  const { cgst, sgst, totalTax } = calculateGST(taxableAmount, rate);
  return { taxableAmount: roundCurrency(taxableAmount), taxRate: rate, supplyType, cgst, sgst, igst: 0, totalTax };
}

/** Two-digit GST state code from a GSTIN (e.g. "27AAAAA0000A1Z5" → "27"), or null if malformed. */
export function getStateCodeFromGSTIN(gstin?: string | null): string | null {
  const code = gstin?.trim().slice(0, 2);
  return code && /^\d{2}$/.test(code) ? code : null;
}

/**
 * Determine supply type from supplier and place-of-supply state codes.
 * Unknown place of supply defaults to intra-state (restaurant service is
 * supplied at the outlet's location).
 */
export function resolveGSTSupplyType(
  supplierStateCode: string | null,
  placeOfSupplyStateCode?: string | null
): GSTSupplyType {
  if (!supplierStateCode || !placeOfSupplyStateCode) return "INTRA_STATE";
  return supplierStateCode === placeOfSupplyStateCode ? "INTRA_STATE" : "INTER_STATE";
}

export * from "./standard-addons.js";
export * from "./combos.js";
export * from "./floor-plan.js";
export * from "./features.js";

// ─── Menu Add-ons ───

/**
 * An add-on offered on a menu item, as served by the POS local server on each
 * item (`GET /api/menu/items` → `addOns`). Managed in the Cloud ERP.
 */
export interface MenuAddOn {
  id: string;
  groupId: string;
  groupName: string;
  name: string;
  /** Price for items without sizes, or sizes not listed in `variantPrices` */
  price: number;
  /** Size-specific prices keyed by variant name (e.g. { '8"': 50, '12"': 100 }) */
  variantPrices: Record<string, number> | null;
  /** Most of this add-on one item line can carry */
  maxQty: number;
  /** Most add-ons (units) a guest can pick from this add-on's group per item; null = no limit */
  groupMaxSelections: number | null;
  /** Sizes this add-on's group is offered on; empty = every size */
  groupVariants: string[];
}

/** Price of one unit of an add-on on an item of the given size. */
export function addOnUnitPrice(addOn: Pick<MenuAddOn, "price" | "variantPrices">, variantName?: string | null): number {
  if (variantName && addOn.variantPrices) {
    const sized = addOn.variantPrices[variantName];
    if (typeof sized === "number" && Number.isFinite(sized)) return sized;
  }
  return addOn.price;
}

/**
 * The add-ons on offer for the chosen size: groups tied to other sizes are
 * left out (an item without sizes only gets groups for every size), and an
 * add-on name offered by two groups is shown once, first group wins.
 */
export function addOnsForVariant<T extends Pick<MenuAddOn, "name" | "groupVariants">>(addOns: readonly T[], variantName?: string | null): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const a of addOns) {
    const sizes = a.groupVariants ?? [];
    if (sizes.length > 0 && !(variantName && sizes.includes(variantName))) continue;
    const key = a.name.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a);
  }
  return out;
}

/** Units picked from a group, for its "picked / max" counter. */
export function addOnGroupCount(group: { addOns: readonly { id: string }[] }, quantities: ReadonlyMap<string, number>): number {
  let n = 0;
  for (const a of group.addOns) n += quantities.get(a.id) ?? 0;
  return n;
}

/**
 * Keeps a guest's add-ons when the size changes: each pick moves to the
 * add-on of the same name on offer for the new size (size-specific groups
 * have their own ids), within its max quantity and its group's limit.
 */
export function carryAddOnSelection(
  quantities: ReadonlyMap<string, number>,
  from: readonly Pick<MenuAddOn, "id" | "name">[],
  to: readonly Pick<MenuAddOn, "id" | "name" | "groupId" | "maxQty" | "groupMaxSelections">[]
): Map<string, number> {
  const nameOf = new Map(from.map((a) => [a.id, a.name.trim().toLowerCase()]));
  const byName = new Map(to.map((a) => [a.name.trim().toLowerCase(), a]));
  const used = new Map<string, number>();
  const next = new Map<string, number>();
  for (const [id, qty] of quantities) {
    const name = nameOf.get(id);
    const target = name === undefined ? undefined : byName.get(name);
    if (!target || qty <= 0) continue;
    const room = target.groupMaxSelections == null ? Infinity : target.groupMaxSelections - (used.get(target.groupId) ?? 0);
    const q = Math.min(qty, target.maxQty, room);
    if (q <= 0) continue;
    next.set(target.id, q);
    used.set(target.groupId, (used.get(target.groupId) ?? 0) + q);
  }
  return next;
}

export interface AddOnGroupView<T> {
  groupId: string;
  groupName: string;
  /** Most units a guest can pick from the group per item; null = no limit */
  maxSelections: number | null;
  addOns: T[];
}

/** Add-ons grouped for display, keeping the order they were served in. */
export function groupAddOns<T extends Pick<MenuAddOn, "groupId" | "groupName"> & Partial<Pick<MenuAddOn, "groupMaxSelections">>>(addOns: readonly T[]): AddOnGroupView<T>[] {
  const groups = new Map<string, AddOnGroupView<T>>();
  for (const a of addOns) {
    let g = groups.get(a.groupId);
    if (!g) {
      g = { groupId: a.groupId, groupName: a.groupName, maxSelections: a.groupMaxSelections ?? null, addOns: [] };
      groups.set(a.groupId, g);
    }
    g.addOns.push(a);
  }
  return [...groups.values()];
}

// ─── Cart Calculation Engine ───

export interface CartItemAddOn {
  name: string;
  quantity: number;
  unitPrice: number;
}

export interface CartItem {
  menuItemId: string;
  menuItemName: string;
  variantName?: string;
  quantity: number;
  unitPrice: number;
  gstRate: GSTRate;
  modifiers?: string[];
  notes?: string;
  addOns?: CartItemAddOn[];
  /** Line-level discount, applied to this line before any order-level discount */
  discount?: ItemDiscountConfig | null;
}

export interface ItemDiscountConfig {
  type: "PERCENTAGE" | "FLAT";
  value: number;
}

export interface DiscountConfig {
  type: "PERCENTAGE" | "FLAT";
  value: number;
  /** Max discount cap for percentage discounts */
  maxDiscount?: number;
  /** Display label, e.g., "Happy Hour", "10% Off" */
  label?: string;
}

export interface CartTotals {
  /** Gross value of all lines (items + add-ons) before any discount */
  subtotal: number;
  /** Total discount: line-level discounts plus the order-level discount */
  discountAmount: number;
  /** Portion of discountAmount that came from line-level discounts */
  itemDiscountAmount: number;
  taxBreakdown: TaxBreakdown[];
  totalCgst: number;
  totalSgst: number;
  totalTax: number;
  grandTotal: number;
  itemCount: number;
  totalQuantity: number;
}

/**
 * Gross value of one cart line: (unit price + add-ons) × quantity.
 * An add-on's quantity is per unit of the item ("2 pizzas, each with 1 extra
 * cheese"), which is what the customizer prices and what the kitchen is told.
 */
export function calculateLineGross(item: Pick<CartItem, "unitPrice" | "quantity" | "addOns">): number {
  let total = roundCurrency(item.unitPrice * item.quantity);
  if (item.addOns) {
    for (const addOn of item.addOns) {
      total += roundCurrency(addOn.unitPrice * addOn.quantity * item.quantity);
    }
  }
  return roundCurrency(total);
}

/** What one line of a bill comes to on a screen; add-ons may still be the saved JSON text. */
export function lineAmount(item: { unitPrice: number; quantity: number; addOns?: unknown }): number {
  let addOns: unknown = item.addOns;
  if (typeof addOns === "string") {
    try {
      addOns = JSON.parse(addOns);
    } catch {
      addOns = null;
    }
  }
  return calculateLineGross({
    unitPrice: Number(item.unitPrice) || 0,
    quantity: item.quantity,
    addOns: (Array.isArray(addOns) ? addOns : []).map((a) => ({
      name: String(a?.name ?? ""),
      quantity: Number(a?.quantity ?? 1) || 0,
      unitPrice: Number(a?.unitPrice) || 0,
    })),
  });
}

/** The rule older POS versions used: add-ons charged once per line, not per unit. */
export function calculateLineGrossOldRule(item: Pick<CartItem, "unitPrice" | "quantity" | "addOns">): number {
  return roundCurrency(
    (item.addOns ?? []).reduce(
      (sum, a) => sum + roundCurrency(a.unitPrice * a.quantity),
      roundCurrency(item.unitPrice * item.quantity)
    )
  );
}

/**
 * True for a bill made under the old add-on rule. Its saved subtotal is what
 * the guest paid, so a reprint or an accounts export must follow it.
 */
export function billedWithOldAddOnRule(
  items: Pick<CartItem, "unitPrice" | "quantity" | "addOns">[],
  billedSubtotal: number
): boolean {
  const matches = (rule: typeof calculateLineGross) =>
    Math.abs(items.reduce((sum, i) => sum + rule(i), 0) - billedSubtotal) <= 0.011;
  return !matches(calculateLineGross) && matches(calculateLineGrossOldRule);
}

/**
 * Discount amount for a value. Percentages are clamped to 0–100 and the
 * result never exceeds the value, so a bad input can never produce a
 * negative bill.
 */
export function calculateDiscountAmount(
  amount: number,
  discount?: { type: "PERCENTAGE" | "FLAT"; value: number; maxDiscount?: number } | null
): number {
  if (!discount || !Number.isFinite(discount.value) || discount.value <= 0 || amount <= 0) return 0;
  let result: number;
  if (discount.type === "PERCENTAGE") {
    result = roundCurrency((amount * Math.min(discount.value, 100)) / 100);
    if (discount.maxDiscount && discount.maxDiscount > 0) {
      result = Math.min(result, discount.maxDiscount);
    }
  } else {
    result = roundCurrency(discount.value);
  }
  return Math.min(result, amount);
}

/**
 * Calculate complete cart totals including tax and optional discounts.
 *
 * Order of operations:
 *   1. line gross            = unit price × qty + add-ons
 *   2. line-level discount   → line net
 *   3. order-level discount  on the sum of line nets, spread proportionally
 *   4. GST per rate on the fully discounted amounts
 */
export function calculateCartTotals(
  items: CartItem[],
  discount?: DiscountConfig
): CartTotals {
  const lines = items.map((item) => {
    const gross = calculateLineGross(item);
    const lineDiscount = calculateDiscountAmount(gross, item.discount);
    return { item, gross, net: roundCurrency(gross - lineDiscount), lineDiscount };
  });

  const subtotal = roundCurrency(lines.reduce((sum, l) => sum + l.gross, 0));
  const itemDiscountAmount = roundCurrency(lines.reduce((sum, l) => sum + l.lineDiscount, 0));
  const netSubtotal = roundCurrency(subtotal - itemDiscountAmount);

  const orderDiscountAmount = calculateDiscountAmount(netSubtotal, discount);
  const discountedSubtotal = roundCurrency(netSubtotal - orderDiscountAmount);

  // Spread the order-level discount proportionally for accurate per-rate tax
  const discountRatio = netSubtotal > 0 ? discountedSubtotal / netSubtotal : 0;

  // Group taxable amounts by GST rate
  const taxByRate = new Map<GSTRate, number>();
  for (const line of lines) {
    const taxable = roundCurrency(line.net * discountRatio);
    taxByRate.set(line.item.gstRate, (taxByRate.get(line.item.gstRate) ?? 0) + taxable);
  }

  const taxBreakdown: TaxBreakdown[] = [];
  let totalTax = 0;
  let totalCgst = 0;
  let totalSgst = 0;

  for (const [rate, amount] of taxByRate) {
    const breakdown = calculateGST(amount, rate);
    taxBreakdown.push(breakdown);
    totalTax += breakdown.totalTax;
    totalCgst += breakdown.cgst;
    totalSgst += breakdown.sgst;
  }

  totalTax = roundCurrency(totalTax);
  totalCgst = roundCurrency(totalCgst);
  totalSgst = roundCurrency(totalSgst);

  const totalQuantity = items.reduce((sum, item) => sum + item.quantity, 0);

  return {
    subtotal,
    discountAmount: roundCurrency(itemDiscountAmount + orderDiscountAmount),
    itemDiscountAmount,
    taxBreakdown,
    totalCgst,
    totalSgst,
    totalTax,
    grandTotal: roundCurrency(discountedSubtotal + totalTax),
    itemCount: items.length,
    totalQuantity,
  };
}

/**
 * Half-rates (CGST = SGST = rate ÷ 2) to print on a bill. When a bill mixes
 * GST slabs there is no single rate, so 0 is returned and the receipt prints
 * the tax lines without a percentage.
 */
export function getUniformHalfRate(taxBreakdown: TaxBreakdown[]): number {
  const rates = new Set(taxBreakdown.filter((t) => t.totalTax > 0).map((t) => t.taxRate));
  if (rates.size !== 1) return 0;
  return Number([...rates][0]) / 2;
}

// ─── Split Payment Validation ───

export interface PaymentSplitInput {
  mode: string;
  subMethod?: string;
  amount: number;
  reference?: string;
}

/**
 * Validate that split payment legs sum to the grand total.
 * Returns { valid: true } or { valid: false, error: "..." }
 */
export function validatePaymentSplits(
  splits: PaymentSplitInput[],
  grandTotal: number
): { valid: boolean; error?: string } {
  if (!Array.isArray(splits) || splits.length < 2) {
    return { valid: false, error: "Split payment requires at least 2 payment legs" };
  }

  for (let i = 0; i < splits.length; i++) {
    const split = splits[i]!;
    if (typeof split.amount !== "number" || !Number.isFinite(split.amount) || split.amount <= 0) {
      return { valid: false, error: `Payment leg ${i + 1} has invalid amount: ${split.amount}` };
    }
    if (split.mode === "SPLIT") {
      return { valid: false, error: "Cannot nest SPLIT inside a split payment leg" };
    }
  }

  const totalSplitAmount = roundCurrency(splits.reduce((sum, s) => sum + s.amount, 0));
  const diff = Math.abs(totalSplitAmount - grandTotal);

  // Allow ₹0.01 tolerance for floating point
  if (diff > 0.01) {
    return {
      valid: false,
      error: `Split amounts (₹${totalSplitAmount.toFixed(2)}) do not match grand total (₹${grandTotal.toFixed(2)}). Difference: ₹${diff.toFixed(2)}`,
    };
  }

  return { valid: true };
}

// ─── Payment Label Formatter ───

const PAYMENT_MODE_LABELS: Record<string, string> = {
  CASH: "Cash",
  CARD: "Card",
  UPI: "UPI",
  ONLINE: "Online",
  OTHER: "Other",
  SPLIT: "Split",
};

const PAYMENT_SUBMETHOD_LABELS: Record<string, string> = {
  PHONEPE: "PhonePe",
  GPAY: "GPay",
  PAYTM: "Paytm",
  RAZORPAY: "Razorpay",
  OTHER: "Other",
};

/**
 * Format payment mode + sub-method into a human-readable label.
 * e.g., "CASH" → "Cash", "UPI" + "PHONEPE" → "UPI [PhonePe]"
 */
export function formatPaymentLabel(mode: string, subMethod?: string): string {
  const modeLabel = PAYMENT_MODE_LABELS[mode] ?? mode;
  if (subMethod) {
    const subLabel = PAYMENT_SUBMETHOD_LABELS[subMethod] ?? subMethod;
    return `${modeLabel} [${subLabel}]`;
  }
  return modeLabel;
}

/**
 * Build PaymentSplitLine[] for the printer from payment data.
 * Handles both single and split payments.
 */
export function buildPaymentLines(
  paymentMode: string,
  paymentSubMethod?: string,
  splits?: PaymentSplitInput[],
  grandTotal?: number
): PaymentSplitLine[] {
  if (paymentMode === "SPLIT" && splits && splits.length > 0) {
    return splits.map((s) => ({
      label: formatPaymentLabel(s.mode, s.subMethod),
      amount: s.amount,
    }));
  }

  return [{
    label: formatPaymentLabel(paymentMode, paymentSubMethod),
    amount: grandTotal ?? 0,
  }];
}

// ─── Bill-to-Receipt Transformer ───

/** Minimal order record shape needed for receipt building */
export interface OrderRecord {
  orderNumber: string;
  orderMode: string;
  customerName?: string | null;
  cashierName?: string | null;
  tokenNumbers?: string | null; // JSON string
  paymentMode?: string | null;
  paymentSubMethod?: string | null;
  paymentSplits?: string | null; // JSON string
  tableId?: string | null;
  discountLabel?: string | null;
  createdAt: string;
}

/** Minimal order item record shape */
export interface OrderItemRecord {
  menuItemName: string;
  variantName?: string | null;
  quantity: number;
  unitPrice: number;
  modifiers?: string | null; // JSON string
  notes?: string | null;
  addOns?: string | null; // JSON string
}

/** Minimal invoice record shape */
export interface InvoiceRecord {
  invoiceNumber: string;
  receiptStatus?: string | null;
  subtotal: number;
  discountAmount: number;
  cgstRate?: number | null;
  cgstAmount: number;
  sgstRate?: number | null;
  sgstAmount: number;
  totalQuantity?: number | null;
  totalAmount: number;
  paymentMode: string;
  paymentSubMethod?: string | null;
  paymentSplits?: string | null; // JSON string
  tipAmount?: number | null;
  tenderedAmount?: number | null;
  changeDue?: number | null;
}

/** Outlet configuration for receipt */
export interface OutletConfig {
  outletName: string;
  address: string;
  phone?: string | null;
  gstNumber?: string | null;
  fssaiLicenseNo?: string | null;
  greetingMessage?: string | null;
  logoImagePath?: string | null;
}

/** Table name lookup result */
export interface TableInfo {
  name: string;
}

/**
 * Build a complete ReceiptData from order, items, invoice, and outlet config.
 * This is the single source of truth for receipt construction — eliminates
 * all manual ReceiptData assembly in checkout.service.ts and print.routes.ts.
 */
export function buildReceiptFromOrder(params: {
  order: OrderRecord;
  items: OrderItemRecord[];
  invoice: InvoiceRecord;
  outlet: OutletConfig;
  table?: TableInfo | null;
  receiptStatusOverride?: "ORIGINAL" | "DUPLICATE" | "TRIPLICATE";
}): ReceiptData {
  const { order, items, invoice, outlet, table, receiptStatusOverride } = params;

  // Parse token numbers from JSON
  let tokenNumbers: number[] = [];
  if (order.tokenNumbers) {
    try {
      tokenNumbers = JSON.parse(order.tokenNumbers);
    } catch {
      tokenNumbers = [];
    }
  }

  const parseAddOns = (raw?: string | null): ReceiptAddOn[] | undefined => {
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  };
  const oldRule = billedWithOldAddOnRule(
    items.map((i) => ({ unitPrice: i.unitPrice, quantity: i.quantity, addOns: parseAddOns(i.addOns) })),
    invoice.subtotal
  );

  // Build receipt items
  const receiptItems: ReceiptItem[] = items.map((item) => {
    // Parse modifiers
    let modifiers: string[] | undefined;
    if (item.modifiers) {
      try {
        modifiers = JSON.parse(item.modifiers);
      } catch {
        modifiers = undefined;
      }
    }

    // Add-ons are per unit of the item: print how many were served in all
    const units = oldRule ? 1 : item.quantity;
    const addOns = parseAddOns(item.addOns)?.map((a) => ({
      ...a,
      quantity: a.quantity * units,
      amount: roundCurrency(a.unitPrice * a.quantity * units),
    }));

    return {
      name: item.menuItemName,
      variantName: item.variantName ?? undefined,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      amount: roundCurrency(item.unitPrice * item.quantity),
      modifiers,
      notes: item.notes ?? undefined,
      addOns,
    };
  });

  // Build tax lines
  const cgstRate = invoice.cgstRate ?? 2.5;
  const sgstRate = invoice.sgstRate ?? 2.5;
  const taxes: TaxLine[] = [];

  // A rate of 0 means the bill mixes GST slabs — print the amount without a percentage
  if (invoice.sgstAmount > 0) {
    taxes.push({
      label: sgstRate > 0 ? `SGST ${sgstRate}%` : "SGST",
      rate: sgstRate,
      amount: invoice.sgstAmount,
    });
  }
  if (invoice.cgstAmount > 0) {
    taxes.push({
      label: cgstRate > 0 ? `CGST ${cgstRate}%` : "CGST",
      rate: cgstRate,
      amount: invoice.cgstAmount,
    });
  }

  // Build payment lines
  const paymentMode = invoice.paymentMode || order.paymentMode || "CASH";
  const paymentSubMethod = invoice.paymentSubMethod || order.paymentSubMethod || undefined;
  let paymentSplits: PaymentSplitInput[] | undefined;
  const splitsJson = invoice.paymentSplits || order.paymentSplits;
  if (splitsJson) {
    try {
      paymentSplits = JSON.parse(splitsJson);
    } catch {
      paymentSplits = undefined;
    }
  }

  const paymentLines = buildPaymentLines(
    paymentMode,
    paymentSubMethod,
    paymentSplits,
    invoice.totalAmount
  );

  // Determine receipt status
  const receiptStatus = receiptStatusOverride
    ?? (invoice.receiptStatus as "ORIGINAL" | "DUPLICATE" | "TRIPLICATE" | undefined)
    ?? "ORIGINAL";

  // Map order mode to order type
  const orderTypeMap: Record<string, ReceiptData["orderType"]> = {
    DINE_IN: "DINE_IN",
    TAKEAWAY: "TAKEAWAY",
    DELIVERY: "DELIVERY",
    ONLINE: "ONLINE",
  };

  const totalQuantity = invoice.totalQuantity
    ?? items.reduce((sum, i) => sum + i.quantity, 0);

  return {
    // Zone A
    logoImagePath: outlet.logoImagePath ?? undefined,
    receiptStatus,
    outletName: outlet.outletName,
    outletAddress: outlet.address,
    outletPhone: outlet.phone ?? undefined,

    // Zone B
    customerName: order.customerName ?? undefined,
    date: new Date(order.createdAt),
    orderType: orderTypeMap[order.orderMode] ?? "DINE_IN",
    tableIdentifier: table?.name,
    cashierName: order.cashierName ?? "Admin",
    billNumber: invoice.invoiceNumber,
    tokenNumbers,

    // Zone C
    items: receiptItems,

    // Zone D
    totalQuantity,
    subtotal: invoice.subtotal,
    taxes,
    discountLabel: order.discountLabel ?? undefined,
    discountAmount: invoice.discountAmount,
    grandTotal: invoice.totalAmount,
    tipAmount: invoice.tipAmount ?? undefined,

    // Zone E
    paymentLines,
    fssaiLicenseNo: outlet.fssaiLicenseNo ?? undefined,
    gstNumber: outlet.gstNumber ?? undefined,
    greetingMessage: outlet.greetingMessage ?? undefined,
  };
}

// ─── Utility Functions ───

/**
 * Round to 2 decimal places (currency precision), half away from zero.
 * The epsilon nudge corrects binary float artefacts such as 1.005 → 1.00.
 */
export function roundCurrency(amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  const sign = amount < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(amount) + Number.EPSILON) * 100)) / 100;
}

/**
 * Generate a sequential order number for a given outlet.
 * Format: OUT-DDMMYYYY-XXXX (e.g., OUT-14072026-0042). The sequence number
 * is per day: the caller restarts it at 1 each new day.
 */
export function generateOrderNumber(
  outletPrefix: string,
  sequenceNumber: number
): string {
  const date = new Date();
  const dateStr =
    date.getDate().toString().padStart(2, "0") +
    (date.getMonth() + 1).toString().padStart(2, "0") +
    date.getFullYear().toString();
  const seq = sequenceNumber.toString().padStart(4, "0");
  return `${outletPrefix}-${dateStr}-${seq}`;
}

/**
 * Generate a KOT number.
 * Format: KOT-XXXX
 */
export function generateKOTNumber(sequenceNumber: number): string {
  return `KOT-${sequenceNumber.toString().padStart(4, "0")}`;
}

/**
 * Check if an order is within the editable window (48 hours).
 */
export function isOrderEditable(orderCreatedAt: Date): boolean {
  const now = new Date();
  const diffMs = now.getTime() - orderCreatedAt.getTime();
  const diffHours = diffMs / (1000 * 60 * 60);
  return diffHours <= 48;
}
