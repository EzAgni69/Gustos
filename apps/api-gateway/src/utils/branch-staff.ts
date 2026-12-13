/**
 * Gusto API Gateway — Which staff must belong to a branch
 *
 * Owners and head-office managers may be left without a branch: they sign in
 * at every branch's POS. Once an organization has more than one branch, floor
 * staff (cashiers, waiters/captains, chefs) must be assigned to one, and the
 * POS sync only sends a branch its own floor staff, so a Rajkot captain cannot
 * sign in at the Vadodara POS.
 */

import { eq } from "drizzle-orm";
import * as cloudSchema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";

/** Staff without a branch who may still sign in at every branch's POS */
export const HEAD_OFFICE_POS_ROLES = ["SUPER_ADMIN", "OWNER", "MANAGER"] as const;

export const BRANCH_REQUIRED_MESSAGE =
  "Choose a branch for this staff member: cashiers, captains and chefs can only work at the branch they are assigned to";

export function isHeadOfficeRole(role: string): boolean {
  return (HEAD_OFFICE_POS_ROLES as readonly string[]).includes(role);
}

export async function countBranches(orgId: string): Promise<number> {
  return db.$count(cloudSchema.outlets, eq(cloudSchema.outlets.organizationId, orgId));
}

/** True when a user with this role and branch would be refused in this organization. */
export async function lacksRequiredBranch(orgId: string, role: string, outletId: string | null | undefined): Promise<boolean> {
  if (outletId || isHeadOfficeRole(role)) return false;
  return (await countBranches(orgId)) > 1;
}
