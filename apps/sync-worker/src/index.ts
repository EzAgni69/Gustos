/**
 * Gusto Sync Worker
 *
 * Background job processor using BullMQ + Redis.
 * Handles:
 * - Offline POS data sync (Local SQLite → Cloud PostgreSQL)
 * - Recipe-based inventory deductions
 * - Zomato/Swiggy webhook processing
 * - Report generation
 */

import { DelayedError, Queue, UnrecoverableError, Worker, type Job } from "bullmq";
import { and, eq, sql } from "drizzle-orm";
import { CONCURRENCY, closeDb, db } from "./db.js";
import { classify, errorCode, isSchemaError } from "./errors.js";
import { REDIS_URL, publish, redis } from "./redis.js";
import { stripNul } from "./clean.js";
import * as schema from "@gusto/db-schema/cloud";
import { reconcileInventoryForOrder } from "./handlers/inventory.handler.js";
import { processOrderSnapshot } from "./handlers/order-snapshot.handler.js";
import * as on from "./handlers/order-events.handler.js";
import {
  asPaidSnapshot,
  checkItemVoid,
  checkOrderRemoval,
  storeDeletionRequest,
  storeDeletionResult,
} from "./handlers/deletion-guard.handler.js";
import { clearDone, eventDone, eventGivenUp, requeueLostEvents, requeueLostOnlineOrders } from "./inbox.js";
import { isUuid } from "./handlers/resolve.js";
import { publishTables, toPosEvent, type PosEvent } from "./handlers/shared.js";
import dotenv from "dotenv";
import * as Sentry from "@sentry/node";
import { nodeProfilingIntegration } from "@sentry/profiling-node";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, "../../../.env") });
dotenv.config();

const sentrySampleRate = Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? (process.env.NODE_ENV === "production" ? 0.1 : 1));
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  enabled: Boolean(process.env.SENTRY_DSN),
  environment: process.env.NODE_ENV ?? "development",
  integrations: [
    nodeProfilingIntegration(),
  ],
  tracesSampleRate: Number.isFinite(sentrySampleRate) ? sentrySampleRate : 0.1,
  profilesSampleRate: Number.isFinite(sentrySampleRate) ? sentrySampleRate : 0.1,
});

// Parse Redis URL into connection config for BullMQ
const redisUrl = new URL(REDIS_URL);
const connection = {
  host: redisUrl.hostname,
  port: Number(redisUrl.port) || 6379,
  username: redisUrl.username ? decodeURIComponent(redisUrl.username) : undefined,
  password: redisUrl.password ? decodeURIComponent(redisUrl.password) : undefined,
  tls: redisUrl.protocol === "rediss:" ? { rejectUnauthorized: false } : undefined,
  // redis://host:6379/5 → database 5. The gateway queues jobs in the database the
  // URL names, so the worker must listen there too or jobs are never processed.
  db: Number(redisUrl.pathname.slice(1)) || 0,
  maxRetriesPerRequest: null,
};

// ─── Startup Schema Assertion Check ───
/**
 * Verifies that the cloud database has migration 0002 applied (specifically column `order_mode` on `orders`).
 * If missing, aborts startup immediately before workers begin processing jobs,
 * preventing silent queue draining and repeated failed retries.
 */
