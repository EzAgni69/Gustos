/**
 * Gusto Sync Worker — Till events that Redis lost
 *
 * The gateway saves every till event in `sync_queue` (status RECEIVED) before
 * it tells the till "delivered". The row is deleted once the event is fully
 * applied, stock included. A row whose job is no longer in Redis was lost, so
 * it is queued again with its original arrival time: applying an event twice
 * changes nothing, and an event older than what was applied since is skipped.
 */

import type { Queue } from "bullmq";
import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import * as schema from "@gusto/db-schema/cloud";
import { db } from "./db.js";
import { isUuid } from "./handlers/resolve.js";

const T = schema.syncQueue;
export const RECEIVED = "RECEIVED";
export const GIVEN_UP = "GIVEN_UP";

const PAGE = 200;
const ROWS_PER_SWEEP = 2_000;
/** The gateway saves the row just before it queues the job. */
const GRACE_MS = 15_000;
/** Done according to Redis, but the row is still here: its stock job was lost. */
const UNFINISHED_MS = 10 * 60_000;

// Finished rows are deleted together a few times a second instead of one by one.
// If the worker dies first they are simply applied once more, which changes nothing.
const done = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;

export function eventDone(inboxId: unknown): void {
  if (!isUuid(inboxId)) return;
  done.add(inboxId);
  timer ??= setTimeout(() => void clearDone(), 200);
}

export async function clearDone(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  const ids = [...done].slice(0, 1_000);
  if (ids.length === 0) return;
  try {
    await db.delete(T).where(and(inArray(T.id, ids), inArray(T.status, [RECEIVED, GIVEN_UP])));
    for (const id of ids) done.delete(id);
  } catch (err) {
    console.error(`[Inbox] Could not clear ${ids.length} finished event(s), trying again: ${(err as Error).message.slice(0, 120)}`);
  }
  if (done.size > 0) timer ??= setTimeout(() => void clearDone(), ids.length === 1_000 ? 0 : 2_000);
}

export async function eventGivenUp(inboxId: unknown): Promise<void> {
  if (isUuid(inboxId)) await db.update(T).set({ status: GIVEN_UP }).where(and(eq(T.id, inboxId), eq(T.status, RECEIVED)));
}

interface Saved { jobId: string; data: Record<string, unknown> }
function read(text: string): Saved | null {
  try {
    const saved = JSON.parse(text) as Saved;
    return typeof saved?.jobId === "string" && saved.data && typeof saved.data === "object" ? saved : null;
  } catch {
    return null;
  }
}

let cursor: { at: string; id: string } | null = null;

/** Queue events again that Redis no longer has. Returns how many. */
export async function requeueLostEvents(queue: Queue): Promise<number> {
  let lost = 0;
  for (let seen = 0; seen < ROWS_PER_SWEEP; ) {
    const rows = await db
      .select({ id: T.id, eventType: T.eventType, payload: T.payload, createdAt: T.createdAt, at: sql<string>`${T.createdAt}::text` })
      .from(T)
      .where(
        and(
          eq(T.status, RECEIVED),
          lt(T.createdAt, new Date(Date.now() - GRACE_MS)),
          cursor ? sql`(${T.createdAt}, ${T.id}) > (${cursor.at}::timestamp, ${cursor.id}::uuid)` : undefined
        )
      )
      .orderBy(asc(T.createdAt), asc(T.id))
      .limit(PAGE);

    const states = await Promise.all(
      rows.map(async (row) => {
        const saved = read(row.payload);
        return { row, saved, state: saved ? await queue.getJobState(saved.jobId) : "unreadable" };
      })
    );
    const again = [];
    for (const { row, saved, state } of states) {
      if (!saved || state === "failed") {
        await eventGivenUp(row.id);
        continue;
      }
      if (state === "completed") {
        const finished = (await queue.getJob(saved.jobId))?.finishedOn;
        if (finished && Date.now() - finished < UNFINISHED_MS) continue; // its stock job is still coming
        await queue.remove(saved.jobId);
      } else if (state !== "unknown") continue;
      again.push({ name: row.eventType, data: saved.data, opts: { jobId: saved.jobId, timestamp: row.createdAt.getTime() } });
    }
    if (again.length > 0) await queue.addBulk(again);
    lost += again.length;

    const last = rows.at(-1);
    cursor = rows.length === PAGE && last ? { at: last.at, id: last.id } : null;
    if (!cursor) break;
    if (again.length === 0) seen += rows.length; // while events are missing, keep going
  }
  return lost;
}

/**
 * Aggregator orders nobody answered. If Redis lost the job, send the order to
 * the outlet again while it can still answer in time; after that run the
 * time-out check. Both are no-ops when the job is still there.
 */
export async function requeueLostOnlineOrders(webhooks: Queue): Promise<void> {
  const O = schema.onlineOrders;
  const rows = await db
    .select({ id: O.id, organizationId: O.organizationId, outletId: O.outletId, raw: O.rawWebhookPayload, receivedAt: O.receivedAt })
    .from(O)
    .where(
      and(
        eq(O.provider, "ZOMATO"),
        eq(O.status, "RECEIVED"),
        lt(O.receivedAt, new Date(Date.now() - GRACE_MS)),
        sql`${O.receivedAt} > ${new Date(Date.now() - 48 * 3_600_000).toISOString()}::timestamp`
      )
    )
    .orderBy(asc(O.receivedAt))
    .limit(500);
  for (const row of rows) {
    const ids = { onlineOrderId: row.id, organizationId: row.organizationId, outletId: row.outletId };
    const age = Date.now() - row.receivedAt.getTime();
    if (age > 3 * 60_000) {
      await webhooks.add("check-zomato-ack", ids, { jobId: `zomato-ack-${row.id}`, removeOnComplete: true, removeOnFail: { age: 86_400 } });
    } else if (row.raw) {
      let payload: unknown;
      try { payload = JSON.parse(row.raw); } catch { continue; }
      await webhooks.add("process-zomato-webhook", { ...ids, payload }, {
        jobId: `zomato-${row.id}`, attempts: 3, backoff: { type: "exponential", delay: 2000 },
        removeOnComplete: { age: 3600, count: 5000 }, removeOnFail: { age: 7 * 24 * 3600, count: 5000 },
      });
    }
  }
}
