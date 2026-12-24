/**
 * Gusto POS Local Server — Cloud Sync Service
 *
 * Periodically pulls updates from the cloud API gateway and
 * applies them to the local SQLite database. This enables
 * menu, table, user, and outlet config changes made in the
 * web-admin to propagate to the local POS.
 *
 * Sync interval is configurable via CLOUD_SYNC_INTERVAL_MS env var.
 * Default: 60 seconds.
 *
 * Mode: Permissive — if the cloud is unreachable, the POS continues
 * operating with its cached local data.
 */

import { and, eq, inArray } from "drizzle-orm";
import * as schema from "@gusto/db-schema/local";
import { db } from "../db/index.js";
import { hasLiveItems, openOrdersOnTable } from "./order.service.js";

const OUTLET_ID = process.env.OUTLET_ID || "local-outlet";
const ORGANIZATION_ID = process.env.ORGANIZATION_ID || "";
const API_GATEWAY_URL = process.env.API_GATEWAY_URL || "http://localhost:3001";
const POS_API_KEY = process.env.POS_API_KEY || "";
const SYNC_INTERVAL_MS = Number(process.env.CLOUD_SYNC_INTERVAL_MS ?? 60_000);

// If explicitly disabled or gateway URL is empty/placeholder, skip cloud sync entirely
const CLOUD_SYNC_ENABLED =
  process.env.CLOUD_SYNC_ENABLED !== "false" &&
  !!API_GATEWAY_URL &&
  API_GATEWAY_URL !== "";

let syncIntervalHandle: ReturnType<typeof setInterval> | null = null;
let isSyncing = false;
/** The ERP changed something while we were already fetching: that fetch may have missed it */
let syncAgain = false;
let consecutiveFailures = 0;
const MAX_SILENT_FAILURES = 3; // After this many failures, go silent
let hasLoggedOfflineMode = false;

// Callback to notify connected devices when data changes
let onSyncComplete: ((changes: SyncChangeSummary) => void) | null = null;

export interface SyncChangeSummary {
  menuCategoriesUpdated: number;
  menuCategoriesPruned: number;
  menuItemsUpdated: number;
  menuItemsPruned: number;
  /** Add-on groups/options differ from what was stored locally */
  addOnsUpdated: boolean;
  diningTablesUpdated: number;
  diningTablesPruned: number;
  usersUpdated: number;
  usersPruned: number;
  outletConfigUpdated: boolean;
  timestamp: string;
}

// ─── Add-on mirroring ───

type AddOnGroupRow = typeof schema.addOnGroups.$inferSelect;
type AddOnOptionRow = typeof schema.addOnOptions.$inferSelect;

function jsonOrNull(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  return JSON.stringify(v);
}

/** Cloud pull payload → local rows. Malformed entries are skipped. */
function addOnRowsFromCloud(raw: any[]): { groups: AddOnGroupRow[]; options: AddOnOptionRow[] } {
  const groups: AddOnGroupRow[] = [];
  const options: AddOnOptionRow[] = [];
  for (const g of raw) {
    if (!g || typeof g.id !== "string" || typeof g.name !== "string") continue;
    groups.push({
      id: g.id,
      outletId: String(g.outletId ?? OUTLET_ID),
      name: g.name,
      categoryIds: jsonOrNull(g.categoryIds) ?? "[]",
      menuItemIds: jsonOrNull(g.menuItemIds) ?? "[]",
      variantNames: jsonOrNull(g.variantNames) ?? "[]",
      maxSelections: Number(g.maxSelections) >= 1 ? Math.floor(Number(g.maxSelections)) : null,
      sortOrder: Number(g.sortOrder) || 0,
      isActive: g.isActive !== false,
    });
    for (const o of Array.isArray(g.options) ? g.options : []) {
      const price = Number(o?.price);
      if (!o || typeof o.id !== "string" || typeof o.name !== "string" || !Number.isFinite(price)) continue;
      options.push({
        id: o.id,
        groupId: g.id,
        name: o.name,
        price,
        variantPrices: jsonOrNull(o.variantPrices),
        maxQty: Math.max(1, Number(o.maxQty) || 1),
        isAvailable: o.isAvailable !== false,
        sortOrder: Number(o.sortOrder) || 0,
      });
    }
  }
  return { groups, options };
}

