/**
 * Gusto API Gateway — Copy one branch's menu into another
 *
 * Used when a new branch is opened with the same menu as an existing one.
 * Categories, items, recipes, add-on groups and their options get fresh ids that belong
 * to the target branch, and every add-on group's category / item links are
 * pointed at the target's own copies, so the two branches never share a row
 * and editing one branch's menu leaves the other untouched. Recipes point at the
 * organization's shared inventory items, so the new branch's stock goes down
 * with its first sale.
 */

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import * as cloudSchema from "@gusto/db-schema/cloud";
import type { Tx } from "../utils/locks.js";

/** Insert many rows without exceeding the number of values one statement may carry. */
async function insertAll<R>(rows: R[], insert: (part: R[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < rows.length; i += 500) await insert(rows.slice(i, i + 500));
}

export interface MenuCopySummary {
  categories: number;
  items: number;
  recipes: number;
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
  const summary: MenuCopySummary = { categories: 0, items: 0, recipes: 0, addOnGroups: 0, addOnOptions: 0 };

  // ── Categories ──
  const categories = await tx
    .select()
    .from(cloudSchema.menuCategories)
    .where(eq(cloudSchema.menuCategories.outletId, sourceOutletId));
  const categoryMap = new Map(categories.map((c) => [c.id, randomUUID() as string]));
  await insertAll(
    categories.map((c) => ({ id: categoryMap.get(c.id)!, outletId: targetOutletId, name: c.name, sortOrder: c.sortOrder, isActive: c.isActive })),
    (part) => tx.insert(cloudSchema.menuCategories).values(part)
  );
  summary.categories = categories.length;

  // ── Items ──
  const items = (
    await tx.select().from(cloudSchema.menuItems).where(eq(cloudSchema.menuItems.outletId, sourceOutletId))
  ).filter((i) => categoryMap.has(i.categoryId)); // a category of another branch: nothing to attach it to
  const itemMap = new Map(items.map((i) => [i.id, randomUUID() as string]));
  await insertAll(
    items.map((i) => ({
      id: itemMap.get(i.id)!,
      outletId: targetOutletId,
      categoryId: categoryMap.get(i.categoryId)!,
      name: i.name,
      description: i.description,
      variants: i.variants,
      price: i.price,
      gstRate: i.gstRate,
      isVeg: i.isVeg,
      isAvailable: i.isAvailable,
      sortOrder: i.sortOrder,
    })),
    (part) => tx.insert(cloudSchema.menuItems).values(part)
  );
  summary.items = items.length;

  // ── Recipes ──
  const lines = await tx
    .select({
      recipeId: cloudSchema.recipes.id,
      menuItemId: cloudSchema.recipes.menuItemId,
      inventoryItemId: cloudSchema.recipeIngredients.inventoryItemId,
      quantity: cloudSchema.recipeIngredients.quantity,
      unit: cloudSchema.recipeIngredients.unit,
    })
    .from(cloudSchema.recipes)
    .innerJoin(cloudSchema.menuItems, eq(cloudSchema.menuItems.id, cloudSchema.recipes.menuItemId))
    .innerJoin(cloudSchema.recipeIngredients, eq(cloudSchema.recipeIngredients.recipeId, cloudSchema.recipes.id))
    .where(eq(cloudSchema.menuItems.outletId, sourceOutletId));
  const recipeMap = new Map<string, { id: string; menuItemId: string }>();
  for (const l of lines) {
    const menuItemId = itemMap.get(l.menuItemId);
    if (menuItemId && !recipeMap.has(l.recipeId)) recipeMap.set(l.recipeId, { id: randomUUID(), menuItemId });
  }
  await insertAll([...recipeMap.values()], (part) => tx.insert(cloudSchema.recipes).values(part));
  await insertAll(
    lines.flatMap((l) => {
      const recipe = recipeMap.get(l.recipeId);
      return recipe ? [{ recipeId: recipe.id, inventoryItemId: l.inventoryItemId, quantity: l.quantity, unit: l.unit }] : [];
    }),
    (part) => tx.insert(cloudSchema.recipeIngredients).values(part)
  );
  summary.recipes = recipeMap.size;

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
