/**
 * Gusto POS Local Server — Order Snapshot Sync
 *
 * Keeps the Cloud ERP's copy of every order identical to the local SQLite copy.
 *
 * The granular sync events (ORDER_CREATED, ORDER_COMPLETED, …) only cover a few
 * lifecycle moments; items added from the POS or Captain app, KOT/status changes,
 * discounts and implicit cancellations never reached the cloud, so the ERP showed
 * those orders with ₹0 and no items. An ORDER_SNAPSHOT carries the full order
 * (header, items, invoice) and the sync-worker upserts it idempotently.
 *
 * - queueOrderSnapshot(orderId): called whenever an order changes. Coalesces with
 *   any not-yet-pushed snapshot of the same order so bursts produce one push.
 * - reconcileOrderSnapshots(): periodic + startup sweep. Compares a content hash of
 *   every local order with the hash last pushed successfully, and re-queues any
 *   that differ. This also backfills historical orders that were never synced.
 */

import { createHash } from "crypto";
import { eq, and, inArray, like, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import * as schema from "@gusto/db-schema/local";
import { db } from "../db/index.js";
import { atomic } from "../db/tx.js";

export const ORDER_SNAPSHOT_EVENT = "ORDER_SNAPSHOT";
const HASH_KEY_PREFIX = "order-snap:";

/**
 * WHERE term: this outbox event is a snapshot of `orderId` (its payload starts
 * with {"orderId":"<id>"). Order ids are UUIDs, so the term compares a fixed
 * 49-character prefix that the sync_outbox_payload_key_idx expression index
 * covers: a direct lookup instead of scanning every unsent event, which took
 * ~100 ms per order change once a shop had been offline for a while.
 */
const SNAPSHOT_KEY_LENGTH = 49; // {"orderId":" (12) + UUID (36) + " (1)

function isSnapshotOf(orderId: string) {
  const key = `{"orderId":${JSON.stringify(orderId)}`;
  if (key.length === SNAPSHOT_KEY_LENGTH) {
    return sql`substr(${schema.syncOutbox.payload}, 1, 49) = ${key}`;
  }
  return sql`substr(${schema.syncOutbox.payload}, 1, ${key.length}) = ${key}`;
}

function parseJson<T>(value: string | null | undefined): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

/**
 * Build the full snapshot of an order from local SQLite (without snapshotAt).
 */
export function buildOrderSnapshot(orderId: string): Record<string, unknown> | null {
  const order = db.select().from(schema.orders).where(eq(schema.orders.id, orderId)).get();
  if (!order) return null;

  const items = db
    .select()
    .from(schema.orderItems)
    .where(eq(schema.orderItems.orderId, orderId))
    .all();

  const invoice = db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.orderId, orderId))
    .get();

  const table = order.tableId
    ? db.select().from(schema.diningTables).where(eq(schema.diningTables.id, order.tableId)).get()
    : undefined;

  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    outletId: order.outletId,
    organizationId: order.organizationId,
    tableId: order.tableId,
    tableName: table?.name ?? null,
    orderMode: order.orderMode,
    status: order.status,
    subtotal: order.subtotal,
    discountAmount: order.discountAmount,
    discountType: order.discountType,
    discountValue: order.discountValue,
    discountLabel: order.discountLabel,
    taxAmount: order.taxAmount,
    totalAmount: order.totalAmount,
    paymentMode: order.paymentMode,
    paymentSubMethod: order.paymentSubMethod,
    paymentSplits: order.paymentSplits,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    waiterName: order.waiterName,
    cashierName: order.cashierName,
    tokenNumbers: order.tokenNumbers,
    paxCount: order.paxCount,
    notes: order.notes,
    isComplimentary: order.isComplimentary,
    complimentaryReason: order.complimentaryReason,
    mergedIntoOrderId: order.mergedIntoOrderId,
    createdAt: order.createdAt,
    items: items.map((i) => ({
      id: i.id,
      menuItemId: i.menuItemId,
      menuItemName: i.menuItemName,
      variantName: i.variantName,
      quantity: i.quantity,
      unitPrice: i.unitPrice,
      gstRate: i.gstRate,
      modifiers: i.modifiers,
      addOns: i.addOns,
      notes: i.notes,
      status: i.status,
      kotId: i.kotId, // lets the cloud tell fired items from unsent ones
    })),
    invoice: invoice
      ? {
          invoiceNumber: invoice.invoiceNumber,
          receiptStatus: invoice.receiptStatus,
          subtotal: invoice.subtotal,
          discountAmount: invoice.discountAmount,
          cgstRate: invoice.cgstRate,
          cgstAmount: invoice.cgstAmount,
          sgstRate: invoice.sgstRate,
          sgstAmount: invoice.sgstAmount,
          totalQuantity: invoice.totalQuantity,
          totalAmount: invoice.totalAmount,
          paymentMode: invoice.paymentMode,
          paymentSubMethod: invoice.paymentSubMethod,
          paymentSplits: invoice.paymentSplits,
          isPaid: invoice.isPaid,
          createdAt: invoice.createdAt,
        }
      : null,
  };
}

