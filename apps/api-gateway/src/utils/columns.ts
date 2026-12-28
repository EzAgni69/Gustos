/**
 * Gusto API Gateway — Columns that may be sent to a browser
 *
 * `with: { user: true }` or `{ outlet: true }` would also send the password
 * hash, the PIN and the POS key hash. Always join people and branches with these.
 */

export const STAFF_COLUMNS = { id: true, name: true, email: true, phone: true, role: true, outletId: true, isActive: true } as const;

export const OUTLET_COLUMNS = { id: true, name: true, address: true, phone: true, gstNumber: true, fssaiLicenseNo: true, isActive: true } as const;