/** Order-independent fingerprint, so an unchanged pull doesn't rewrite or re-notify. */
function addOnSnapshot(rows: { groups: AddOnGroupRow[]; options: AddOnOptionRow[] }): string {
  const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return JSON.stringify({
    g: [...rows.groups].sort(byId).map((g) => [g.id, g.outletId, g.name, g.categoryIds, g.menuItemIds, g.variantNames, g.maxSelections, g.sortOrder, !!g.isActive]),
    o: [...rows.options].sort(byId).map((o) => [o.id, o.groupId, o.name, o.price, o.variantPrices, o.maxQty, !!o.isAvailable, o.sortOrder]),
  });
}

const GST_RATES = ["0", "5", "12", "18", "28"];
const str = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const int = (v: unknown, fallback: number) => (Number.isFinite(Number(v)) && v !== null ? Math.trunc(Number(v)) : fallback);

/**
 * One unusable row in a download must not stop the rest (new prices, new staff)
 * from arriving. Such rows are left out, and what the POS already has for them
 * stays; `ids` still lists them, so they are not mistaken for deleted ones.
 */
function usableRows(raw: any, sort: (row: any) => any | null): { rows: any[]; ids: Set<string>; skipped: number } | null {
  if (!Array.isArray(raw)) return null;
  const ids = new Set<string>();
  const rows: any[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object" || !str(row.id)) continue;
    ids.add(row.id);
    const good = sort(row);
    if (good) rows.push(good);
  }
  return { rows, ids, skipped: raw.length - rows.length };
}

function checkPull(data: any) {
  const now = new Date().toISOString();
  const text = (v: unknown) => (typeof v === "string" ? v : null);
  const outletId = (v: unknown) => (str(v) ? v : OUTLET_ID);
  const categories = usableRows(data.menuCategories, (c) =>
    str(c.name) ? { ...c, outletId: outletId(c.outletId), sortOrder: int(c.sortOrder, 0), isActive: c.isActive !== false } : null
  );
  const known = new Set<string>([
    ...(categories?.rows.map((c) => c.id) ?? []),
    ...db.select({ id: schema.menuCategories.id }).from(schema.menuCategories).all().map((c) => c.id),
  ]);
  const items = usableRows(data.menuItems, (i) => {
    const price = i.price === null || i.price === "" ? NaN : Number(i.price);
    const gstRate = String(i.gstRate ?? "");
    if (!str(i.name) || !Number.isFinite(price) || price < 0 || !GST_RATES.includes(gstRate) || !known.has(i.categoryId)) return null;
    return {
      ...i, price, gstRate, outletId: outletId(i.outletId), description: text(i.description), sortOrder: int(i.sortOrder, 0),
      isVeg: i.isVeg !== false, isAvailable: i.isAvailable !== false, createdAt: text(i.createdAt) ?? now, updatedAt: text(i.updatedAt) ?? now,
    };
  });
  const tables = usableRows(data.diningTables, (t) =>
    str(t.name) ? { ...t, outletId: outletId(t.outletId), capacity: int(t.capacity, 4), section: text(t.section), sortOrder: int(t.sortOrder, 0) } : null
  );
  const users = usableRows(data.users, (u) => (str(u.name) && str(u.role) ? u : null));
  const skipped = [categories, items, tables, users].reduce((n, r) => n + (r?.skipped ?? 0), 0);
  if (skipped > 0) console.warn(`[CloudSync] ⚠️ Left out ${skipped} unusable row(s) of the download`);
  return { categories, items, tables, users };
}

