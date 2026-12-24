import { redisConnection } from "../config/queue.js";

/** Max time an ERP request waits on Redis before giving up on the notification. */
const PUBLISH_TIMEOUT_MS = 2_000;

/**
 * Notify connected POS terminals (via Redis → Socket.IO) that cloud data changed.
 *
 * Never throws and never blocks the caller for long: the Redis connection is
 * configured to retry forever, so without the timeout an ERP save would hang
 * while Redis is down. POS terminals also poll every 60s, so a missed
 * notification only delays the update.
 */
export async function publishSyncUpdate(organizationId: string, outletId: string, eventType: string = "CATALOG_UPDATED", details: Record<string, unknown> = {}) {
  const payload = JSON.stringify({
    eventType,
    organizationId,
    outletId,
    payload: { ...details, timestamp: new Date().toISOString() },
  });

  const sent = redisConnection.publish("sync-events", payload).catch((err) => {
    console.error(`[SyncPublisher] Failed to publish ${eventType}:`, err instanceof Error ? err.message : err);
  });
  // Redis is away: it is sent when the connection is back, no reason to keep the user waiting
  if (redisConnection.status !== "ready") return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([sent, new Promise((resolve) => { timer = setTimeout(resolve, PUBLISH_TIMEOUT_MS); })]);
  clearTimeout(timer);
}
