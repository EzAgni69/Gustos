/**
 * Gusto API Gateway — Menu add-on helpers
 *
 * Shared by the add-on routes, the standard-menu loader and the POS sync pull.
 */

import { eq, inArray, asc } from "drizzle-orm";
import type { AddOnOptionInput } from "@gusto/api-contracts";
import * as cloudSchema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type GroupRow = typeof cloudSchema.addOnGroups.$inferSelect;
type OptionRow = typeof cloudSchema.addOnOptions.$inferSelect;

function parseIdList(raw: string | null): string[] {
  try {
    const v = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function parsePriceMap(raw: string | null): Record<string, number> | null {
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

/** API shape of a group: id lists and price maps decoded, prices as numbers. */
export function serializeAddOnGroup(group: GroupRow, options: OptionRow[]) {
  return {
    id: group.id,
    outletId: group.outletId,
    name: group.name,
    categoryIds: parseIdList(group.categoryIds),
    menuItemIds: parseIdList(group.menuItemIds),
    variantNames: parseIdList(group.variantNames),
    maxSelections: group.maxSelections,
    sortOrder: group.sortOrder,
    isActive: group.isActive,
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
    options: options
      .filter((o) => o.groupId === group.id)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
      .map((o) => ({
        id: o.id,
        name: o.name,
        price: Number(o.price),
        variantPrices: parsePriceMap(o.variantPrices),
        maxQty: o.maxQty,
        isAvailable: o.isAvailable,
        sortOrder: o.sortOrder,
      })),
  };
}

/** All of an outlet's groups with options, in display order. */
export async function loadAddOnGroups(outletId: string, tx: Tx | typeof db = db) {
  const groups = await tx
    .select()
    .from(cloudSchema.addOnGroups)
    .where(eq(cloudSchema.addOnGroups.outletId, outletId))
    .orderBy(asc(cloudSchema.addOnGroups.sortOrder), asc(cloudSchema.addOnGroups.name));
  const options = groups.length
    ? await tx
        .select()
        .from(cloudSchema.addOnOptions)
        .where(inArray(cloudSchema.addOnOptions.groupId, groups.map((g) => g.id)))
    : [];
  return groups.map((g) => serializeAddOnGroup(g, options));
}

function optionValues(opt: AddOnOptionInput, index: number) {
  const prices = opt.variantPrices && Object.keys(opt.variantPrices).length > 0 ? opt.variantPrices : null;
  return {
    name: opt.name.trim(),
    price: opt.price.toFixed(2),
    variantPrices: prices ? JSON.stringify(prices) : null,
    maxQty: opt.maxQty,
    isAvailable: opt.isAvailable,
    sortOrder: opt.sortOrder || index + 1,
  };
}

/**
 * Make the group's options exactly `options`: matching ids are updated, new
 * ones inserted, the rest deleted. Orders keep add-on name and price, not the
 * option id, so removing an option never touches order history.
 */
export async function replaceAddOnOptions(tx: Tx, groupId: string, options: AddOnOptionInput[]) {
  const existing = await tx
    .select({ id: cloudSchema.addOnOptions.id })
    .from(cloudSchema.addOnOptions)
    .where(eq(cloudSchema.addOnOptions.groupId, groupId));
  const existingIds = new Set(existing.map((o) => o.id));
  const keep = new Set<string>();

  for (const [i, opt] of options.entries()) {
    const values = optionValues(opt, i);
    if (opt.id && existingIds.has(opt.id)) {
      await tx.update(cloudSchema.addOnOptions).set(values).where(eq(cloudSchema.addOnOptions.id, opt.id));
      keep.add(opt.id);
    } else {
      await tx.insert(cloudSchema.addOnOptions).values({ ...values, groupId });
    }
  }

  const stale = [...existingIds].filter((id) => !keep.has(id));
  if (stale.length > 0) {
    await tx.delete(cloudSchema.addOnOptions).where(inArray(cloudSchema.addOnOptions.id, stale));
  }
}