/** Items switched on or off here that the cloud has not heard about yet: ours counts. */
function availabilityNotYetSent(): Set<string> {
  const rows = db
    .select({ payload: schema.syncOutbox.payload })
    .from(schema.syncOutbox)
    .where(and(inArray(schema.syncOutbox.status, ["PENDING", "FAILED"]), eq(schema.syncOutbox.eventType, "MENU_ITEM_AVAILABILITY")))
    .all();
  return new Set(rows.map((r) => /"menuItemId":"([^"]+)"/.exec(r.payload)?.[1] ?? ""));
}

/**
 * Get the last sync timestamp from local SQLite.
 */
function getLastSyncTimestamp(): string | null {
  const row = db
    .select()
    .from(schema.syncMeta)
    .where(eq(schema.syncMeta.id, "cloud-pull"))
    .get();

  return row?.lastSyncTimestamp ?? null;
}

/**
 * Update the last sync timestamp in local SQLite.
 */
function setLastSyncTimestamp(timestamp: string): void {
  const existing = db
    .select()
    .from(schema.syncMeta)
    .where(eq(schema.syncMeta.id, "cloud-pull"))
    .get();

  if (existing) {
    db.update(schema.syncMeta)
      .set({ lastSyncTimestamp: timestamp, updatedAt: new Date().toISOString() })
      .where(eq(schema.syncMeta.id, "cloud-pull"))
      .run();
  } else {
    db.insert(schema.syncMeta)
      .values({
        id: "cloud-pull",
        lastSyncTimestamp: timestamp,
        updatedAt: new Date().toISOString(),
      })
      .run();
  }
}

/**
 * Pull updates from the cloud and apply to local SQLite.
 * If fullSync is true, ignores lastSyncTimestamp and reconciles all items and categories.
 */