export async function assertSchemaReady(): Promise<void> {
  console.log("[Startup] Checking database schema readiness (verifying Migration 0002 / order_mode)...");
  try {
    const result = await db.execute<{ column_name: string }>(sql`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'orders'
        AND column_name = 'order_mode'
      LIMIT 1;
    `);

    const rows = Array.isArray(result) ? result : (result as any)?.rows ?? [];
    const hasOrderMode = rows.length > 0;

    if (!hasOrderMode) {
      const errorLog = {
        level: "fatal",
        service: "sync-worker",
        event: "SCHEMA_ASSERTION_FAILED",
        missingMigration: "0002_oval_shiver_man",
        missingColumn: "orders.order_mode",
        pgCode: "42703",
        message:
          "Database schema is missing column 'order_mode' on table 'orders'. Migration 0002 has not been applied.",
        migrationHint:
          "Run: DATABASE_URL=<cloud_url> pnpm --filter @gusto/db-schema db:migrate",
        timestamp: new Date().toISOString(),
      };

      console.error(JSON.stringify(errorLog, null, 2));
      console.error(`
╔══════════════════════════════════════════════════════════════════════════════╗
║ 🛑 FATAL: Cloud Database Schema Incomplete — Startup Aborted                 ║
╠══════════════════════════════════════════════════════════════════════════════╣
║ Column "order_mode" does NOT exist on table "orders" (Migration 0002 missing)║
║ Worker is exiting immediately to protect BullMQ queue from being drained!    ║
║                                                                              ║
║ 💡 Primary Fix:                                                              ║
║ DATABASE_URL=<cloud_url> pnpm --filter @gusto/db-schema db:migrate          ║
╚══════════════════════════════════════════════════════════════════════════════╝
`);
      process.exit(1);
    }

    console.log("[Startup] ✅ Database schema assertion passed: column orders.order_mode (0002) is ready.");
  } catch (err) {
    // Not being able to ask is not the same as "not migrated": wait for the database
    if (classify(err) === "outage" && !isSchemaError(err)) {
      console.warn(`[Startup] Database not reachable (${errorCode(err)}) — trying again in 3 s`);
      await new Promise((r) => setTimeout(r, 3_000));
      return assertSchemaReady();
    }
    console.error("[Startup] 🛑 FATAL: Failed to query schema verification on database:", err);
    process.exit(1);
  }
}

// Ensure database schema is ready before workers are initialized
await assertSchemaReady();

// ─── Queues ───

const inventoryQueue = new Queue("inventory-deduction", {
  connection,
  defaultJobOptions: {
    attempts: 5,
    backoff: { type: "exponential", delay: 3000 },
    removeOnComplete: { age: 3600, count: 5000 },
    removeOnFail: { age: 7 * 24 * 3600, count: 5000 },
  },
});
const webhookQueue = new Queue("webhook-processing", { connection });
/** Only used to put back till events that Redis lost. Same options as the gateway. */
const posSyncQueue = new Queue("pos-sync", {
  connection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: { age: 3600, count: 5000 },
    removeOnFail: { age: 7 * 24 * 3600, count: 5000 },
  },
});
for (const q of [posSyncQueue, inventoryQueue, webhookQueue]) q.on("error", (err) => console.error("[Queue] Connection error:", err.message));

/**
 * How often a job may be picked up again after its worker died. The default (1)
 * throws a job away when the worker is killed twice, e.g. two quick deployments.
 */
const MAX_STALLED = 50;

/**
 * Decide what a failure means. The till already counts an event as delivered, so
 * an outage must never use up its attempts: it waits in the queue until the
 * database is back, however long that takes.
 */
function patiently<T>(work: (job: Job) => Promise<T>) {
  return async (job: Job, token?: string): Promise<T> => {
    try {
      return await work(job);
    } catch (err) {
      const kind = classify(err);
      if (kind === "outage") {
        const wait = isSchemaError(err) ? 30_000 : Math.min(1_000 * 2 ** Math.min(job.attemptsStarted, 5), 30_000);
        console.warn(
          `[Queue] ${job.name} ${job.id} waits ${wait / 1000}s: ${errorCode(err) ?? (err as Error).message}` +
            (isSchemaError(err) ? " — 🚨 database not migrated: DATABASE_URL=<cloud_url> pnpm --filter @gusto/db-schema db:migrate" : "")
        );
        await job.moveToDelayed(Date.now() + wait, token);
        throw new DelayedError();
      }
      if (kind === "invalid") throw new UnrecoverableError(`${(err as Error).message}${errorCode(err) ? ` [${errorCode(err)}]` : ""}`);
      throw err;
    }
  };
}

// ─── Sync Worker ───

/** Ask the inventory worker to bring stock in line with an order's current state. */
async function queueInventoryReconcile(ev: PosEvent): Promise<void> {
  const { orderId, orderNumber } = ev.payload;
  await inventoryQueue.add("reconcile-order", { orderId, orderNumber, organizationId: ev.organizationId, outletId: ev.outletId, inboxId: ev.inboxId });
  ev.stockPending = true;
}

/** Tell the ERP (live) that a deletion request needs attention or changed. */
function publishDeletionAlert(ev: PosEvent, status: string): void {
  const { orderId, orderNumber, action } = ev.payload;
  publish("DELETION_REQUEST_UPDATED", ev.organizationId, ev.outletId, { orderId, orderNumber, action, status });
}

