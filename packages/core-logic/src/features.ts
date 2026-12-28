/**
 * Which features the client sees. Used by the POS screen and the ERP website.
 *
 * Phase 1 hides the features that are `false`. Only the screens are hidden:
 * the servers, the database and the code behind them stay as they are.
 * To release one in phase 2, set it to `true` and publish the ERP website and
 * a new POS version. No database migration is needed.
 *
 * This hides screens; it is no access control. Who may do what is decided by
 * the servers.
 */
export interface Features {
  /** POS: link a customer to a bill, loyalty points (F9) */
  posCustomer: boolean;
  /** POS: the "Open Drawer" button. The drawer opens after a cash payment either way. */
  posDrawerButton: boolean;
  /** POS: open and close shifts, X and Z reports, the "no shift" warnings */
  posShift: boolean;
  /** ERP: Customers page */
  customers: boolean;
  /** ERP: feedback, coupons, loyalty */
  crm: boolean;
  /** ERP: shifts, attendance, payroll; also labour cost and margin in Reports */
  hr: boolean;
  /** ERP: Settings → Notifications */
  notificationSettings: boolean;
  /** ERP: stock, recipes, vendors, purchases; also low-stock alerts. Count the stock before releasing it. */
  inventory: boolean;
}

export const FEATURES: Readonly<Features> = {
  posCustomer: false,
  posDrawerButton: false,
  posShift: false,
  customers: false,
  crm: false,
  hr: false,
  notificationSettings: false,
  inventory: false,
};
