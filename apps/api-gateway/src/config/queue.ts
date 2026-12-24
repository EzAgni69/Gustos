/**
 * Gusto API Gateway — Queue Config
 *
 * Configures BullMQ queues for background processing.
 */

import { Queue } from "bullmq";
import Redis from "ioredis";
import dotenv from "dotenv";
import { HttpError } from "../utils/http-error.js";

dotenv.config();

const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";
export const redisConnection = new Redis(redisUrl, { maxRetriesPerRequest: null });
redisConnection.on("error", (err) => console.error("[Redis] Connection error:", err.message));

// ─── Queues ───

export const posSyncQueue = new Queue("pos-sync", {
  connection: redisConnection as any,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 },
    // Finished jobs are kept briefly so a re-sent event with the same job id is
    // recognised as a duplicate; failures are kept longer for diagnosis.
    removeOnComplete: { age: 3600, count: 5000 },
    removeOnFail: { age: 7 * 24 * 3600, count: 5000 },
  },
});

export const webhookQueue = new Queue("webhook-processing", {
  connection: redisConnection as any,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 },
    // Finished jobs are kept briefly so a re-sent event with the same job id is
    // recognised as a duplicate; failures are kept longer for diagnosis.
    removeOnComplete: { age: 3600, count: 5000 },
    removeOnFail: { age: 7 * 24 * 3600, count: 5000 },
  },
});

/** Stock reconciliation for an order (processed by the sync-worker). */
export const inventoryQueue = new Queue("inventory-deduction", {
  connection: redisConnection as any,
  defaultJobOptions: {
    attempts: 5,
    backoff: { type: "exponential", delay: 3000 },
    removeOnComplete: { age: 3600, count: 5000 },
    removeOnFail: { age: 7 * 24 * 3600, count: 5000 },
  },
});

/** Waiting for Redis gives up after this long. */
const QUEUE_TIMEOUT_MS = 4_000;

/**
 * Wait until work is safely in the queue, or answer 503 so the sender keeps it
 * and tries again. (The Redis client itself would wait for ever.) If Redis
 * comes back later the work may be queued after all, so use a jobId.
 */
export async function queued<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new HttpError(503, "The server cannot take this right now. Please try again in a minute.")), QUEUE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    work.catch(() => undefined); // it may still fail after we stopped waiting
  }
}

/**
 * Ask the worker to bring stock in line with an order's current state.
 * Never throws: a Redis outage must not fail the ERP request. The job is sent
 * when Redis is back; after a restart `requeueRecentErpOrders` asks again.
 */
export async function queueInventoryReconcile(input: {
  orderId: string;
  orderNumber: string;
  organizationId: string;
  outletId: string;
}): Promise<void> {
  const work = inventoryQueue.add("reconcile-order", input).catch((err) => {
    console.error(`[Inventory] Could not queue stock reconcile for ${input.orderNumber}:`, err instanceof Error ? err.message : err);
  });
  if (redisConnection.status !== "ready") return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work, new Promise((resolve) => { timer = setTimeout(resolve, 2_000); })]);
  clearTimeout(timer);
}
