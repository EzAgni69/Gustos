/**
 * Gusto API Gateway — "One at a time" for things without a unique index
 *
 * "Look whether it exists, then create it" makes duplicates when a button is
 * pressed twice or two people work at the same moment. Taking a named lock
 * first makes the second request wait and then see the first one's record.
 * The lock is released when the transaction ends, however it ends.
 */

import { sql } from "drizzle-orm";
import type { db as Db } from "../db/index.js";

export type Tx = Parameters<Parameters<typeof Db.transaction>[0]>[0];

/** `inventory:<orderId>` is shared with the sync-worker's stock reconcile. */
export async function lockFor(tx: Tx, ...key: string[]): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key.join(":")}))`);
}