async function orderSnapshot(ev: PosEvent): Promise<boolean> {
  // Locked branch: an unapproved cancellation / bill void is not applied
  const verdict = await checkOrderRemoval(ev.payload);
  if (verdict.kind !== "allow" && verdict.flagged) publishDeletionAlert(ev, "UNAUTHORIZED");
  if (verdict.kind === "skip") return false;

  const result = await processOrderSnapshot(verdict.kind === "apply-as-paid" ? { ...ev, payload: asPaidSnapshot(ev.payload) } : ev);
  if (!result.applied) return false;
  if (result.unresolvedItems.length > 0) {
    console.warn(`[Sync] ⚠️ Order ${result.orderNumber}: not in the cloud menu: ${result.unresolvedItems.join(", ")}`);
  }

  // Completed → deduct ingredients; cancelled/voided after payment → return them.
  // The reconcile is idempotent, so repeated snapshots cost nothing.
  if (result.status === "COMPLETED" || result.status === "CANCELLED") await queueInventoryReconcile(ev);
  publish("ORDER_UPDATED", ev.organizationId, ev.outletId, {
    orderId: result.orderId, orderNumber: result.orderNumber, status: result.status, tableId: result.tableId,
  });
  publishTables(ev, result.tableChanges);
  return true;
}

const HANDLERS: Record<string, (ev: PosEvent) => Promise<boolean>> = {
  ORDER_SNAPSHOT: orderSnapshot,
  ORDER_CREATED: on.orderCreated,
  ORDER_COMPLETED: async (ev) => {
    const applied = await on.orderCompleted(ev);
    if (applied) await queueInventoryReconcile(ev);
    return applied;
  },
  ORDER_CANCELLED: async (ev) => {
    const verdict = await checkOrderRemoval({ ...ev.payload, status: "CANCELLED" });
    if (verdict.kind !== "allow" && verdict.flagged) publishDeletionAlert(ev, "UNAUTHORIZED");
    if (verdict.kind === "skip") return false;
    const applied = await on.orderCancelled(ev);
    if (applied) await queueInventoryReconcile(ev);
    return applied;
  },
  ITEM_VOIDED: async (ev) => {
    // Before anything else: a void is reported to the owner even if the order is not here yet
    if (await checkItemVoid(ev.payload)) publishDeletionAlert(ev, "UNAUTHORIZED");
    return on.itemVoided(ev);
  },
  ORDERS_MERGED: on.ordersMerged,
  ORDER_MODE_CHANGED: on.orderModeChanged,
  ORDER_COMPLIMENTARY: on.orderComplimentary,
  TABLE_STATUS_CHANGED: on.tableStatusChanged,
  MENU_ITEM_AVAILABILITY: on.menuItemAvailability,
  ONLINE_ORDER_ACCEPTED: on.onlineOrderStatus("ACCEPTED"),
  ONLINE_ORDER_REJECTED: on.onlineOrderStatus("REJECTED"),
  ONLINE_ORDER_READY: on.onlineOrderStatus("READY_FOR_PICKUP"),
  DELETION_REQUESTED: async (ev) => {
    const created = await storeDeletionRequest(ev.payload);
    if (created) publishDeletionAlert(ev, "PENDING");
    return created;
  },
  DELETION_RESOLVED: async (ev) => {
    await storeDeletionResult(ev.payload);
    publishDeletionAlert(ev, ev.payload.status);
    return true;
  },
};

const syncWorker = new Worker(
  "pos-sync",
  patiently(async (job) => {
    const { eventType, payload, localTimestamp, inboxId } = (job.data ?? {}) as Record<string, any>;
    const handler = Object.hasOwn(HANDLERS, eventType) ? HANDLERS[eventType] : undefined;
    if (!handler) {
      // A newer till may send events this version does not know; its snapshots still arrive
      console.warn(`[Sync] Unknown event ${eventType} ignored (job ${job.id})`);
      eventDone(inboxId);
      return { synced: false };
    }
    const clean = stripNul(payload && typeof payload === "object" ? payload : {});
    const ev = toPosEvent(eventType, clean, localTimestamp, job.timestamp);
    ev.payload = { ...clean, organizationId: ev.organizationId, outletId: ev.outletId };
    ev.inboxId = inboxId;

    const applied = await handler(ev);
    if (!ev.stockPending) eventDone(inboxId);
    console.log(`[Sync] ${applied ? "✅" : "⏭️ (nothing to change)"} ${eventType} ${clean.orderNumber ?? clean.orderId ?? clean.tableName ?? ""}`);
    return { synced: applied };
  }),
  { connection, concurrency: CONCURRENCY, maxStalledCount: MAX_STALLED }
);

