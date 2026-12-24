/**
 * Gusto Sync Worker — Which failures are worth waiting for
 *
 *  - "outage":  the database / Redis is away, busy or not migrated yet. The event
 *               is fine, so it waits as long as it takes and spends no attempt.
 *  - "invalid": the event itself can never be stored. Fails at once and is kept
 *               in the failed list.
 *  - "unknown": retried a few times by the queue, then kept in the failed list.
 */

/** The event can never be applied, however often it is retried. */
export class InvalidEventError extends Error {}
/** Something this worker depends on did not answer. */
export class OutageError extends Error {}

const OUTAGE_CODES = new Set([
  // postgres.js
  "CONNECTION_CLOSED", "CONNECTION_ENDED", "CONNECTION_DESTROYED", "CONNECT_TIMEOUT",
  // sockets
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH",
  // Postgres: deadlock, serialization, lock / statement timeout, read-only failover, idle-in-transaction
  "40P01", "40001", "55P03", "57014", "25006", "25P03",
]);
/** 08 connection, 53 out of resources, 57P server shutting down / starting */
const OUTAGE_CLASSES = /^(08|53|57P)/;
const SCHEMA_CODES = new Set(["42703", "42P01", "42704"]);

export function errorCode(err: unknown): string | null {
  let cur = err as { code?: unknown; cause?: unknown } | null | undefined;
  for (let i = 0; cur && typeof cur === "object" && i < 6; i++) {
    if (typeof cur.code === "string") return cur.code;
    cur = cur.cause as typeof cur;
  }
  return null;
}

export const isSchemaError = (err: unknown) => SCHEMA_CODES.has(errorCode(err) ?? "");

export function classify(err: unknown): "outage" | "invalid" | "unknown" {
  if (err instanceof InvalidEventError) return "invalid";
  if (err instanceof OutageError || isSchemaError(err)) return "outage";
  const code = errorCode(err);
  if (!code) return "unknown";
  if (OUTAGE_CODES.has(code) || OUTAGE_CLASSES.test(code)) return "outage";
  return /^22/.test(code) ? "invalid" : "unknown"; // 22xxx = value the column cannot hold
}
