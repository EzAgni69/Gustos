/**
 * Gusto Sync Worker — ID Resolution Helpers
 *
 * Local POS IDs are not guaranteed to exist in the cloud (legacy seed IDs like
 * "item-201" / "table-ac-1", or menu rows re-created in the ERP). Querying a uuid
 * column with a non-UUID string throws 22P02 and a missing FK target throws 23503,
 * either of which would fail the entire job — so resolve defensively.
 *
 * Lookups never leave the event's own outlet (menu items: organization).
 */

import { eq, and, inArray } from "drizzle-orm";
import { db } from "../db.js";
import * as schema from "@gusto/db-schema/cloud";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

export const DEFAULT_OUTLET_ID = "00000000-0000-0000-0000-000000000003";
export const DEFAULT_ORG_ID = "00000000-0000-0000-0000-000000000001";

export async function resolveDiningTable(outletId: string, tableId?: unknown, tableName?: unknown) {
  const inOutlet = eq(schema.diningTables.outletId, outletId);
  if (isUuid(tableId)) {
    const byId = await db.query.diningTables.findFirst({ where: and(inOutlet, eq(schema.diningTables.id, tableId)) });
    if (byId) return byId;
  }
  if (typeof tableName === "string" && tableName) {
    return (await db.query.diningTables.findFirst({ where: and(inOutlet, eq(schema.diningTables.name, tableName)) })) ?? null;
  }
  return null;
}

/** Look up all menu items of an order at once. Returns a function: POS line → cloud menu item id. */
export async function menuItemResolver(
  organizationId: string,
  outletId: string,
  lines: { menuItemId?: unknown; menuItemName?: unknown }[]
): Promise<(line: { menuItemId?: unknown; menuItemName?: unknown }) => string | null> {
  const ids = [...new Set(lines.map((l) => l.menuItemId).filter(isUuid).map((id) => id.toLowerCase()))];
  const found = ids.length
    ? await db
        .select({ id: schema.menuItems.id })
        .from(schema.menuItems)
        .innerJoin(schema.outlets, eq(schema.outlets.id, schema.menuItems.outletId))
        .where(and(inArray(schema.menuItems.id, ids), eq(schema.outlets.organizationId, organizationId)))
    : [];
  const known = new Set(found.map((r) => r.id));
  const byId = (l: { menuItemId?: unknown }) =>
    isUuid(l.menuItemId) && known.has(l.menuItemId.toLowerCase()) ? l.menuItemId.toLowerCase() : null;

  const names = [
    ...new Set(lines.filter((l) => !byId(l)).map((l) => l.menuItemName).filter((n): n is string => typeof n === "string" && !!n)),
  ];
  const named = names.length
    ? await db
        .select({ id: schema.menuItems.id, name: schema.menuItems.name })
        .from(schema.menuItems)
        .where(and(eq(schema.menuItems.outletId, outletId), inArray(schema.menuItems.name, names)))
    : [];
  const byName = new Map(named.map((r) => [r.name, r.id]));

  return (l) => byId(l) ?? (typeof l.menuItemName === "string" ? byName.get(l.menuItemName) ?? null : null);
}
