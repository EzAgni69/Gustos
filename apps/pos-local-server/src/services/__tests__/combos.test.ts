/**
 * Combos & Half N Half specials (shared by the POS and Captain customizers):
 * recognised by name and offered the live menu's pizzas and beverages, with
 * cloud-style (UUID) ids — not the old hardcoded "cat-pizza-reg" ones.
 */

import { describe, it, expect } from "vitest";
import {
  comboBeverageChoices,
  comboModifiers,
  detectCombo,
  isComboComplete,
  parseComboModifiers,
  pizzaChoicesByTier,
} from "@gusto/core-logic";

const categories = [
  { id: "5aa53373", name: "Regular Pizzas" },
  { id: "fb728bde", name: "Premium Pizzas" },
  { id: "17cb63b9", name: "Refreshments" },
  { id: "49c3f4ca", name: "Combos & Specials" },
];
const item = (name: string, categoryId: string, extra: { isAvailable?: boolean; description?: string } = {}) => ({
  name,
  categoryId,
  isAvailable: extra.isAvailable ?? true,
  description: extra.description ?? null,
});
const items = [
  item("Margherita", "5aa53373"),
  item("Farmhouse", "5aa53373"),
  item("Sold Out Veggie", "5aa53373", { isAvailable: false }),
  item("Pesto Pizza", "fb728bde"),
  item("Pemari", "fb728bde"),
  item("Cold Drinks", "17cb63b9", { description: "Coke/Diet-Coke/Thumbs-Up/Sprite (Served With Glass, Ice) 330 ml Canister." }),
  item("Mojito", "17cb63b9", { description: "With Fresh Orange Nectar And Mint Leaves In Sprite" }),
  item("Regular Half N Half Pizza", "49c3f4ca"),
];

describe("detectCombo", () => {
  it("recognises the menu.md specials by name", () => {
    expect(detectCombo("Regular Half N Half Pizza")).toMatchObject({ kind: "HALF_N_HALF", firstTier: "REGULAR", secondTier: "REGULAR" });
    expect(detectCombo("Premium Half & Half Pizza")).toMatchObject({ kind: "HALF_N_HALF", firstTier: "PREMIUM", secondTier: "PREMIUM" });
    expect(detectCombo("Cross Half N Half Pizza")).toMatchObject({ kind: "HALF_N_HALF", firstTier: "REGULAR", secondTier: "PREMIUM" });
    expect(detectCombo("Regular Pizza Combo")).toMatchObject({ kind: "PIZZA_COMBO", firstTier: "REGULAR", needsBeverage: true });
    expect(detectCombo("Premium Pizza Combo")).toMatchObject({ kind: "PIZZA_COMBO", firstTier: "PREMIUM" });
    expect(detectCombo("Pesto Pizza Combo")).toMatchObject({ kind: "PIZZA_COMBO", firstTier: null, needsBeverage: true });
    expect(detectCombo("Pesto Pizza")).toBeNull();
    expect(detectCombo("Margherita")).toBeNull();
  });
});

describe("menu choices", () => {
  it("offers available pizzas per tier and beverages, expanding bundled brands", () => {
    expect(pizzaChoicesByTier(items, categories)).toEqual({ REGULAR: ["Margherita", "Farmhouse"], PREMIUM: ["Pesto Pizza", "Pemari"] });
    expect(comboBeverageChoices(items, categories)).toEqual(["Coke", "Diet Coke", "Thumbs Up", "Sprite", "Mojito"]);
  });
});

describe("combo selections", () => {
  const available = { pizzas: pizzaChoicesByTier(items, categories), beverages: comboBeverageChoices(items, categories) };
  const empty = { left: "", right: "", pizza: "", beverage: "" };

  it("requires every choice the special needs", () => {
    const hnh = detectCombo("Cross Half N Half Pizza")!;
    expect(isComboComplete(hnh, { ...empty, left: "Margherita" }, available)).toBe(false);
    expect(isComboComplete(hnh, { ...empty, left: "Margherita", right: "Pemari" }, available)).toBe(true);

    const reg = detectCombo("Regular Pizza Combo")!;
    expect(isComboComplete(reg, { ...empty, beverage: "Coke" }, available)).toBe(false);
    expect(isComboComplete(reg, { ...empty, pizza: "Farmhouse", beverage: "Coke" }, available)).toBe(true);

    const pesto = detectCombo("Pesto Pizza Combo")!;
    expect(isComboComplete(pesto, empty, available)).toBe(false);
    expect(isComboComplete(pesto, { ...empty, beverage: "Sprite" }, available)).toBe(true);
    // Nothing to pick from → not required
    expect(isComboComplete(pesto, empty, { pizzas: { REGULAR: [], PREMIUM: [] }, beverages: [] })).toBe(true);
  });

  it("round-trips through cart modifiers, including the old single-line POS form", () => {
    const reg = detectCombo("Regular Pizza Combo")!;
    const mods = comboModifiers(reg, { ...empty, pizza: "Farmhouse", beverage: "Coke" });
    expect(mods).toEqual(["Pizza: Farmhouse", "Drink: Coke"]);
    expect(parseComboModifiers([...mods, "Jain"])).toEqual({
      selection: { ...empty, pizza: "Farmhouse", beverage: "Coke" },
      rest: ["Jain"],
    });

    const hnh = detectCombo("Regular Half N Half Pizza")!;
    expect(comboModifiers(hnh, { ...empty, left: "Margherita", right: "Farmhouse" })).toEqual(["L: Margherita | R: Farmhouse"]);
    expect(parseComboModifiers(["Pizza: Farmhouse | Drink: Coke", "Less spicy"]).selection).toMatchObject({ pizza: "Farmhouse", beverage: "Coke" });
  });
});
