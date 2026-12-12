/**
 * Gusto POS Local Server — Sequence Service
 *
 * Manages daily-resetting order and KOT number sequences.
 * Uses the `sequences` table in SQLite.
 */

import { eq, and } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import * as schema from "@gusto/db-schema/local";
import { db } from "../db/index.js";
import { generateOrderNumber, generateKOTNumber } from "@gusto/core-logic";

const OUTLET_ID = process.env.OUTLET_ID || "local-outlet";

/**
 * This branch's bill prefix, set by the owner in the ERP (Outlets) and pulled
 * with the outlet config. Every branch has its own, so bill and order numbers
 * never repeat across branches. Null until the first sync.
 */
export function getBranchBillPrefix(): string | null {
  // Only this branch's own row: never borrow another branch's prefix
  const row = db
    .select({ billPrefix: schema.outletConfig.billPrefix })
    .from(schema.outletConfig)
    .where(eq(schema.outletConfig.outletId, OUTLET_ID))
    .get();
  const prefix = row?.billPrefix?.trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  return prefix || null;
}

function getTodayKey(): string {
  const d = new Date();
  return (
    d.getFullYear().toString() +
    (d.getMonth() + 1).toString().padStart(2, "0") +
    d.getDate().toString().padStart(2, "0")
  );
}

function getNextSequence(prefix: string): number {
  const dateKey = getTodayKey();
  const seqId = `${prefix}-${dateKey}`;

  const existing = db
    .select()
    .from(schema.sequences)
    .where(eq(schema.sequences.id, seqId))
    .get();

  if (existing) {
    const nextVal = existing.currentValue + 1;
    db.update(schema.sequences)
      .set({ currentValue: nextVal })
      .where(eq(schema.sequences.id, seqId))
      .run();
    return nextVal;
  }

  // First sequence of the day
  db.insert(schema.sequences)
    .values({ id: seqId, currentValue: 1, dateKey })
    .run();
  return 1;
}

/**
 * Get the next order number for today. The counter starts again at 1 on
 * each new day (sequences are keyed by date).
 * Format: <branch prefix>-DDMMYYYY-XXXX
 */
export function getNextOrderNumber(outletPrefix?: string): string {
  const seq = getNextSequence("order");
  return generateOrderNumber(outletPrefix ?? getBranchBillPrefix() ?? "OUT", seq);
}

/**
 * Get the next KOT number for today.
 * Format: KOT-XXXX
 */
export function getNextKOTNumber(): string {
  const seq = getNextSequence("kot");
  return generateKOTNumber(seq);
}

/**
 * Get the next invoice number for today. The counter starts again at 1 on
 * each new day.
 * Format: INV-<branch prefix>-DDMMYYYY-XXXX (INV-DDMMYYYY-XXXX before the first sync)
 */
export function getNextInvoiceNumber(): string {
  const seq = getNextSequence("invoice");
  const d = new Date();
  const dateKey =
    d.getDate().toString().padStart(2, "0") +
    (d.getMonth() + 1).toString().padStart(2, "0") +
    d.getFullYear().toString();
  const prefix = getBranchBillPrefix();
  const num = seq.toString().padStart(4, "0");
  return prefix ? `INV-${prefix}-${dateKey}-${num}` : `INV-${dateKey}-${num}`;
}
