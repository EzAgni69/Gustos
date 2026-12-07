/**
 * Gusto POS Local Server — Menu add-ons
 *
 * Resolves which add-ons each menu item offers from the add-on groups synced
 * from the Cloud ERP. A group applies to every item in its categories and to
 * any item it lists individually. Inactive groups and unavailable options are
 * left out. A group can be tied to sizes; the customizer filters by the chosen
 * size (core-logic addOnsForVariant).
 */

import type { MenuAddOn } from "@gusto/core-logic";
import * as schema from "@gusto/db-schema/local";
import { db } from "../db/index.js";

function parseIds(raw: string | null): string[] {
  try {
    const v = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function parsePrices(raw: string | null): Record<string, number> | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    const out: Record<string, number> = {};
    for (const [k, n] of Object.entries(v)) {
      if (typeof n === "number" && Number.isFinite(n)) out[k] = n;
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * Returns a lookup giving each item's add-ons, in group then option order.
 * Built once per request: the add-on tables are small.
 */
export function buildAddOnResolver(): (item: { id: string; categoryId: string }) => MenuAddOn[] {
  const groups = db
    .select()
    .from(schema.addOnGroups)
    .all()
    .filter((g) => g.isActive)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  if (groups.length === 0) return () => [];

  const optionsByGroup = new Map<string, MenuAddOn[]>();
  const options = db
    .select()
    .from(schema.addOnOptions)
    .all()
    .filter((o) => o.isAvailable)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  const groupById = new Map(groups.map((g) => [g.id, g]));
  for (const o of options) {
    const group = groupById.get(o.groupId);
    if (group === undefined) continue;
    const list = optionsByGroup.get(o.groupId) ?? [];
    list.push({
      id: o.id,
      groupId: o.groupId,
      groupName: group.name,
      name: o.name,
      price: o.price,
      variantPrices: parsePrices(o.variantPrices),
      maxQty: o.maxQty,
      groupMaxSelections: group.maxSelections && group.maxSelections > 0 ? group.maxSelections : null,
      groupVariants: parseIds(group.variantNames),
    });
    optionsByGroup.set(o.groupId, list);
  }

  const links = groups.map((g) => ({
    id: g.id,
    categoryIds: new Set(parseIds(g.categoryIds)),
    menuItemIds: new Set(parseIds(g.menuItemIds)),
  }));

  // Every add-on of every group that applies, including size-specific groups
  // (the customizer narrows them to the chosen size with addOnsForVariant).
  return (item) => {
    const result: MenuAddOn[] = [];
    for (const g of links) {
      if (!g.categoryIds.has(item.categoryId) && !g.menuItemIds.has(item.id)) continue;
      result.push(...(optionsByGroup.get(g.id) ?? []));
    }
    return result;
  };
}
