/** Invented restaurant for the demo POS. Nothing here comes from a real branch. */
import Database from "better-sqlite3";
import { createHash } from "node:crypto";

/** The same id on every reset, so an open app keeps working. */
const id = (name) => {
  const h = createHash("sha256").update(`a9-demo:${name}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

export const OUTLET_ID = id("outlet");
export const ORGANIZATION_ID = id("organization");
// A waiter only: no public login may change prices, printers or settings
export const DEMO_USER = { id: id("user"), name: "Demo Captain", role: "WAITER" };

const sizes = (s, m, l) => [{ name: "Small", price: s }, { name: "Medium", price: m }, { name: "Large", price: l }];
// [name, description, price or sizes, vegetarian]
const MENU = {
  Starters: [
    ["Tomato Basil Soup", "Slow-cooked tomatoes with fresh basil.", 160, true],
    ["Crispy Corn", "Fried sweet corn with pepper and spring onion.", 190, true],
    ["Loaded Potato Wedges", "Baked wedges with cheese sauce.", 210, true],
    ["Chicken Skewers", "Grilled chicken with herb dip.", 290, false],
  ],
  Salads: [
    ["Garden Salad", "Lettuce, cucumber, tomato and lemon dressing.", 180, true],
    ["Greek Salad", "Olives, feta, cucumber and oregano.", 240, true],
  ],
  Mains: [
    ["Classic Margherita", "Tomato sauce, mozzarella and basil.", sizes(260, 380, 520), true],
    ["Farmhouse Pizza", "Onion, capsicum, tomato and mushroom.", sizes(310, 440, 590), true],
    ["Smoky Chicken Pizza", "Smoked chicken, onion and barbecue sauce.", sizes(360, 510, 680), false],
    ["Creamy Mushroom Pasta", "Penne in a white mushroom sauce.", 320, true],
    ["Veg Burger", "Vegetable patty, lettuce and house sauce.", 220, true],
    ["Grilled Fish", "Fish fillet with lemon butter and vegetables.", 460, false],
  ],
  Desserts: [
    ["Chocolate Brownie", "Warm brownie with vanilla ice cream.", 190, true],
    ["Fruit Bowl", "Seasonal cut fruit.", 150, true],
  ],
  Drinks: [
    ["Fresh Lime Soda", "Sweet, salted or mixed.", 90, true],
    ["Iced Coffee", "Cold coffee with milk.", 150, true],
    ["Mineral Water", "One litre bottle.", 40, true],
  ],
};

const TABLES = [
  ["T1", 2, "Indoor"], ["T2", 2, "Indoor"], ["T3", 4, "Indoor"], ["T4", 4, "Indoor"], ["T5", 6, "Indoor"],
  ["T6", 6, "Indoor"], ["P1", 4, "Patio"], ["P2", 4, "Patio"], ["P3", 6, "Patio"], ["P4", 8, "Patio"],
];

export function seedDatabase(file, pin) {
  const db = new Database(file);
  db.pragma("busy_timeout = 5000");
  const now = new Date().toISOString();
  const insert = (table, row) => {
    const keys = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map((k) => `@${k}`).join(", ")})`).run(row);
  };
  db.transaction(() => {
    insert("local_users", { ...DEMO_USER, pin, is_active: 1 });
    Object.entries(MENU).forEach(([category, items], c) => {
      insert("menu_categories", { id: id(category), outlet_id: OUTLET_ID, name: category, sort_order: c + 1, is_active: 1 });
      items.forEach(([name, description, price, veg], i) =>
        insert("menu_items", {
          id: id(name), category_id: id(category), outlet_id: OUTLET_ID, name, description,
          price: Array.isArray(price) ? price[0].price : price,
          variants: Array.isArray(price) ? JSON.stringify(price) : null,
          gst_rate: "5", is_veg: veg ? 1 : 0, is_available: 1, sort_order: c * 100 + i + 1, created_at: now, updated_at: now,
        }));
    });
    insert("addon_groups", {
      id: id("extras"), outlet_id: OUTLET_ID, name: "Extras",
      category_ids: JSON.stringify([id("Mains")]), menu_item_ids: "[]", sort_order: 1, is_active: 1,
    });
    [["Extra Cheese", 60], ["Olives", 40], ["Mushrooms", 50]].forEach(([name, price], i) =>
      insert("addon_options", { id: id(name), group_id: id("extras"), name, price, max_qty: 3, is_available: 1, sort_order: i + 1 }));
    TABLES.forEach(([name, capacity, section], i) =>
      insert("dining_tables", { id: id(`table ${name}`), outlet_id: OUTLET_ID, name, capacity, section, status: "AVAILABLE", sort_order: i + 1 }));
    insert("table_reservations", {
      id: id("reservation"), outlet_id: OUTLET_ID, table_id: id("table P4"), customer_name: "Sample Guest",
      reservation_time: new Date(Date.now() + 26 * 3_600_000).toISOString(), duration_mins: 90, status: "ACTIVE", created_at: now, updated_at: now,
    });
  })();
  db.close();
}

/** Running orders, made through the POS itself so that totals and tickets are right. */
export async function seedOrders(base, pin) {
  let token = null;
  const call = async (route, body, method = "POST") => {
    const res = await fetch(base + route, {
      method,
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok || json.success === false) throw new Error(`${route}: ${res.status} ${json.message}`);
    return json.token ? json : json.data;
  };
  token = (await call("/api/auth/pin-login", { pin, userId: DEMO_USER.id })).token;

  const dishes = Object.values(MENU).flat();
  const line = (name, quantity) => {
    const price = dishes.find((d) => d[0] === name)[2];
    const size = Array.isArray(price) ? price[1] : null;
    return { menuItemId: id(name), menuItemName: name, quantity, gstRate: "5", unitPrice: size ? size.price : price, ...(size ? { variantName: size.name } : {}) };
  };
  const order = async (table, paxCount, lines, ticketStatus) => {
    const o = await call("/api/orders", {
      orderMode: table ? "DINE_IN" : "TAKEAWAY", ...(table ? { tableId: id(`table ${table}`) } : {}),
      waiterId: DEMO_USER.id, waiterName: DEMO_USER.name, paxCount,
    });
    await call(`/api/orders/${o.id}/items`, { items: lines });
    const kot = await call(`/api/orders/${o.id}/kot`, {});
    if (ticketStatus) await call(`/api/kots/${kot.kotId}/status`, { status: ticketStatus }, "PATCH");
    return o;
  };
  await order("T2", 2, [line("Tomato Basil Soup", 2), line("Classic Margherita", 1)]);
  await order("T5", 5, [line("Farmhouse Pizza", 2), line("Crispy Corn", 1), line("Fresh Lime Soda", 5)], "IN_PROGRESS");
  await order("P1", 3, [line("Veg Burger", 3), line("Iced Coffee", 2)], "READY");
  const paid = await order(null, 1, [line("Creamy Mushroom Pasta", 1), line("Mineral Water", 1)], "READY");
  await call(`/api/orders/${paid.id}/checkout`, { paymentMode: "CASH" });
}
