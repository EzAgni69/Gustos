/**
 * Gusto POS Local Server — Menu Routes
 *
 * Menu data from local SQLite (synced from cloud), and marking dishes sold out.
 */

import { Router } from "express";
import { eq } from "drizzle-orm";
import * as schema from "@gusto/db-schema/local";
import { db } from "../db/index.js";
import { queueSyncEvent } from "../services/sync.service.js";
import { emitMenuUpdated } from "../socket/events.js";
import { requireRole } from "../middleware/auth.js";
import { checkPin } from "../services/pin.service.js";
import { queryText } from "../utils/input.js";
import { buildAddOnResolver } from "../services/addon.service.js";

const router = Router();

/**
 * GET /api/menu/categories
 * List active menu categories.
 */
router.get("/categories", (_req, res) => {
  const categories = db
    .select()
    .from(schema.menuCategories)
    .where(eq(schema.menuCategories.isActive, true))
    .orderBy(schema.menuCategories.sortOrder)
    .all();

  // Deduplicate by normalized category name as defensive safety guard
  const seenNames = new Set<string>();
  const uniqueCategories = categories.filter((cat) => {
    const key = cat.name.trim().toLowerCase();
    if (seenNames.has(key)) return false;
    seenNames.add(key);
    return true;
  });

  res.json({ success: true, data: uniqueCategories });
});

/**
 * GET /api/menu/items
 * List menu items with optional filters. Each item carries `addOns`: the
 * add-ons it can be ordered with (managed in the Cloud ERP), [] if none.
 */
router.get("/items", (req, res) => {
  const categoryId = queryText(req.query.categoryId);
  const { available } = req.query;

  const activeCategories = db
    .select({ id: schema.menuCategories.id })
    .from(schema.menuCategories)
    .where(eq(schema.menuCategories.isActive, true))
    .all();
  const activeCatIdSet = new Set(activeCategories.map((c) => c.id));

  let items;

  if (categoryId) {
    items = db
      .select()
      .from(schema.menuItems)
      .where(eq(schema.menuItems.categoryId, categoryId))
      .orderBy(schema.menuItems.sortOrder)
      .all();
  } else {
    items = db
      .select()
      .from(schema.menuItems)
      .orderBy(schema.menuItems.sortOrder)
      .all();
  }

  // Filter out any items belonging to missing or inactive categories
  items = items.filter((item) => activeCatIdSet.has(item.categoryId));

  // Filter by availability if requested
  if (available === "true") {
    items = items.filter((item) => item.isAvailable);
  }

  const addOnsFor = buildAddOnResolver();
  const itemsWithShortCode = items.map((item) => ({
    ...item,
    shortCode: String(item.sortOrder),
    addOns: addOnsFor(item),
  }));

  res.json({ success: true, data: itemsWithShortCode });
});

type MenuItem = typeof schema.menuItems.$inferSelect;

function findItem(id: string): MenuItem | undefined {
  return db.select().from(schema.menuItems).where(eq(schema.menuItems.id, id)).get();
}

/** Saves it, tells every screen, and the Cloud ERP. */
function setAvailability(item: MenuItem, isAvailable: boolean): void {
  db.update(schema.menuItems)
    .set({ isAvailable, updatedAt: new Date().toISOString() })
    .where(eq(schema.menuItems.id, item.id))
    .run();

  // POS, Captain apps and kitchen screens refresh their menu on this event
  emitMenuUpdated({ menuItemId: item.id, isAvailable });

  // Mirror to the Cloud ERP; otherwise the next full menu pull would revert it
  queueSyncEvent("MENU_ITEM_AVAILABILITY", {
    menuItemId: item.id,
    menuItemName: item.name,
    isAvailable,
    outletId: item.outletId,
    organizationId: process.env.ORGANIZATION_ID,
  });
}

/**
 * PATCH /api/menu/items/:id/availability
 * Toggle item availability (86'd / available). Managers and above only.
 * Body: { isAvailable?: boolean } — omitted toggles the current value.
 */
router.patch("/items/:id/availability", requireRole("MANAGER", "OWNER", "ADMIN", "SUPER_ADMIN"), (req, res) => {
  const { isAvailable } = (req.body ?? {}) as { isAvailable?: unknown };
  if (isAvailable !== undefined && typeof isAvailable !== "boolean") {
    res.status(400).json({ success: false, message: "isAvailable must be a boolean" });
    return;
  }

  const item = findItem(String(req.params.id));
  if (!item) {
    res.status(404).json({ success: false, message: "Menu item not found" });
    return;
  }

  const next = isAvailable ?? !item.isAvailable;
  setAvailability(item, next);
  res.json({
    success: true,
    data: { id: item.id, isAvailable: next },
    message: `Item ${next ? "available" : "86'd (unavailable)"}`,
  });
});

// ─── Kitchen screens ───
// They have no login: anyone in the kitchen may take a dish off sale, but
// putting it back takes a manager's PIN.

/**
 * GET /api/menu/kitchen
 * Dish names and whether they are on sale. No prices.
 */
router.get("/kitchen", (_req, res) => {
  const dishes = db
    .select({
      id: schema.menuItems.id,
      name: schema.menuItems.name,
      categoryId: schema.menuItems.categoryId,
      categoryName: schema.menuCategories.name,
      isAvailable: schema.menuItems.isAvailable,
    })
    .from(schema.menuItems)
    .innerJoin(schema.menuCategories, eq(schema.menuCategories.id, schema.menuItems.categoryId))
    .where(eq(schema.menuCategories.isActive, true))
    .orderBy(schema.menuCategories.sortOrder, schema.menuItems.sortOrder)
    .all();
  res.json({ success: true, data: dishes });
});

/** POST /api/menu/items/:id/sold-out — any kitchen screen */
router.post("/items/:id/sold-out", (req, res) => {
  const item = findItem(String(req.params.id));
  if (!item) {
    res.status(404).json({ success: false, message: "Menu item not found" });
    return;
  }
  if (item.isAvailable) setAvailability(item, false);
  res.json({ success: true, data: { id: item.id, isAvailable: false } });
});

/** POST /api/menu/items/:id/back-on-sale — Body: { pin } of a manager or above */
router.post("/items/:id/back-on-sale", (req, res) => {
  // Counted apart from logins, so typos in the kitchen don't block the counter
  const client = `kitchen:${req.ip ?? req.socket.remoteAddress ?? "unknown"}`;
  const approval = checkPin(client, (req.body as { pin?: unknown } | undefined)?.pin, { managersOnly: true });
  if (!approval.ok) {
    if (approval.retryAfterSeconds) res.setHeader("Retry-After", String(approval.retryAfterSeconds));
    res.status(approval.status).json({ success: false, message: approval.message });
    return;
  }
  const item = findItem(String(req.params.id));
  if (!item) {
    res.status(404).json({ success: false, message: "Menu item not found" });
    return;
  }
  if (!item.isAvailable) {
    setAvailability(item, true);
    console.log(`[Menu] ${item.name} put back on sale from the kitchen by ${approval.user.name}`);
  }
  res.json({ success: true, data: { id: item.id, isAvailable: true } });
});

export { router as menuRoutes };
