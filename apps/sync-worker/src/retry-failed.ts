/**
 * Put events the worker gave up on back in the queue (kept for 7 days), oldest
 * first. Safe to repeat: events older than what the cloud already has are skipped.
 *
 *   pnpm --filter @gusto/sync-worker retry-failed          list them
 *   pnpm --filter @gusto/sync-worker retry-failed --yes    retry them
 */
import "./db.js"; // loads .env
import { Queue } from "bullmq";
import { eq } from "drizzle-orm";
import * as schema from "@gusto/db-schema/cloud";
import { closeDb, db } from "./db.js";
import { GIVEN_UP, RECEIVED } from "./inbox.js";

const connection = { url: process.env.REDIS_URL ?? "redis://localhost:6379" };
for (const name of ["pos-sync", "inventory-deduction"]) {
  const queue = new Queue(name, { connection });
  const jobs = (await queue.getFailed(0, 5_000)).filter(Boolean).sort((a, b) => a.timestamp - b.timestamp);
  console.log(`${name}: ${jobs.length} failed`);
  for (const job of jobs) {
    console.log(`  ${new Date(job.timestamp).toISOString()} ${job.name} ${job.data?.payload?.orderNumber ?? ""} — ${job.failedReason}`);
    if (process.argv.includes("--yes")) await job.retry("failed");
  }
  if (name === "pos-sync") {
    // Also kept in Postgres, in case Redis lost its failed list. The running worker picks these up.
    const rows = await db.select({ id: schema.syncQueue.id, eventType: schema.syncQueue.eventType, createdAt: schema.syncQueue.createdAt })
      .from(schema.syncQueue).where(eq(schema.syncQueue.status, GIVEN_UP)).orderBy(schema.syncQueue.createdAt);
    const inRedis = new Set(jobs.map((j) => j.data?.inboxId));
    for (const row of rows.filter((r) => !inRedis.has(r.id))) {
      console.log(`  ${row.createdAt.toISOString()} ${row.eventType} (only in the database)`);
      if (process.argv.includes("--yes")) await db.update(schema.syncQueue).set({ status: RECEIVED }).where(eq(schema.syncQueue.id, row.id));
    }
  }
  await queue.close();
}
await closeDb();
