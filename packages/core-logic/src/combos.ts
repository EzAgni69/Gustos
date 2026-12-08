/**
 * Gusto — Combos & Half N Half specials (menu.md "Combos & Half N Half Specials").
 *
 * Shared by the POS and Captain customizers. Everything is worked out from
 * names, not ids: menu items and categories get fresh ids from the Cloud ERP
 * (and from each local seed), but their names are the ones in menu.md and the
 * admin can see and keep them.
 *
 *   Regular / Premium / Cross Half N Half Pizza → pick two halves
 *   Regular / Premium Pizza Combo               → pick a pizza + a beverage
 *   Pesto Pizza Combo                           → pizza is fixed, pick a beverage
 */

export type PizzaTier = "REGULAR" | "PREMIUM";

export interface ComboSpec {
  kind: "HALF_N_HALF" | "PIZZA_COMBO";
  /** Tier of the left half (Half N Half) or of the chosen pizza (combo); null = pizza is fixed */
  firstTier: PizzaTier | null;
  /** Tier of the right half; Half N Half only */
  secondTier: PizzaTier | null;
  needsBeverage: boolean;
}

export interface ComboSelection {
  left: string;
  right: string;
  pizza: string;
  beverage: string;
}

interface Named {
  name: string;
}
interface MenuItemLike extends Named {
  categoryId: string;
  isAvailable: boolean;
  description?: string | null;
}
interface CategoryLike extends Named {
  id: string;
}

function norm(s: string): string {
  return s.toLowerCase().replace(/&|\band\b/g, " n ").replace(/[^a-z0-9]+/g, " ").trim();
}

/** Which combo an item is, from its name; null for ordinary items. */
export function detectCombo(itemName: string): ComboSpec | null {
  const n = ` ${norm(itemName)} `;
  const tier: PizzaTier | null = /\b(premium|prem)\b/.test(n) ? "PREMIUM" : /\bregular\b/.test(n) ? "REGULAR" : null;

  if (/\bhalf n half\b/.test(n)) {
    if (/\bcross\b/.test(n)) return { kind: "HALF_N_HALF", firstTier: "REGULAR", secondTier: "PREMIUM", needsBeverage: false };
    const t = tier ?? "REGULAR";
    return { kind: "HALF_N_HALF", firstTier: t, secondTier: t, needsBeverage: false };
  }
  if (/\bcombo\b/.test(n)) {
    // Pesto Pizza Combo comes with a fixed pizza
    if (/\bpesto\b/.test(n)) return { kind: "PIZZA_COMBO", firstTier: null, secondTier: null, needsBeverage: true };
    return { kind: "PIZZA_COMBO", firstTier: tier ?? "REGULAR", secondTier: null, needsBeverage: true };
  }
  return null;
}

/** Pizza tier of a menu category ("Regular Pizzas", "Premium Pizzas"), or null. */
export function pizzaTierOfCategory(categoryName: string): PizzaTier | null {
  const n = norm(categoryName);
  if (!/\bpizzas?\b/.test(n)) return null;
  if (/\b(premium|prem)\b/.test(n)) return "PREMIUM";
  if (/\b(regular|classic)\b/.test(n)) return "REGULAR";
  return null;
}

/** True for drink categories ("Refreshments", "Beverages", "Drinks", "Mocktails"). */
export function isBeverageCategory(categoryName: string): boolean {
  return /\b(refreshments?|beverages?|drinks?|mocktails?)\b/.test(norm(categoryName));
}

/** Available pizza names per tier, in menu order. */
export function pizzaChoicesByTier(items: MenuItemLike[], categories: CategoryLike[]): Record<PizzaTier, string[]> {
  const tierOf = new Map<string, PizzaTier>();
  for (const c of categories) {
    const t = pizzaTierOfCategory(c.name);
    if (t) tierOf.set(c.id, t);
  }
  const out: Record<PizzaTier, string[]> = { REGULAR: [], PREMIUM: [] };
  for (const item of items) {
    const t = tierOf.get(item.categoryId);
    if (t && item.isAvailable && !out[t].includes(item.name)) out[t].push(item.name);
  }
  return out;
}

/**
 * Beverages a combo can come with: the available items of the menu's
 * refreshment/beverage categories. An item that bundles brands in its
 * description ("Coke/Diet-Coke/Fanta/Sprite (Served …)") is offered per brand.
 */
export function comboBeverageChoices(items: MenuItemLike[], categories: CategoryLike[]): string[] {
  const drinkCats = new Set(categories.filter((c) => isBeverageCategory(c.name)).map((c) => c.id));
  const out: string[] = [];
  const add = (n: string) => {
    const v = n.trim();
    if (v && !out.some((o) => o.toLowerCase() === v.toLowerCase())) out.push(v);
  };
  for (const item of items) {
    if (!item.isAvailable || !drinkCats.has(item.categoryId)) continue;
    const head = (item.description ?? "").split("(")[0] ?? "";
    const brands = head.split("/").map((b) => b.replace(/-/g, " ").trim()).filter(Boolean);
    if (brands.length >= 2) brands.forEach(add);
    else add(item.name);
  }
  return out;
}

/**
 * True when every choice the combo needs has been made. A choice with nothing
 * to pick from on this menu (e.g. no beverages listed) is not required, so a
 * thin menu never blocks the sale.
 */
export function isComboComplete(
  spec: ComboSpec,
  sel: ComboSelection,
  available: { pizzas: Record<PizzaTier, string[]>; beverages: string[] }
): boolean {
  const has = (tier: PizzaTier | null) => tier !== null && available.pizzas[tier].length > 0;
  if (spec.kind === "HALF_N_HALF") {
    return (!has(spec.firstTier) || sel.left !== "") && (!has(spec.secondTier) || sel.right !== "");
  }
  if (has(spec.firstTier) && sel.pizza === "") return false;
  if (spec.needsBeverage && available.beverages.length > 0 && sel.beverage === "") return false;
  return true;
}

/** Kitchen/bill modifier lines for the combo choices, e.g. "L: Margherita | R: Farmhouse", "Pizza: …", "Drink: …". */
export function comboModifiers(spec: ComboSpec, sel: ComboSelection): string[] {
  const out: string[] = [];
  if (spec.kind === "HALF_N_HALF") {
    if (sel.left || sel.right) out.push(`L: ${sel.left || "?"} | R: ${sel.right || "?"}`);
    return out;
  }
  if (spec.firstTier && sel.pizza) out.push(`Pizza: ${sel.pizza}`);
  if (spec.needsBeverage && sel.beverage) out.push(`Drink: ${sel.beverage}`);
  return out;
}

/** Reads combo choices back out of a cart line's modifiers; `rest` is the other modifiers. */
export function parseComboModifiers(modifiers: string[]): { selection: ComboSelection; rest: string[] } {
  const selection: ComboSelection = { left: "", right: "", pizza: "", beverage: "" };
  const rest: string[] = [];
  for (const mod of modifiers) {
    let used = false;
    // Older POS lines join parts with " | " in a single modifier
    for (const part of mod.split("|").map((p) => p.trim())) {
      const m = /^(L|R|Pizza|Drink):\s*(.+)$/.exec(part);
      if (!m) continue;
      used = true;
      const v = m[2]!.trim();
      if (m[1] === "L") selection.left = v;
      else if (m[1] === "R") selection.right = v;
      else if (m[1] === "Pizza") selection.pizza = v;
      else selection.beverage = v;
    }
    if (!used) rest.push(mod);
  }
  return { selection, rest };
}
