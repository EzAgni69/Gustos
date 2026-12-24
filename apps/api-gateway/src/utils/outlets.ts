/**
 * Gusto API Gateway — Looking up branches named in a request
 *
 * A closed branch (`isActive = false`) keeps its history and can still send
 * its stock away, but takes no new orders, purchases, stock or staff.
 */

import { and, eq } from "drizzle-orm";
import * as schema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import { HttpError } from "./http-error.js";

export interface OutletRef {
  id: string;
  name: string;
  isActive: boolean;
}

/** The branch when it belongs to this organization. */
export async function outletInOrg(orgId: string, outletId: string): Promise<OutletRef | undefined> {
  return db.query.outlets.findFirst({
    where: and(eq(schema.outlets.id, outletId), eq(schema.outlets.organizationId, orgId)),
    columns: { id: true, name: true, isActive: true },
  });
}

/** Same, answering 400 when it is not one of the organization's branches. */
export async function requireOutlet(orgId: string, outletId: string): Promise<OutletRef> {
  const outlet = await outletInOrg(orgId, outletId);
  if (!outlet) throw new HttpError(400, "Outlet not found in your organization");
  return outlet;
}

/** Same, also answering 400 when the branch is closed. */
export async function requireOpenOutlet(orgId: string, outletId: string): Promise<OutletRef> {
  const outlet = await requireOutlet(orgId, outletId);
  if (!outlet.isActive) throw new HttpError(400, `${outlet.name} is closed. Reopen the branch first.`);
  return outlet;
}