function hashSnapshot(snapshot: Record<string, unknown>): string {
  return createHash("sha1").update(JSON.stringify(snapshot)).digest("hex");
}

function getPushedHash(orderId: string): string | null {
  const row = db
    .select()
    .from(schema.syncMeta)
    .where(eq(schema.syncMeta.id, HASH_KEY_PREFIX + orderId))
    .get();
  return row?.lastSyncTimestamp ?? null;
}

/**
 * Record that a snapshot with this hash reached the cloud.
 * Called by the outbox pusher after a successful push.
 */
export function markOrderSnapshotPushed(payloadJson: string): void {
  const payload = parseJson<Record<string, unknown> & { snapshotHash?: string; orderId?: string }>(payloadJson);
  if (!payload?.orderId || !payload.snapshotHash) return;

  const id = HASH_KEY_PREFIX + payload.orderId;
  const now = new Date().toISOString();
  const existing = db.select().from(schema.syncMeta).where(eq(schema.syncMeta.id, id)).get();
  if (existing) {
    db.update(schema.syncMeta)
      .set({ lastSyncTimestamp: payload.snapshotHash, updatedAt: now })
      .where(eq(schema.syncMeta.id, id))
      .run();
  } else {
    db.insert(schema.syncMeta)
      .values({ id, lastSyncTimestamp: payload.snapshotHash, updatedAt: now })
      .run();
  }
}

/**
 * Queue (or refresh) an ORDER_SNAPSHOT outbox event for this order.
 * Returns true if something was queued/refreshed.
 */
export function queueOrderSnapshot(orderId: string, force = false): boolean {
  const snapshot = buildOrderSnapshot(orderId);
  if (!snapshot) return false;

  // Coalesce with a snapshot of this order that has not been pushed yet
  const pending = db
    .select({ id: schema.syncOutbox.id, payload: schema.syncOutbox.payload })
    .from(schema.syncOutbox)
    .where(
      and(
        eq(schema.syncOutbox.eventType, ORDER_SNAPSHOT_EVENT),
        inArray(schema.syncOutbox.status, ["PENDING", "FAILED"]),
        isSnapshotOf(orderId)
      )
    )
    .get();

  const waiting = pending ? { id: pending.id, hash: snapshotHashOf(pending.payload) } : undefined;
  return queueIfChanged(snapshot, waiting, () => getPushedHash(orderId), force);
}

/**
 * Queue `snapshot` unless the cloud already has it (or it is already queued).
 * `pending` is this order's unsent snapshot event, if any.
 */
function queueIfChanged(
  snapshot: Record<string, unknown>,
  pending: { id: string; hash: string | null } | undefined,
  pushedHash: () => string | null,
  force: boolean
): boolean {
  const snapshotHash = hashSnapshot(snapshot);

  if (pending) {
    if (pending.hash === snapshotHash && !force) return false;
    // Replace it with a new event instead of changing it in place: it may be on
    // its way right now, or have arrived with its answer lost. The cloud ignores
    // an event id it has already seen, so the newer state needs its own.
    db.delete(schema.syncOutbox)
      .where(and(eq(schema.syncOutbox.id, pending.id), inArray(schema.syncOutbox.status, ["PENDING", "FAILED"])))
      .run();
  } else if (pushedHash() === snapshotHash && !force) {
    return false;
  }

  db.insert(schema.syncOutbox)
    .values({
      id: uuid(),
      eventType: ORDER_SNAPSHOT_EVENT,
      payload: JSON.stringify({ ...snapshot, snapshotHash, snapshotAt: new Date().toISOString() }),
      status: "PENDING",
      retryCount: 0,
      createdAt: new Date().toISOString(),
    })
    .run();
  return true;
}

/**
 * Queue a snapshot and try to push right away. Safe to call from anywhere —
 * failures are logged, never thrown, so they cannot break the POS flow.
 */
export function syncOrderToCloud(orderId: string | null | undefined): void {
  if (!orderId) return;
  try {
    if (queueOrderSnapshot(orderId)) {
      import("./realtime-uplink.service.js")
        .then(({ flushOutbox }) => flushOutbox())
        .catch(() => {});
    }
  } catch (err) {
    console.warn(`[OrderSync] Could not queue snapshot for order ${orderId}:`, err);
  }
}

const ORDER_ID_PREFIX = /^\{"orderId":"([^"]+)"/;
const SNAPSHOT_HASH = /"snapshotHash":"([0-9a-f]+)"/;

/** The snapshotHash of a queued snapshot payload, without parsing the whole order. */
function snapshotHashOf(payload: string): string | null {
  // queueIfChanged writes snapshotHash right before snapshotAt, at the end
  return SNAPSHOT_HASH.exec(payload.slice(-200))?.[1] ?? SNAPSHOT_HASH.exec(payload)?.[1] ?? null;
}

const yieldToPos = () => new Promise((resolve) => setImmediate(resolve));
let reconcileRunning = false;