export async function pullFromCloud(fullSync = false): Promise<SyncChangeSummary | null> {
  if (!CLOUD_SYNC_ENABLED) {
    if (!hasLoggedOfflineMode) {
      console.log("[CloudSync] Cloud sync disabled — operating in standalone offline mode");
      hasLoggedOfflineMode = true;
    }
    return null;
  }

  if (isSyncing) {
    if (fullSync) syncAgain = true;
    return null;
  }

  isSyncing = true;

  try {
    let since = fullSync ? null : getLastSyncTimestamp();
    const queryParams = new URLSearchParams({ outletId: OUTLET_ID });
    if (since) queryParams.set("since", since);

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (POS_API_KEY) {
      headers["X-POS-API-Key"] = POS_API_KEY;
    }

    const fetchPull = async (params: URLSearchParams) => {
      const response = await fetch(
        `${API_GATEWAY_URL}/api/v1/sync/pull?${params}`,
        { headers, signal: AbortSignal.timeout(10_000) }
      );

      if (!response.ok) {
        console.warn(`[CloudSync] Pull failed with status ${response.status}`);
        return null;
      }

      const result = (await response.json()) as { success: boolean; data: any };
      if (!result.success || !result.data) {
        console.warn("[CloudSync] Pull returned unsuccessful response");
        return null;
      }
      return result.data;
    };

    let data = await fetchPull(queryParams);
    if (!data) return null;

    // An incremental pull only returns menu items modified since `since`, but the
    // category list is always complete. If the category set changed (categories
    // added or removed in the ERP), pruning would delete local items and new
    // categories would arrive empty — so fall back to a full pull.
    if (since && Array.isArray(data.menuCategories)) {
      const cloudCatIds = new Set<string>(data.menuCategories.map((c: any) => c?.id).filter(str));
      const localCatIds = new Set<string>(
        db.select({ id: schema.menuCategories.id }).from(schema.menuCategories).all().map((c) => c.id)
      );
      const categorySetChanged =
        cloudCatIds.size !== localCatIds.size ||
        [...cloudCatIds].some((id) => !localCatIds.has(id));
      if (categorySetChanged) {
        console.log("[CloudSync] Menu category set changed — performing full pull");
        since = null;
        data = await fetchPull(new URLSearchParams({ outletId: OUTLET_ID }));
        if (!data) return null;
      }
    }
    const pulled = checkPull(data);
    const keepAvailability = availabilityNotYetSent();
    const summary: SyncChangeSummary = {
      menuCategoriesUpdated: 0,
      menuCategoriesPruned: 0,
      menuItemsUpdated: 0,
      menuItemsPruned: 0,
      addOnsUpdated: false,
      diningTablesUpdated: 0,
      diningTablesPruned: 0,
      usersUpdated: 0,
      usersPruned: 0,
      outletConfigUpdated: false,
      timestamp: data.lastSyncTimestamp,
    };

    // Apply changes in a transaction
    db.transaction((tx) => {
      // 1. Reconcile menu categories (cloudCategories is always the full authoritative list for the outlet)
      if (pulled.categories && pulled.categories.rows.length > 0) {
        const cloudCatIds = pulled.categories.ids;
        const localCats = tx.select().from(schema.menuCategories).all();

        // Prune local categories that no longer exist in cloud
        for (const locCat of localCats) {
          if (!cloudCatIds.has(locCat.id)) {
            // Delete items under this stale category first
            const deleted = tx.delete(schema.menuItems)
              .where(eq(schema.menuItems.categoryId, locCat.id))
              .run();
            summary.menuItemsPruned += deleted.changes;

            tx.delete(schema.menuCategories)
              .where(eq(schema.menuCategories.id, locCat.id))
              .run();
            summary.menuCategoriesPruned++;
            console.log(`[CloudSync] 🗑️ Pruned obsolete category: "${locCat.name}" (${locCat.id})`);
          }
        }

        // Upsert cloud categories
        for (const cat of pulled.categories.rows) {
          const existing = tx.select().from(schema.menuCategories)
            .where(eq(schema.menuCategories.id, cat.id)).get();
          if (existing) {
            // Unchanged rows are not counted, so devices are only told to
            // refresh when something really changed.
            if (existing.name === cat.name && existing.sortOrder === cat.sortOrder && existing.isActive === Boolean(cat.isActive)) {
              continue;
            }
            tx.update(schema.menuCategories)
              .set({
                name: cat.name,
                sortOrder: cat.sortOrder,
                isActive: cat.isActive,
              })
              .where(eq(schema.menuCategories.id, cat.id))
              .run();
          } else {
            tx.insert(schema.menuCategories)
              .values({
                id: cat.id,
                outletId: cat.outletId,
                name: cat.name,
                sortOrder: cat.sortOrder,
                isActive: cat.isActive,
              })
              .run();
          }
          summary.menuCategoriesUpdated++;
        }
      }

      // 2. Upsert and reconcile menu items
      if (pulled.items && pulled.items.rows.length > 0) {
        // If full sync (no since query), prune any local items not present in cloud
        if (!since) {
          const cloudItemIds = pulled.items.ids;
          const localItems = tx.select().from(schema.menuItems).all();
          for (const locItem of localItems) {
            if (!cloudItemIds.has(locItem.id)) {
              tx.delete(schema.menuItems)
                .where(eq(schema.menuItems.id, locItem.id))
                .run();
              summary.menuItemsPruned++;
              console.log(`[CloudSync] 🗑️ Pruned obsolete menu item: "${locItem.name}" (${locItem.id})`);
            }
          }
        }

        for (const item of pulled.items.rows) {
          const existing = tx.select().from(schema.menuItems)
            .where(eq(schema.menuItems.id, item.id)).get();
          const variantsStr = item.variants
            ? typeof item.variants === "string"
              ? item.variants
              : JSON.stringify(item.variants)
            : null;

          if (existing) {
            tx.update(schema.menuItems)
              .set({
                categoryId: item.categoryId,
                name: item.name,
                description: item.description,
                variants: variantsStr,
                price: item.price,
                gstRate: item.gstRate,
                isVeg: item.isVeg,
                isAvailable: keepAvailability.has(item.id) ? existing.isAvailable : item.isAvailable,
                sortOrder: item.sortOrder,
                updatedAt: item.updatedAt,
              })
              .where(eq(schema.menuItems.id, item.id))
              .run();
          } else {
            tx.insert(schema.menuItems)
              .values({
                id: item.id,
                categoryId: item.categoryId,
                outletId: item.outletId,
                name: item.name,
                description: item.description,
                variants: variantsStr,
                price: item.price,
                gstRate: item.gstRate,
                isVeg: item.isVeg,
                isAvailable: item.isAvailable,
                sortOrder: item.sortOrder,
                createdAt: item.createdAt,
                updatedAt: item.updatedAt,
              })
              .run();
          }
          summary.menuItemsUpdated++;
        }
      }

      // Safeguard: prune any orphaned local items whose categoryId does not exist in menu_categories
      const validCategoryIds = new Set(
        tx.select({ id: schema.menuCategories.id }).from(schema.menuCategories).all().map((c) => c.id)
      );
      const remainingItems = tx.select().from(schema.menuItems).all();
      for (const item of remainingItems) {
        if (!validCategoryIds.has(item.categoryId)) {
          tx.delete(schema.menuItems).where(eq(schema.menuItems.id, item.id)).run();
          summary.menuItemsPruned++;
          console.log(`[CloudSync] 🗑️ Pruned orphan item without category: "${item.name}" (${item.id})`);
        }
      }

      // 2b. Add-ons — the cloud sends the complete list on every pull, so the
      // local copy is replaced whenever it differs. A cloud without add-on
      // support omits the field and the local copy is left as it is.
      if (Array.isArray(data.addOnGroups)) {
        const incoming = addOnRowsFromCloud(data.addOnGroups);
        const current = {
          groups: tx.select().from(schema.addOnGroups).all(),
          options: tx.select().from(schema.addOnOptions).all(),
        };
        if (addOnSnapshot(incoming) !== addOnSnapshot(current)) {
          tx.delete(schema.addOnOptions).run();
          tx.delete(schema.addOnGroups).run();
          for (const g of incoming.groups) tx.insert(schema.addOnGroups).values(g).run();
          for (const o of incoming.options) tx.insert(schema.addOnOptions).values(o).run();
          summary.addOnsUpdated = true;
          console.log(`[CloudSync] Add-ons updated: ${incoming.groups.length} groups, ${incoming.options.length} options`);
        }
      }

      // 3. Reconcile dining tables (cloud is authoritative for this outlet's tables)
      // An empty list is treated as "no data", as for menu and staff.
      if (pulled.tables && pulled.tables.rows.length > 0) {
        const cloudTableIds = pulled.tables.ids;
        const localTables = tx.select().from(schema.diningTables)
          .where(eq(schema.diningTables.outletId, OUTLET_ID))
          .all();

        // Map matching cloud tables by name to handle migrating local dummy table IDs to authoritative cloud UUIDs
        const cloudTablesByName = new Map<string, any>(pulled.tables.rows.map((t: any) => [t.name, t]));

        // Local tables that no longer exist in cloud (by ID)
        // (one with an unpaid bill stays until that is settled, or the bill would drop off the floor plan)
        const staleLocalTables = localTables.filter(
          (t) => !cloudTableIds.has(t.id) && (cloudTablesByName.has(t.name) || !openOrdersOnTable(t.id).some((o) => hasLiveItems(o.id)))
        );

        // Carry over live local state (OCCUPIED / current order) to the matching cloud table
        // BEFORE the cloud rows are inserted, so the insert below picks it up.
        for (const locTable of staleLocalTables) {
          const matchingCloudTable = cloudTablesByName.get(locTable.name);
          if (matchingCloudTable) {
            matchingCloudTable.preservedStatus = locTable.status;
            matchingCloudTable.preservedCurrentOrderId = locTable.currentOrderId;
          }
        }

        // Upsert cloud tables FIRST. Rows referencing stale local tables (orders,
        // reservations) are re-pointed below, and SQLite enforces foreign keys
        // immediately (foreign_keys = ON), so the target rows must already exist.
        for (const table of pulled.tables.rows) {
          const existing = tx.select().from(schema.diningTables)
            .where(eq(schema.diningTables.id, table.id)).get();

          const initialStatus = table.preservedStatus || table.status || "AVAILABLE";
          // Floor-plan layout is owned by the ERP; older cloud builds don't send it.
          const layout = {
            posX: typeof table.posX === "number" ? table.posX : null,
            posY: typeof table.posY === "number" ? table.posY : null,
            width: typeof table.width === "number" ? table.width : 2,
            height: typeof table.height === "number" ? table.height : 2,
            shape: table.shape === "ROUND" ? "ROUND" : "SQUARE",
          };
          const initialOrderId = table.preservedCurrentOrderId || null;

          if (existing) {
            // Respect active local order if currently occupied locally
            // The POS owns occupancy: OCCUPIED is never taken from the cloud (its
            // copy is a delayed echo of ours and would resurrect a table that was
            // just paid), and a locally occupied table is never overridden. The
            // ERP may still mark a free table RESERVED / CLEANING, or free one it
            // had marked that way.
            const cloudStatus = typeof table.status === "string" ? table.status : existing.status;
            const erpManaged = ["RESERVED", "CLEANING"];
            const nextStatus =
              existing.status !== "OCCUPIED" &&
              cloudStatus !== "OCCUPIED" &&
              (erpManaged.includes(cloudStatus) || erpManaged.includes(existing.status))
                ? cloudStatus
                : existing.status;

            if (
              existing.name === table.name &&
              existing.capacity === table.capacity &&
              (existing.section ?? null) === (table.section ?? null) &&
              existing.sortOrder === table.sortOrder &&
              existing.status === nextStatus &&
              existing.posX === layout.posX &&
              existing.posY === layout.posY &&
              existing.width === layout.width &&
              existing.height === layout.height &&
              existing.shape === layout.shape
            ) {
              continue;
            }
            tx.update(schema.diningTables)
              .set({
                name: table.name,
                capacity: table.capacity,
                status: nextStatus,
                section: table.section,
                sortOrder: table.sortOrder,
                ...layout,
              })
              .where(eq(schema.diningTables.id, table.id))
              .run();
          } else {
            tx.insert(schema.diningTables)
              .values({
                id: table.id,
                outletId: table.outletId,
                name: table.name,
                capacity: table.capacity,
                status: initialStatus,
                currentOrderId: initialOrderId,
                section: table.section,
                sortOrder: table.sortOrder,
                ...layout,
              })
              .run();
          }
          summary.diningTablesUpdated++;
        }

        // Now prune local tables that no longer exist in cloud, re-pointing any
        // dependent rows first so the delete does not violate foreign keys.
        for (const locTable of staleLocalTables) {
          const matchingCloudTable = cloudTablesByName.get(locTable.name);
          if (matchingCloudTable) {
            // Migrate local orders + reservations from the old local table ID to the authoritative cloud table ID
            tx.update(schema.orders)
              .set({ tableId: matchingCloudTable.id })
              .where(eq(schema.orders.tableId, locTable.id))
              .run();
            tx.update(schema.tableReservations)
              .set({ tableId: matchingCloudTable.id })
              .where(eq(schema.tableReservations.tableId, locTable.id))
              .run();
            console.log(`[CloudSync] 🔄 Migrated local table "${locTable.name}" from ${locTable.id} -> ${matchingCloudTable.id}`);
          } else {
            // Table was removed in the ERP: detach orders, drop its reservations (table_id is NOT NULL)
            tx.update(schema.orders)
              .set({ tableId: null })
              .where(eq(schema.orders.tableId, locTable.id))
              .run();
            const droppedReservations = tx.delete(schema.tableReservations)
              .where(eq(schema.tableReservations.tableId, locTable.id))
              .run();
            if (droppedReservations.changes > 0) {
              console.warn(`[CloudSync] ⚠️ Dropped ${droppedReservations.changes} reservation(s) on removed table "${locTable.name}"`);
            }
          }

          tx.delete(schema.diningTables)
            .where(eq(schema.diningTables.id, locTable.id))
            .run();
          summary.diningTablesPruned++;
          console.log(`[CloudSync] 🗑️ Pruned obsolete dining table: "${locTable.name}" (${locTable.id})`);
        }
      }

      // 4. Reconcile local users (PIN-based auth, cloud is authoritative)
      // An empty list is treated as "no data" — wiping every local login would
      // lock the restaurant out of its own POS.
      if (pulled.users && pulled.users.rows.length > 0) {
        const cloudUserIds = pulled.users.ids;
        const localUsers = tx.select().from(schema.localUsers).all();

        // Prune local users that no longer exist in cloud (e.g. mock users, stale removed accounts)
        for (const locUser of localUsers) {
          if (!cloudUserIds.has(locUser.id)) {
            tx.delete(schema.localUsers)
              .where(eq(schema.localUsers.id, locUser.id))
              .run();
            summary.usersPruned++;
            console.log(`[CloudSync] 🗑️ Pruned obsolete / mock local user: "${locUser.name}" (${locUser.id})`);
          }
        }

        // Upsert cloud users. A user without a PIN cannot sign in on the POS:
        // they are stored inactive with an unguessable placeholder rather than
        // a default PIN, which would be a shared back door.
        for (const user of pulled.users.rows) {
          const hasPin = typeof user.pin === "string" && /^\d{4,8}$/.test(user.pin);
          const values = {
            name: user.name,
            pin: hasPin ? (user.pin as string) : `!nopin-${user.id}`,
            role: user.role,
            isActive: hasPin && Boolean(user.isActive),
          };
          const existing = tx.select().from(schema.localUsers)
            .where(eq(schema.localUsers.id, user.id)).get();
          if (existing) {
            if (
              existing.name === values.name &&
              existing.pin === values.pin &&
              existing.role === values.role &&
              existing.isActive === values.isActive
            ) {
              continue;
            }
            tx.update(schema.localUsers).set(values).where(eq(schema.localUsers.id, user.id)).run();
          } else {
            tx.insert(schema.localUsers).values({ id: user.id, ...values }).run();
          }
          summary.usersUpdated++;
        }
      }

      // 5. Upsert outlet config
      if (str(data.outletConfig?.outletId) && str(data.outletConfig?.outletName)) {
        const cfg = data.outletConfig;
        const existing = tx.select().from(schema.outletConfig)
          .where(eq(schema.outletConfig.outletId, cfg.outletId)).get();
        if (existing) {
          tx.update(schema.outletConfig)
            .set({
              outletName: cfg.outletName,
              address: cfg.address ?? "",
              phone: cfg.phone,
              gstNumber: cfg.gstNumber,
              ...(cfg.fssaiLicenseNo !== undefined ? { fssaiLicenseNo: cfg.fssaiLicenseNo } : {}),
              ...(cfg.greetingMessage ? { greetingMessage: cfg.greetingMessage } : {}),
              // Older gateways don't send the flag: keep what we have
              ...(typeof cfg.requireDeletionApproval === "boolean"
                ? { requireDeletionApproval: cfg.requireDeletionApproval }
                : {}),
              ...(cfg.billPrefix !== undefined ? { billPrefix: cfg.billPrefix || null } : {}),
              updatedAt: new Date().toISOString(),
            })
            .where(eq(schema.outletConfig.outletId, cfg.outletId))
            .run();
        } else {
          tx.insert(schema.outletConfig)
            .values({
              id: `config-${cfg.outletId}`,
              outletId: cfg.outletId,
              outletName: cfg.outletName,
              address: cfg.address ?? "",
              phone: cfg.phone,
              gstNumber: cfg.gstNumber,
              requireDeletionApproval: cfg.requireDeletionApproval === true,
              billPrefix: cfg.billPrefix || null,
              updatedAt: new Date().toISOString(),
            })
            .run();
        }
        if (existing && typeof cfg.requireDeletionApproval === "boolean" && !!existing.requireDeletionApproval !== cfg.requireDeletionApproval) {
          console.log(`[CloudSync] Main-branch approval for deletions is now ${cfg.requireDeletionApproval ? "ON" : "OFF"}`);
        }
        summary.outletConfigUpdated = true;
      }
    });

    // Update sync timestamp
    if (str(data.lastSyncTimestamp)) setLastSyncTimestamp(data.lastSyncTimestamp);

    const hasChanges =
      summary.menuCategoriesUpdated > 0 ||
      summary.menuCategoriesPruned > 0 ||
      summary.menuItemsUpdated > 0 ||
      summary.menuItemsPruned > 0 ||
      summary.diningTablesUpdated > 0 ||
      summary.diningTablesPruned > 0 ||
      summary.usersUpdated > 0 ||
      summary.usersPruned > 0 ||
      summary.addOnsUpdated ||
      summary.outletConfigUpdated;

    if (hasChanges) {
      console.log(
        `[CloudSync] ✅ Pulled: ${summary.menuItemsUpdated} items (pruned ${summary.menuItemsPruned}), ` +
        `${summary.menuCategoriesUpdated} categories (pruned ${summary.menuCategoriesPruned}), ` +
        `${summary.diningTablesUpdated} tables (pruned ${summary.diningTablesPruned}), ` +
        `${summary.usersUpdated} users (pruned ${summary.usersPruned})`
      );
      // Notify connected devices
      onSyncComplete?.(summary);
    }

    // Reset failure counter on success
    consecutiveFailures = 0;
    hasLoggedOfflineMode = false;

    return summary;
  } catch (err) {
    consecutiveFailures++;

    // Only log errors for the first few failures; after that, go silent to avoid log spam
    if (consecutiveFailures <= MAX_SILENT_FAILURES) {
      if (err instanceof Error && err.name === "TimeoutError") {
        console.warn("[CloudSync] ⏱️ Cloud API timed out — POS continues with cached data");
      } else {
        console.warn("[CloudSync] ❌ Cloud sync failed:", err instanceof Error ? err.message : err);
      }
    } else if (consecutiveFailures === MAX_SILENT_FAILURES + 1) {
      console.log(
        `[CloudSync] Cloud gateway unreachable after ${MAX_SILENT_FAILURES} attempts — ` +
        `operating in standalone offline mode. Suppressing further warnings.`
      );
    }
    // else: stay silent

    return null;
  } finally {
    isSyncing = false;
    if (syncAgain) {
      syncAgain = false;
      void pullFromCloud(true);
    }
  }
}

