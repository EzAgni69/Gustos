/**
 * Gusto API Gateway — Per-branch stock
 *
 * Inventory items are a shared catalogue; each branch's quantity lives in
 * `outlet_stock`. Every change goes through `moveStock`, which applies an
 * atomic `current_stock + Δ` (creating the branch's row on first use) and
 * writes the matching stock transaction.
 */

import { and, eq, sql } from "drizzle-orm";
import * as schema from "@gusto/db-schema/cloud";
import type { db as Db } from "../db/index.js";

type Executor = Pick<typeof Db, "insert" | "select" | "update" | "query">;
type StockTxType = (typeof schema.stockTransactionTypeEnum.enumValues)[number];

export interface StockMove {
  organizationId: string;
  outletId: string;
  inventoryItemId: string;
  /** Positive adds stock, negative removes it */
  delta: number;
  type: StockTxType;
  notes?: string | null;
  orderId?: string | null;
}

/** Apply one stock movement at one branch. Returns the branch's new balance. */
export async function moveStock(tx: Executor, move: StockMove): Promise<{ currentStock: number; minimumStock: number }> {
  const delta = String(Math.round(move.delta * 1000) / 1000);
  const [row] = await tx
    .insert(schema.outletStock)
    .values({
      organizationId: move.organizationId,
      outletId: move.outletId,
      inventoryItemId: move.inventoryItemId,
      currentStock: delta,
      // a branch's first row inherits the catalogue's reorder level
      minimumStock: sql`coalesce((select ${schema.inventoryItems.minimumStock} from ${schema.inventoryItems} where ${schema.inventoryItems.id} = ${move.inventoryItemId}), 0)`,
    })
    .onConflictDoUpdate({
      target: [schema.outletStock.outletId, schema.outletStock.inventoryItemId],
      set: {
        currentStock: sql`${schema.outletStock.currentStock} + excluded.current_stock`,
        updatedAt: new Date(),
      },
    })
    .returning({ currentStock: schema.outletStock.currentStock, minimumStock: schema.outletStock.minimumStock });

  await tx.insert(schema.stockTransactions).values({
    organizationId: move.organizationId,
    outletId: move.outletId,
    inventoryItemId: move.inventoryItemId,
    orderId: move.orderId ?? null,
    type: move.type,
    quantityChange: delta,
    balanceAfter: row!.currentStock,
    notes: move.notes ?? null,
  });

  return { currentStock: Number(row!.currentStock), minimumStock: Number(row!.minimumStock) };
}

/** Set a branch's reorder level (creates its stock row at zero if needed). */
export async function setMinimumStock(
  tx: Executor,
  organizationId: string,
  outletId: string,
  inventoryItemId: string,
  minimumStock: number
): Promise<void> {
  await tx
    .insert(schema.outletStock)
    .values({ organizationId, outletId, inventoryItemId, currentStock: "0", minimumStock: String(minimumStock) })
    .onConflictDoUpdate({
      target: [schema.outletStock.outletId, schema.outletStock.inventoryItemId],
      set: { minimumStock: String(minimumStock), updatedAt: new Date() },
    });
}

/** A branch's current balance of one item (0 when it has never held any). */
export async function branchBalance(tx: Executor, outletId: string, inventoryItemId: string): Promise<number> {
  const row = await tx.query.outletStock.findFirst({
    where: and(eq(schema.outletStock.outletId, outletId), eq(schema.outletStock.inventoryItemId, inventoryItemId)),
    columns: { currentStock: true },
  });
  return Number(row?.currentStock ?? 0);
}