// ─── Inventory Worker ───
// Handles both "reconcile-order" and the older "deduct-for-order" job name.
const inventoryWorker = new Worker(
  "inventory-deduction",
  patiently(async (job) => {
    const { orderId, orderNumber, organizationId, inboxId } = job.data as { orderId?: string; orderNumber?: string; organizationId?: string; inboxId?: string };
    if (!isUuid(orderId) || !isUuid(organizationId)) {
      console.warn(`[Inventory] Job ${job.id} has no valid order / organization — skipped`);
      eventDone(inboxId);
      return { applied: false };
    }
    const result = await reconcileInventoryForOrder(orderId, organizationId);
    eventDone(inboxId);
    if (result.movements.length > 0) {
      console.log(`[Inventory] ✅ ${result.movements.length} stock movement(s) for order ${orderNumber ?? orderId}`);
    }
    return result;
  }),
  { connection, concurrency: 3, maxStalledCount: MAX_STALLED }
);

// ─── Webhook Worker ───

const webhookWorker = new Worker(
  "webhook-processing",
  patiently(async (job) => {
    console.log(`[Webhook] Processing ${job.name}`);

    if (job.name === "process-zomato-webhook") {
      const { onlineOrderId, organizationId, outletId, payload } = job.data;
      
      console.log(`[Webhook] Routing Zomato order ${payload.order_id} to outlet ${outletId}`);
      
      // Phase 2: Menu Mapping Engine
      const mappedItems = [];
      for (const item of Array.isArray(payload?.items) ? payload.items : []) {
        const mapping = item.item_id
          ? await db.query.aggregatorMenuMappings.findFirst({
              where: and(
                eq(schema.aggregatorMenuMappings.provider, "ZOMATO"),
                eq(schema.aggregatorMenuMappings.aggregatorItemId, String(item.item_id)),
                eq(schema.aggregatorMenuMappings.outletId, outletId)
              ),
            })
          : undefined;

        // The webhook names these name / price / instructions; the POS reads
        // item_name / unit_price / special_instructions.
        mappedItems.push({
          ...item,
          item_name: item.name,
          unit_price: item.price,
          special_instructions: item.instructions,
          pos_mapped_id: mapping?.posMenuItemId || null,
        });
      }
      
      payload.items = mappedItems;

      // 1. Zomato order received → route to outlet POS
      publish("ONLINE_ORDER_RECEIVED", organizationId, outletId, {
            onlineOrderId,
            ...payload,
          });

      // 2. Schedule timeout check (Phase 3: 2-minute fallback)
      await webhookQueue.add(
        "check-zomato-ack",
        { onlineOrderId, organizationId, outletId },
        { delay: 2 * 60 * 1000, jobId: `zomato-ack-${onlineOrderId}`, removeOnComplete: true, removeOnFail: { age: 86_400 } }
      );
    } 
    else if (job.name === "check-zomato-ack") {
      const { onlineOrderId, organizationId, outletId } = job.data;
      
      // In one step: the outlet may be accepting it at this very moment
      const [rejected] = await db
        .update(schema.onlineOrders)
        .set({ status: "REJECTED", updatedAt: new Date() })
        .where(and(eq(schema.onlineOrders.id, onlineOrderId), eq(schema.onlineOrders.status, "RECEIVED")))
        .returning({ externalOrderId: schema.onlineOrders.externalOrderId });

      if (rejected) {
        console.log(`[Webhook] ⚠️ POS timeout! Auto-rejecting Zomato order ${rejected.externalOrderId}`);
        // (See onlineOrderStatus: the aggregator is not called from here.)
        
        // Notify POS that it was auto-rejected
        publish("ONLINE_ORDER_AUTO_REJECTED", organizationId, outletId, { onlineOrderId });
      } else {
        console.log(`[Webhook] Order ${onlineOrderId} was already answered`);
      }
    }

    return { processed: true };
  }),
  { connection, concurrency: 2, maxStalledCount: MAX_STALLED }
);

