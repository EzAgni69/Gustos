/**
 * Menu add-ons — which add-ons an item offers, on a real in-memory SQLite
 * built from the production migrations.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { addOnUnitPrice, addOnsForVariant, groupAddOns } from "@gusto/core-logic";
import * as schema from "@gusto/db-schema/local";
import { createTestDb } from "./test-db.js";

const holder = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("../../db/index.js", () => ({
  get db() {
    return holder.db;
  },
}));

const { buildAddOnResolver } = await import("../addon.service.js");

type Db = ReturnType<typeof createTestDb>;

function group(
  db: Db,
  id: string,
  name: string,
  opts: { categoryIds?: string[]; menuItemIds?: string[]; sortOrder?: number; isActive?: boolean; variantNames?: string[]; maxSelections?: number | null }
) {
  db.insert(schema.addOnGroups).values({
    id,
    outletId: "o1",
    name,
    categoryIds: JSON.stringify(opts.categoryIds ?? []),
    menuItemIds: JSON.stringify(opts.menuItemIds ?? []),
    variantNames: JSON.stringify(opts.variantNames ?? []),
    maxSelections: opts.maxSelections ?? null,
    sortOrder: opts.sortOrder ?? 0,
    isActive: opts.isActive ?? true,
  }).run();
}

function option(db: Db, id: string, groupId: string, name: string, price: number, extra: Partial<typeof schema.addOnOptions.$inferInsert> = {}) {
  db.insert(schema.addOnOptions).values({ id, groupId, name, price, maxQty: 1, isAvailable: true, sortOrder: 0, ...extra }).run();
}

describe("buildAddOnResolver", () => {
  let db: Db;
  beforeEach(() => {
    db = createTestDb();
    holder.db = db;
  });

  it("offers a group on its categories and its individually linked items only", () => {
    group(db, "g-veg", "Veg", { categoryIds: ["cat-pizza"], menuItemIds: ["item-pasta"] });
    option(db, "o-onion", "g-veg", "Onion", 50);

    const resolve = buildAddOnResolver();
    expect(resolve({ id: "item-margherita", categoryId: "cat-pizza" }).map((a) => a.name)).toEqual(["Onion"]);
    expect(resolve({ id: "item-pasta", categoryId: "cat-pasta" }).map((a) => a.name)).toEqual(["Onion"]);
    expect(resolve({ id: "item-coke", categoryId: "cat-drinks" })).toEqual([]);
  });

  it("leaves out inactive groups and unavailable options", () => {
    group(db, "g-on", "On", { categoryIds: ["c"] });
    group(db, "g-off", "Off", { categoryIds: ["c"], isActive: false });
    option(db, "o1", "g-on", "Shown", 10);
    option(db, "o2", "g-on", "Sold out", 10, { isAvailable: false });
    option(db, "o3", "g-off", "Hidden", 10);

    expect(buildAddOnResolver()({ id: "i", categoryId: "c" }).map((a) => a.name)).toEqual(["Shown"]);
  });

  it("orders by group then option, shows a name once, and carries size prices", () => {
    group(db, "g2", "Cheese", { categoryIds: ["c"], sortOrder: 2 });
    group(db, "g1", "Veg", { categoryIds: ["c"], sortOrder: 1 });
    option(db, "o-b", "g1", "Broccoli", 100, { sortOrder: 2, variantPrices: JSON.stringify({ '8"': 100, '12"': 150 }), maxQty: 2 });
    option(db, "o-a", "g1", "Onion", 50, { sortOrder: 1 });
    option(db, "o-dup", "g2", "onion", 999);
    option(db, "o-c", "g2", "Cream Cheese", 100);

    const addOns = addOnsForVariant(buildAddOnResolver()({ id: "i", categoryId: "c" }), undefined);
    expect(addOns.map((a) => `${a.groupName}/${a.name}`)).toEqual(["Veg/Onion", "Veg/Broccoli", "Cheese/Cream Cheese"]);

    const broccoli = addOns.find((a) => a.name === "Broccoli")!;
    expect(broccoli.maxQty).toBe(2);
    expect(addOnUnitPrice(broccoli, '12"')).toBe(150);
    expect(addOnUnitPrice(broccoli, '8"')).toBe(100);
    expect(addOnUnitPrice(broccoli, "Family")).toBe(100); // unknown size → base price
    expect(addOnUnitPrice(broccoli, undefined)).toBe(100);
  });

  it("tolerates malformed stored JSON", () => {
    group(db, "g", "G", { categoryIds: ["c"] });
    db.update(schema.addOnGroups).set({ menuItemIds: "not json" }).run();
    option(db, "o", "g", "Olive", 50, { variantPrices: "{bad" });

    const [olive] = buildAddOnResolver()({ id: "i", categoryId: "c" });
    expect(olive?.variantPrices).toBeNull();
    expect(addOnUnitPrice(olive!, '12"')).toBe(50);
  });

  it("ties groups to sizes and carries the group's selection limit", () => {
    // Like an online menu: "Veg 8\" Add On" (pick up to 4) and "Veg 12\" Add On"
    group(db, "g8", 'Veg 8" Add On', { categoryIds: ["c"], variantNames: ['8"'], maxSelections: 4, sortOrder: 1 });
    group(db, "g12", 'Veg 12" Add On', { categoryIds: ["c"], variantNames: ['12"'], maxSelections: 4, sortOrder: 2 });
    group(db, "gx", "Sauces", { categoryIds: ["c"], sortOrder: 3 });
    option(db, "o8", "g8", "Onion", 60);
    option(db, "o12", "g12", "Onion", 100);
    option(db, "os", "gx", "Pesto Sauce", 250);

    const all = buildAddOnResolver()({ id: "i", categoryId: "c" });
    expect(all).toHaveLength(3);

    const at12 = addOnsForVariant(all, '12"');
    expect(at12.map((a) => `${a.groupName}/${a.name}/${a.price}`)).toEqual(['Veg 12" Add On/Onion/100', "Sauces/Pesto Sauce/250"]);
    expect(groupAddOns(at12).map((g) => [g.groupName, g.maxSelections])).toEqual([['Veg 12" Add On', 4], ["Sauces", null]]);

    // No size chosen (item without sizes): only groups for every size
    expect(addOnsForVariant(all, undefined).map((a) => a.name)).toEqual(["Pesto Sauce"]);
  });
});
