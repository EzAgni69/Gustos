/**
 * Gusto API Gateway — Copy one branch's menu into another
 *
 * Used when a new branch is opened with the same menu as an existing one.
 * Categories, items, add-on groups and their options get fresh ids that belong
 * to the target branch, and every add-on group's category / item links are
 * pointed at the target's own copies, so the two branches never share a row
 * and editing one branch's menu leaves the other untouched.
 */

import { eq, inArray } from "drizzle-orm";
import * as cloudSchema from "@gusto/db-schema/cloud";
import type { db as Db } from "../db/index.js";

type Tx = Parameters<Parameters<typeof Db.transaction>[0]>[0];

export interface MenuCopySummary {
  categories: number;
  items: number;
  addOnGroups: number;
  addOnOptions: number;
}

function parseIdList(json: string | null | undefined): string[] {
  try {
    const value = JSON.parse(json ?? "[]");
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/** Remap ids through `map`, dropping any that were not copied. */
function remap(ids: string[], map: Map<string, string>): string[] {
  return ids.map((id) => map.get(id)).filter((id): id is string => !!id);
}

export async function copyMenu(tx: Tx, sourceOutletId: string, targetOutletId: string): Promise<MenuCopySummary> {
  const summary: MenuCopySummary = { categories: 0, items: 0, addOnGroups: 0, addOnOptions: 0 };

  // ── Categories ──
  const categories = await tx
    .select()
    .from(cloudSchema.menuCategories)
    .where(eq(cloudSchema.menuCategories.outletId, sourceOutletId));
  const categoryMap = new Map<string, string>();
  for (const c of categories) {
    const [created] = await tx
      .insert(cloudSchema.menuCategories)
      .values({ outletId: targetOutletId, name: c.name, sortOrder: c.sortOrder, isActive: c.isActive })
      .returning({ id: cloudSchema.menuCategories.id });
    categoryMap.set(c.id, created!.id);
  }
  summary.categories = categories.length;

  // ── Items ──
  const items = await tx
    .select()
    .from(cloudSchema.menuItems)
    .where(eq(cloudSchema.menuItems.outletId, sourceOutletId));
  const itemMap = new Map<string, string>();
  for (const i of items) {
    const categoryId = categoryMap.get(i.categoryId);
    if (!categoryId) continue; // its category belongs to another branch: nothing to attach it to
    const [created] = await tx
      .insert(cloudSchema.menuItems)
      .values({
        outletId: targetOutletId,
        categoryId,
        name: i.name,
        description: i.description,
        variants: i.variants,
        price: i.price,
        gstRate: i.gstRate,
        isVeg: i.isVeg,
        isAvailable: i.isAvailable,
        sortOrder: i.sortOrder,
      })
      .returning({ id: cloudSchema.menuItems.id });
    itemMap.set(i.id, created!.id);
    summary.items++;
  }

  // ── Add-on groups and options ──
  const groups = await tx
    .select()
    .from(cloudSchema.addOnGroups)
    .where(eq(cloudSchema.addOnGroups.outletId, sourceOutletId));
  const options = groups.length
    ? await tx
        .select()
        .from(cloudSchema.addOnOptions)
        .where(inArray(cloudSchema.addOnOptions.groupId, groups.map((g) => g.id)))
    : [];

  for (const g of groups) {
    const [created] = await tx
      .insert(cloudSchema.addOnGroups)
      .values({
        outletId: targetOutletId,
        name: g.name,
        categoryIds: JSON.stringify(remap(parseIdList(g.categoryIds), categoryMap)),
        menuItemIds: JSON.stringify(remap(parseIdList(g.menuItemIds), itemMap)),
        variantNames: g.variantNames,
        maxSelections: g.maxSelections,
        sortOrder: g.sortOrder,
        isActive: g.isActive,
      })
      .returning({ id: cloudSchema.addOnGroups.id });
    summary.addOnGroups++;

    const groupOptions = options.filter((o) => o.groupId === g.id);
    if (groupOptions.length > 0) {
      await tx.insert(cloudSchema.addOnOptions).values(
        groupOptions.map((o) => ({
          groupId: created!.id,
          name: o.name,
          price: o.price,
          variantPrices: o.variantPrices,
          maxQty: o.maxQty,
          isAvailable: o.isAvailable,
          sortOrder: o.sortOrder,
        }))
      );
      summary.addOnOptions += groupOptions.length;
    }
  }

  return summary;
}