/**
 * Sweep all local orders and queue snapshots for any whose cloud copy is out of date.
 * Also backfills historical orders that were never fully synced.
 *
 * It is a safety net — every change already queues a snapshot via
 * syncOrderToCloud — and must stay cheap as history grows:
 * - `full: false` (every few minutes) checks orders from the last
 *   RECONCILE_RECENT_DAYS plus older ones the cloud never confirmed and that
 *   have no snapshot waiting; `full: true` (at start-up and daily) checks all.
 * - The unsent snapshots and last-pushed hashes are loaded once per run, not
 *   looked up per order (that scanned the whole outbox for every order and
 *   froze the POS once history and an offline outbox grew).
 * - Work runs in small batches, one transaction each, handing the event loop
 *   back between them so billing and the kitchen screens never stall.
 */
export const RECONCILE_RECENT_DAYS = 7;

export async function reconcileOrderSnapshots(
  batchSize = 50,
  { full = true }: { full?: boolean } = {}
): Promise<number> {
  if (reconcileRunning) return 0; // a slow run must not overlap the next one
  reconcileRunning = true;
  try {
    // Unsent snapshots, read a page at a time and kept as (event id, hash) only:
    // while the internet is down this can be every order the shop ever took.
    const pendingByOrder = new Map<string, { id: string; hash: string | null }>();
    const PAGE = 2000;
    for (let afterRowid = 0; ; ) {
      const rows = db
        .select({ rowid: sql<number>`rowid`, id: schema.syncOutbox.id, payload: schema.syncOutbox.payload })
        .from(schema.syncOutbox)
        .where(
          and(
            sql`rowid > ${afterRowid}`,
            eq(schema.syncOutbox.eventType, ORDER_SNAPSHOT_EVENT),
            inArray(schema.syncOutbox.status, ["PENDING", "FAILED"])
          )
        )
        .orderBy(sql`rowid`)
        .limit(PAGE)
        .all();
      for (const row of rows) {
        const orderId = ORDER_ID_PREFIX.exec(row.payload)?.[1];
        if (orderId) pendingByOrder.set(orderId, { id: row.id, hash: snapshotHashOf(row.payload) });
      }
      if (rows.length < PAGE) break;
      afterRowid = rows[rows.length - 1]!.rowid;
      await yieldToPos();
    }

    const pushedByOrder = new Map<string, string>();
    const pushedRows = db
      .select({ id: schema.syncMeta.id, hash: schema.syncMeta.lastSyncTimestamp })
      .from(schema.syncMeta)
      .where(like(schema.syncMeta.id, `${HASH_KEY_PREFIX}%`))
      .all();
    for (const row of pushedRows) {
      if (row.hash) pushedByOrder.set(row.id.slice(HASH_KEY_PREFIX.length), row.hash);
    }

    const started = Date.now();
    // Recent sweep: recent orders, plus older ones the cloud never confirmed and
    // that have no snapshot waiting (a change to an order replaces its waiting
    // snapshot at once, so those need no re-check while the cloud is away).
    const since = new Date(Date.now() - RECONCILE_RECENT_DAYS * 86_400_000).toISOString();
    const orderIds = db
      .select({ id: schema.orders.id, createdAt: schema.orders.createdAt })
      .from(schema.orders)
      .all()
      .filter((o) => full || o.createdAt >= since || (!pushedByOrder.has(o.id) && !pendingByOrder.has(o.id)));
    let queued = 0;
    for (let i = 0; i < orderIds.length; i += batchSize) {
      // One transaction per batch: one disk commit instead of one per queued snapshot
      atomic(() => {
        for (const { id } of orderIds.slice(i, i + batchSize)) {
          try {
            const snapshot = buildOrderSnapshot(id);
            if (snapshot && queueIfChanged(snapshot, pendingByOrder.get(id), () => pushedByOrder.get(id) ?? null, false)) {
              queued++;
            }
          } catch (err) {
            console.warn(`[OrderSync] Reconcile failed for order ${id}:`, err);
          }
        }
      });
      if (i + batchSize < orderIds.length) await yieldToPos();
    }
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    if (queued > 0 || Date.now() - started > 5000) {
      console.log(
        `[OrderSync] ${full ? "Full" : "Recent"} sweep: ${orderIds.length} order(s) in ${seconds}s, queued ${queued} snapshot(s)`
      );
    }
    return queued;
  } finally {
    reconcileRunning = false;
  }
}

/**
 * Stop syncing an order to the cloud (it was deleted in the ERP): drop any
 * unsent snapshot and record the current state as already pushed, so the
 * reconciler doesn't recreate it. A later local change would sync it again.
 */
export function suppressOrderSnapshot(orderId: string): void {
  db.delete(schema.syncOutbox)
    .where(
      and(
        eq(schema.syncOutbox.eventType, ORDER_SNAPSHOT_EVENT),
        inArray(schema.syncOutbox.status, ["PENDING", "FAILED"]),
        isSnapshotOf(orderId)
      )
    )
    .run();

  const snapshot = buildOrderSnapshot(orderId);
  if (!snapshot) return;
  markOrderSnapshotPushed(JSON.stringify({ orderId, snapshotHash: hashSnapshot(snapshot) }));
}
