/**
 * Gusto Sync Worker — Redis: live notifications and event order
 */

import "./db.js"; // loads .env before REDIS_URL is read
import { Redis } from "ioredis";
import { OutageError } from "./errors.js";

export const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

export const redis = new Redis(REDIS_URL);
redis.on("error", (err) => console.error("[Redis] Connection error:", err.message));

/** Tell the ERP and POS screens something changed. Never delays or fails the job. */
export function publish(eventType: string, organizationId: string, outletId: string | null, payload: unknown): void {
  redis
    .publish("sync-events", JSON.stringify({ eventType, organizationId, outletId, payload }))
    .catch((err) => console.error(`[Redis] Could not publish ${eventType}:`, err.message));
}

// ─── Event order ───
// Jobs run in parallel and may be retried, so they finish in any order. A till
// uploads its events one by one in the order they happened, so the time the
// gateway queued each one says which is newer — unlike the till's own clock,
// which may be wrong or be corrected mid-shift. The arrival time of the newest
// event applied to each order / table is remembered here.

const REMEMBER_SECONDS = 7 * 86_400;
const keyOf = (kind: string, id: string) => `sync:applied:${kind}:${id}`;

async function answer<T>(command: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new OutageError("Redis did not answer")), 5_000);
  });
  try {
    return await Promise.race([
      command.catch((err) => {
        throw new OutageError(`Redis: ${err.message}`);
      }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Has something newer than this event already been applied? Call with the row
 * locked. `clocks` (till clock of the event vs. of the stored row) decides when
 * the arrival order is unknown or a tie.
 */
export async function isOutdated(
  kind: string,
  id: string,
  arrivedAt: number,
  clocks?: { event: Date; stored: Date | null | undefined }
): Promise<boolean> {
  const last = await answer(redis.get(keyOf(kind, id)));
  if (last !== null && Number(last) !== arrivedAt) return arrivedAt < Number(last);
  return !!clocks?.stored && clocks.stored.getTime() > clocks.event.getTime();
}

const KEEP_NEWEST = `
  local last = tonumber(redis.call('GET', KEYS[1]) or '0')
  if tonumber(ARGV[1]) >= last then redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2]) end`;

/**
 * Remember this event as the newest one applied. Call just before committing:
 * if the commit then fails, the event is retried and is not outdated by itself.
 */
export async function markApplied(kind: string, id: string, arrivedAt: number): Promise<void> {
  await answer(redis.eval(KEEP_NEWEST, 1, keyOf(kind, id), arrivedAt, REMEMBER_SECONDS));
}
