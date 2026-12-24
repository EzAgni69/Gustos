/**
 * Gusto API Gateway — ERP → POS order commands
 *
 * Orders taken on the POS / Captain app live on the outlet's POS, which keeps
 * sending the cloud full snapshots of them. An edit made in the ERP would be
 * overwritten by the next snapshot, so instead the ERP queues a command in
 * `sync_queue`; the POS applies it locally and the resulting snapshot brings
 * the cloud back in line.
 */

import * as cloudSchema from "@gusto/db-schema/cloud";
import { publishSyncUpdate } from "./sync-publisher.js";
import type { Tx } from "./locks.js";

export const ORDER_COMMAND_EVENT = "ORDER_COMMAND";

export type OrderCommand =
  | { action: "UPDATE"; orderId: string; orderNumber: string; status?: string; notes?: string | null }
  | { action: "DELETE"; orderId: string; orderNumber: string };

/** Orders created in the ERP itself are numbered ORD-…; everything else came from a POS. */
export function isPosOrder(order: { orderNumber: string }): boolean {
  return !order.orderNumber.startsWith("ORD-");
}

/**
 * Queue a command for the outlet's POS, in the transaction that changes the
 * order: either both are saved or neither, so the ERP never shows a cancelled
 * order that the kitchen is still cooking. Call `nudgePos` after it is saved.
 */
export async function queueOrderCommand(tx: Pick<Tx, "insert">, outletId: string, command: OrderCommand): Promise<void> {
  await tx.insert(cloudSchema.syncQueue).values({
    outletId,
    eventType: ORDER_COMMAND_EVENT,
    payload: JSON.stringify({ ...command, issuedAt: new Date().toISOString() }),
    localTimestamp: new Date(),
    status: "PENDING",
  });
}

/** Have the POS fetch its commands now rather than at its next poll. */
export const nudgePos = (organizationId: string, outletId: string) => publishSyncUpdate(organizationId, outletId, ORDER_COMMAND_EVENT);
