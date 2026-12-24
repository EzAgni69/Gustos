/**
 * Gusto Sync Worker — Building blocks shared by the order handlers
 */

import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import * as schema from "@gusto/db-schema/cloud";
import type { db } from "../db.js";
import { InvalidEventError } from "../errors.js";
import { isOutdated, markApplied, publish } from "../redis.js";
import { count, money, pick, text } from "../clean.js";
import { DEFAULT_ORG_ID, DEFAULT_OUTLET_ID, isUuid, menuItemResolver } from "./resolve.js";

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** One event from a till, with its identity checked and its times worked out. */
export interface PosEvent {
  type: string;
  payload: any;
  organizationId: string;
  outletId: string;
  /** When the gateway queued it: decides which of two events is newer (see redis.ts) */
  arrivedAt: number;
  /** When it happened by the till's clock, never later than its arrival */
  at: Date;
  /** Its row in sync_queue (see inbox.ts) */
  inboxId?: string;
  /** The stock job finishes this event and clears that row */
  stockPending?: boolean;
}

export function toPosEvent(type: string, payload: any, localTimestamp: unknown, arrivedAt: number): PosEvent {
  const parsed = typeof localTimestamp === "string" ? Date.parse(localTimestamp) : NaN;
  return {
    type,
    payload,
    organizationId: isUuid(payload.organizationId) ? payload.organizationId : DEFAULT_ORG_ID,
    outletId: isUuid(payload.outletId) ? payload.outletId : DEFAULT_OUTLET_ID,
    arrivedAt,
    at: new Date(Math.min(Number.isNaN(parsed) ? arrivedAt : parsed, arrivedAt)),
  };
}

export function requireUuid(value: unknown, what: string): string {
  if (!isUuid(value)) throw new InvalidEventError(`${what} is not a valid id: ${JSON.stringify(value)?.slice(0, 80)}`);
  return value.toLowerCase();
}

/** Hold a named lock until the transaction ends (works for rows that do not exist yet). */
export async function lock(tx: Tx, name: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${name}, 0))`);
}

export const ACTIVE_STATUSES = ["DRAFT", "PLACED", "IN_PROGRESS", "READY", "SERVED"] as const;
export const isActive = (s: string | null | undefined) => !!s && (ACTIVE_STATUSES as readonly string[]).includes(s);

export type StoredOrder = typeof schema.orders.$inferSelect;

export interface LockedOrder {
  order: StoredOrder | null;
  /** Any newer change was applied: writing the whole order now would undo it */
  outdated: boolean;
  /**
   * A newer full copy of the order was applied, which already contains this
   * event. Events that change one thing check this instead: two of them that
   * finish in the wrong order (item void, mode change) must both count.
   */
  superseded: boolean;
}

/**
 * Take an order for writing. Only one job at a time gets past this for the same
 * order, whether or not the cloud has it yet.
 */
export async function lockOrder(tx: Tx, ev: PosEvent, orderId: string): Promise<LockedOrder> {
  await lock(tx, `order:${orderId}`);
  const [order] = await tx.select().from(schema.orders).where(eq(schema.orders.id, orderId)).for("update");
  if (order && order.organizationId !== ev.organizationId) {
    throw new InvalidEventError(`Order ${orderId} belongs to a different organization — event rejected`);
  }
  const clocks = { event: ev.at, stored: order?.updatedAt };
  return {
    order: order ?? null,
    outdated: await isOutdated("order", orderId, ev.arrivedAt, clocks),
    superseded: await isOutdated("order-full", orderId, ev.arrivedAt, clocks),
  };
}

/** Call just before committing (see markApplied). `full`: the event describes the order's whole state. */
export async function markOrder(ev: PosEvent, orderId: string, { full }: { full: boolean }): Promise<void> {
  await markApplied("order", orderId, ev.arrivedAt);
  if (full) await markApplied("order-full", orderId, ev.arrivedAt);
}

/** The stored time never moves backwards, even when the till's clock does. */
export const laterOf = (at: Date, stored: Date | null | undefined) => (stored && stored > at ? stored : at);

// ─── Items ───

const GST_RATES = ["0", "5", "12", "18", "28"] as const;

/** Match POS lines to the cloud menu. Lines the menu does not know are returned as text for the notes. */
export async function mapItems(ev: PosEvent, orderStatus: string) {
  const lines: any[] = (Array.isArray(ev.payload.items) ? ev.payload.items : []).filter((i: unknown) => i && typeof i === "object");
  const resolve = await menuItemResolver(ev.organizationId, ev.outletId, lines);
  const unresolved: string[] = [];
  const items = new Map<string, Omit<typeof schema.orderItems.$inferInsert, "orderId">>();

  lines.forEach((i, index) => {
    const menuItemId = resolve(i);
    if (!menuItemId) {
      if (i.status !== "VOIDED") unresolved.push(`${i.quantity}x ${i.menuItemName ?? i.menuItemId}`);
      return;
    }
    const id = isUuid(i.id) ? i.id.toLowerCase() : undefined;
    // Keyed by id: a line listed twice is one line
    items.set(id ?? `#${index}`, {
      id,
      menuItemId,
      menuItemName: text(i.menuItemName, 255) ?? "Item",
      variantName: text(i.variantName, 255),
      quantity: count(i.quantity),
      unitPrice: money(i.unitPrice),
      gstRate: pick(GST_RATES, String(Number(i.gstRate))) ?? "5",
      modifiers: text(i.modifiers, 20_000),
      addOns: text(i.addOns, 20_000),
      notes: text(i.notes, 5_000),
      status: i.status === "VOIDED" ? "CANCELLED" : orderStatus === "COMPLETED" ? "COMPLETED" : "PLACED",
    });
  });
  return { items: [...items.values()], unresolved };
}

