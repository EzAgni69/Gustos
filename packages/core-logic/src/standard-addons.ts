/**
 * Gusto — Standard add-ons from menu.md ("Add-Ons, Combos & General Policies").
 *
 * Loaded into the Cloud ERP by the seed script and "Load standard menu", and
 * into the POS local database by its dev seed. Category names match the
 * standard menu's category names.
 */

export interface StandardAddOnOption {
  name: string;
  /** Price for items without a size, or any size not in `variantPrices` */
  price: number;
  variantPrices: Record<string, number> | null;
  maxQty: number;
}

export interface StandardAddOnGroup {
  name: string;
  /** STANDARD_MENU_CATEGORIES names this group is offered on */
  categoryNames: string[];
  options: StandardAddOnOption[];
}

const SIZED = (small: number, large: number) => ({ '8"': small, '12"': large });

/** Categories that take toppings: everything made on the fresh dough, plus pasta. */
const TOPPING_CATEGORIES = ["Starters", "Sandwiches", "Calzones", "Regular Pizzas", "Premium Pizzas", "Pastas", "Combos & Specials"];
const PIZZA_CATEGORIES = ["Regular Pizzas", "Premium Pizzas", "Combos & Specials"];

const REGULAR_VEG = [
  "Capsicum", "Green Olives", "Black Olives", "Mushroom", "Onion", "Jalapenos",
  "Capers", "Baby Corn", "Sweet Corn", "Spinach", "Tomato", "Sun-dried Tomato",
];

export const STANDARD_ADDON_GROUPS: StandardAddOnGroup[] = [
  {
    name: "Regular Vegetable Add-Ons",
    categoryNames: TOPPING_CATEGORIES,
    // 50 / 100 by size; pasta (no size) is 50 per ingredient
    options: REGULAR_VEG.map((name) => ({ name, price: 50, variantPrices: SIZED(50, 100), maxQty: 2 })),
  },
  {
    name: "Premium Vegetable Add-Ons",
    categoryNames: TOPPING_CATEGORIES,
    options: ["Broccoli", "Zucchini"].map((name) => ({ name, price: 100, variantPrices: SIZED(100, 150), maxQty: 2 })),
  },
  {
    name: "Cheese Upgrades",
    categoryNames: PIZZA_CATEGORIES,
    options: [
      { name: "Periphery Cheese Burst", price: 250, variantPrices: SIZED(250, 350), maxQty: 1 },
      { name: "Full Cheese Burst", price: 400, variantPrices: SIZED(400, 500), maxQty: 1 },
      { name: "Ricotta Cheese", price: 150, variantPrices: SIZED(150, 200), maxQty: 1 },
      { name: "Gorgonzola Cheese", price: 150, variantPrices: SIZED(150, 200), maxQty: 1 },
      { name: "Cream Cheese", price: 100, variantPrices: SIZED(100, 150), maxQty: 1 },
    ],
  },
  {
    name: "Flat Rate Add-Ons",
    categoryNames: TOPPING_CATEGORIES,
    options: [
      { name: "Mozzarella", price: 100, variantPrices: null, maxQty: 2 },
      { name: "Parmesan", price: 150, variantPrices: null, maxQty: 2 },
      { name: "Burrata", price: 200, variantPrices: null, maxQty: 1 },
      { name: "Mozzarella di Bufala", price: 200, variantPrices: null, maxQty: 1 },
      { name: "Marinara Sauce", price: 100, variantPrices: null, maxQty: 2 },
      { name: "Pesto Sauce", price: 350, variantPrices: null, maxQty: 1 },
      { name: "Truffle Oil", price: 200, variantPrices: null, maxQty: 1 },
    ],
  },
];