// ─── Lost Jobs ───
// Redis may come back empty after a restart. Everything a till or aggregator was
// told is delivered is also in Postgres, so look for jobs that are gone.
const SWEEP_MS = 15_000;
let sweeping = false;
async function sweep(): Promise<void> {
  if (sweeping || shuttingDown || redis.status !== "ready") return;
  sweeping = true;
  try {
    const lost = await requeueLostEvents(posSyncQueue);
    if (lost > 0) console.warn(`[Inbox] ♻️ ${lost} till event(s) were no longer in Redis — queued again`);
    await requeueLostOnlineOrders(webhookQueue);
  } catch (err) {
    console.error(`[Inbox] Could not look for lost events, trying again in ${SWEEP_MS / 1000}s: ${errorCode(err) ?? (err as Error).message}`);
  } finally {
    sweeping = false;
  }
}
const sweeper = setInterval(() => void sweep(), SWEEP_MS);

// ─── Event Handlers ───

for (const worker of [syncWorker, inventoryWorker, webhookWorker]) {
  worker.on("error", (err) => console.error("[Worker] Connection error:", err.message));
  worker.on("failed", (job, err) => {
    const final = !job || err instanceof UnrecoverableError || err.name === "UnrecoverableError" || job.attemptsMade >= (job.opts.attempts ?? 1);
    if (!final) {
      console.warn(`[${worker.name}] ${job.name} ${job.id} failed (attempt ${job.attemptsMade}), retrying: ${err.message}`);
      return;
    }
    void eventGivenUp(job?.data?.inboxId).catch(() => undefined); // the next sweep marks it
    // Given up: the cloud is now missing this event until someone looks at it
    console.error(
      JSON.stringify({
        level: "error",
        service: "sync-worker",
        event: "SYNC_JOB_GIVEN_UP",
        queue: worker.name,
        jobId: job?.id,
        jobName: job?.name,
        orderId: job?.data?.payload?.orderId ?? job?.data?.orderId ?? null,
        orderNumber: job?.data?.payload?.orderNumber ?? job?.data?.orderNumber ?? null,
        outletId: job?.data?.payload?.outletId ?? job?.data?.outletId ?? null,
        pgCode: errorCode(err),
        message: err.message,
        hint: "Kept in the failed list for 7 days. After fixing the cause: pnpm --filter @gusto/sync-worker retry-failed",
        timestamp: new Date().toISOString(),
      })
    );
    Sentry.captureException(err, { tags: { queue: worker.name, job: job?.name } });
  });
}

console.log(`
╔══════════════════════════════════════════════╗
║       ⚙️  Gusto Sync Worker                  ║
╠══════════════════════════════════════════════╣
║  Redis:       ${`${connection.host}:${connection.port}/${connection.db}`.slice(0, 30).padEnd(30)} ║
║  Concurrency: ${String(CONCURRENCY).padEnd(30)} ║
║  Queues:      pos-sync, inventory, webhooks  ║
║  Status:      ✅ Listening                    ║
╚══════════════════════════════════════════════╝
`);

// ─── Graceful Shutdown ───
// Let in-flight jobs finish (BullMQ returns unfinished ones to the queue),
// then close Redis and Postgres so nothing is cut off mid-transaction.
let shuttingDown = false;
async function shutdown(signal: string, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(sweeper);
  console.log(`[${signal}] Sync worker shutting down...`);
  setTimeout(() => process.exit(exitCode || 1), 30_000).unref();

  const results = await Promise.allSettled([syncWorker.close(), inventoryWorker.close(), webhookWorker.close()]);
  for (const r of results) if (r.status === "rejected") console.error("[Shutdown] Worker close failed:", r.reason);

  await clearDone();
  await Promise.allSettled([posSyncQueue.close(), inventoryQueue.close(), webhookQueue.close()]);
  await redis.quit().catch(() => redis.disconnect());
  await closeDb().catch((err) => console.error("[Shutdown] Database close failed:", err));
  await Sentry.close(2_000).catch(() => undefined);
  process.exit(exitCode);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("unhandledRejection", (reason) => {
  Sentry.captureException(reason);
  console.error("[Sync Worker] Unhandled promise rejection:", reason);
});
process.on("uncaughtException", (err) => {
  Sentry.captureException(err);
  console.error("[Sync Worker] Uncaught exception:", err);
  void shutdown("uncaughtException", 1);
});