/**
 * Make the order's lines exactly `items`. A line keeps its id when it moves to
 * another order (merge, split), so the same id may still sit on another order:
 * whichever order heard from the till last keeps it.
 */
export async function replaceItems(tx: Tx, ev: PosEvent, orderId: string, items: Omit<typeof schema.orderItems.$inferInsert, "orderId">[]) {
  const ids = items.map((i) => i.id).filter(isUuid);
  const elsewhere = ids.length
    ? await tx
        .select({
          id: schema.orderItems.id,
          orderId: schema.orderItems.orderId,
          organizationId: schema.orders.organizationId,
          updatedAt: schema.orders.updatedAt,
        })
        .from(schema.orderItems)
        .innerJoin(schema.orders, eq(schema.orders.id, schema.orderItems.orderId))
        .where(and(inArray(schema.orderItems.id, ids), ne(schema.orderItems.orderId, orderId)))
    : [];

  const movedOn = new Set<string>();
  const takeOver: string[] = [];
  const foreign = new Set<string>();
  for (const row of elsewhere) {
    if (row.organizationId !== ev.organizationId) foreign.add(row.id);
    else if (await isOutdated("order-full", row.orderId, ev.arrivedAt, { event: ev.at, stored: row.updatedAt })) movedOn.add(row.id);
    else takeOver.push(row.id);
  }

  if (takeOver.length > 0) await tx.delete(schema.orderItems).where(inArray(schema.orderItems.id, takeOver));
  await tx.delete(schema.orderItems).where(eq(schema.orderItems.orderId, orderId));
  const rows = items
    .filter((i) => !i.id || !movedOn.has(i.id))
    .map((i) => ({ ...i, id: i.id && foreign.has(i.id) ? undefined : i.id, orderId }));
  if (rows.length > 0) await tx.insert(schema.orderItems).values(rows);
}

// ─── Dining tables ───

export interface TableChange {
  tableId: string;
  tableName: string;
  status: (typeof schema.diningTables.$inferSelect)["status"];
}

/**
 * Change a table's status unless a newer event already did. Returns the change, if any.
 *  - "set":     the till says so
 *  - "release": an order left the table; only frees it if it is occupied and no
 *               other open order sits there
 */
