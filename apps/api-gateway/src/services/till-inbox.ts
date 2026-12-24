/**
 * Gusto API Gateway — Till events are saved before they are acknowledged
 *
 * A till counts an event as delivered once the gateway answers. The job queue
 * lives in Redis, which can lose its data (restart without disk, full memory),
 * so every event is first written to `sync_queue` in Postgres. The sync worker
 * deletes the row once the event is applied, and queues it again if Redis has
 * lost it (apps/sync-worker/src/inbox.ts).
 *
 * The same table holds ERP → POS commands; those use the status PENDING.
 */

import { createHash, randomUUID } from "node:crypto";
import * as schema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import { pgCode } from "../utils/pg-errors.js";

export interface TillJob {
  name: string;
  data: { eventType: string; localTimestamp: string; inboxId?: string } & Record<string, unknown>;
  opts: { jobId: string; timestamp: number };
}

/** The same event of the same till always gets the same row. */
function rowId(outletId: string, jobId: string): string {
  const h = createHash("sha256").update(`${outletId}:${jobId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Turn one till event into a queue job. `eventId` is the till's own id for it, if it sent one. */
export function tillJob(outletId: string, eventId: string | undefined, data: TillJob["data"], arrivedAt: number): TillJob {
  // The till's event id makes a re-sent event (lost response, retry) a no-op
  const jobId = `pos-${eventId ?? randomUUID()}`;
  return { name: data.eventType, data: { ...data, inboxId: rowId(outletId, jobId) }, opts: { jobId, timestamp: arrivedAt } };
}

export async function saveTillJobs(outletId: string, jobs: TillJob[]): Promise<void> {
  try {
    await db
      .insert(schema.syncQueue)
      .values(
        jobs.map((job) => ({
          id: job.data.inboxId!,
          outletId,
          eventType: job.name.slice(0, 100),
          payload: JSON.stringify({ jobId: job.opts.jobId, data: job.data }),
          localTimestamp: new Date(job.data.localTimestamp),
          status: "RECEIVED",
          createdAt: new Date(job.opts.timestamp),
        }))
      )
      .onConflictDoNothing();
  } catch (err) {
    if (pgCode(err) !== "42P01") throw err;
    console.error("[Sync] Table sync_queue is missing — till events are only in Redis. Apply the cloud schema.");
  }
}