/**
 * Start the periodic cloud sync poller.
 */
export function startCloudSyncPoller(
  callback?: (changes: SyncChangeSummary) => void
): void {
  if (callback) {
    onSyncComplete = callback;
  }

  console.log(
    `[CloudSync] Starting cloud sync poller (interval: ${SYNC_INTERVAL_MS / 1000}s, outlet: ${OUTLET_ID})`
  );
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(OUTLET_ID)) {
    console.error(
      `[CloudSync] ⚠️ OUTLET_ID "${OUTLET_ID}" is not a branch id. Set OUTLET_ID in .env to this branch's id ` +
        "(ERP → Outlets → copy ID) or the cloud will refuse this POS."
    );
  }

  // Initial sync after a short delay (let server boot first)
  setTimeout(() => {
    pullFromCloud().catch(() => {});
  }, 5_000);

  // Periodic sync (config from the ERP + ERP edits to our orders)
  syncIntervalHandle = setInterval(() => {
    pullFromCloud().catch(() => {});
    import("./cloud-commands.service.js")
      .then(({ pullCloudCommands }) => pullCloudCommands())
      .catch(() => {});
  }, SYNC_INTERVAL_MS);
}

/**
 * Stop the cloud sync poller.
 */
export function stopCloudSyncPoller(): void {
  if (syncIntervalHandle) {
    clearInterval(syncIntervalHandle);
    syncIntervalHandle = null;
    console.log("[CloudSync] Poller stopped");
  }
}

/**
 * Trigger an immediate sync (for manual refresh button in POS UI).
 */
export async function triggerManualSync(): Promise<SyncChangeSummary | null> {
  console.log("[CloudSync] Manual sync triggered");
  return pullFromCloud(true);
}