export async function changeTable(
  tx: Tx,
  ev: PosEvent,
  tableId: string,
  status: TableChange["status"],
  how: { mode: "set" } | { mode: "release"; orderId: string } = { mode: "set" }
): Promise<TableChange | null> {
  const [table] = await tx.select().from(schema.diningTables).where(eq(schema.diningTables.id, tableId)).for("update");
  if (!table || (await isOutdated("table", tableId, ev.arrivedAt))) return null;

  if (how.mode === "release") {
    const [other] = await tx
      .select({ id: schema.orders.id })
      .from(schema.orders)
      .where(
        and(
          eq(schema.orders.tableId, tableId),
          ne(schema.orders.id, how.orderId),
          inArray(schema.orders.status, [...ACTIVE_STATUSES])
        )
      )
      .limit(1);
    if (other) return null;
  }

  await markApplied("table", tableId, ev.arrivedAt);
  if (table.status === status || (how.mode === "release" && table.status !== "OCCUPIED")) return null;
  await tx.update(schema.diningTables).set({ status }).where(eq(schema.diningTables.id, tableId));
  return { tableId, tableName: table.name, status };
}

export function publishTables(ev: PosEvent, changes: (TableChange | null)[]): void {
  for (const change of changes) {
    if (change) publish("TABLE_STATUS_CHANGED", ev.organizationId, ev.outletId, change);
  }
}

// ─── Customers ───

/** Keep the last 10 digits (Indian mobile) so "+91 98765-43210" and "9876543210" match. */
function normalizePhone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const digits = value.replace(/\D/g, "");
  if (digits.length < 7) return null;
  return digits.length > 10 ? digits.slice(-10) : digits;
}

/**
 * Keep the customer's visits and spend equal to their paid orders. The order's
 * customerId doubles as the "already counted" marker, so a re-sent event never
 * counts twice and a bill voided later is taken off again.
 */
export async function countForCustomer(
  tx: Tx,
  ev: PosEvent,
  before: StoredOrder | null,
  after: { orderId: string; status: string; totalAmount: string; phone?: unknown; name?: unknown }
): Promise<void> {
  const add = (customerId: string, visits: number, spend: number) =>
    tx
      .update(schema.customers)
      .set({
        totalVisits: sql`greatest(0, ${schema.customers.totalVisits} + ${visits}::int)`,
        totalSpend: sql`greatest(0, ${schema.customers.totalSpend} + ${spend.toFixed(2)}::numeric)`,
        updatedAt: new Date(),
      })
      .where(eq(schema.customers.id, customerId));

  if (before?.customerId) {
    const counted = Number(before.totalAmount);
    if (after.status === "COMPLETED") {
      const difference = Number(after.totalAmount) - counted;
      if (Math.abs(difference) >= 0.005) await add(before.customerId, 0, difference);
    } else {
      await add(before.customerId, -1, -counted);
      await tx.update(schema.orders).set({ customerId: null }).where(eq(schema.orders.id, after.orderId));
    }
    return;
  }

  const phone = normalizePhone(after.phone);
  if (after.status !== "COMPLETED" || !phone) return;

  // Two bills for a new number at the same moment must not create two customers
  await lock(tx, `customer:${ev.organizationId}:${phone}`);
  let [customer] = await tx
    .select({ id: schema.customers.id })
    .from(schema.customers)
    .where(and(eq(schema.customers.organizationId, ev.organizationId), eq(schema.customers.phone, phone)))
    .orderBy(asc(schema.customers.createdAt))
    .limit(1);
  if (!customer) {
    [customer] = await tx
      .insert(schema.customers)
      .values({
        organizationId: ev.organizationId,
        phone,
        name: (typeof after.name === "string" && text(after.name.trim(), 255)) || "Guest",
      })
      .returning({ id: schema.customers.id });
  }
  await add(customer!.id, 1, Number(after.totalAmount));
  await tx.update(schema.orders).set({ customerId: customer!.id }).where(eq(schema.orders.id, after.orderId));
}
