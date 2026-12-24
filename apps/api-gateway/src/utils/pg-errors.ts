/**
 * Gusto API Gateway — Reading database errors
 *
 * Drizzle wraps driver errors, so the code may live on `error.cause` rather
 * than on the error itself.
 */

/** The driver could not reach the database, or lost it half way */
const CONNECTION_CODES = new Set([
  "CONNECTION_CLOSED", "CONNECTION_DESTROYED", "CONNECTION_ENDED", "CONNECT_TIMEOUT",
  "ECONNREFUSED", "ECONNRESET", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH",
]);

function* codes(err: unknown): Generator<string> {
  let current: unknown = err;
  for (let depth = 0; current && typeof current === "object" && depth < 4; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") yield code;
    current = (current as { cause?: unknown }).cause;
  }
}

/** SQLSTATE of a PostgreSQL error, or null. */
export function pgCode(err: unknown): string | null {
  for (const code of codes(err)) if (/^[0-9A-Z]{5}$/.test(code) && !CONNECTION_CODES.has(code)) return code;
  return null;
}

export const isUniqueViolation = (err: unknown): boolean => pgCode(err) === "23505";

/** True when the database is unreachable, restarting or out of connections. */
export function isDatabaseDown(err: unknown): boolean {
  for (const code of codes(err)) if (CONNECTION_CODES.has(code)) return true;
  const code = pgCode(err);
  return !!code && (code.startsWith("08") || code.startsWith("57P") || code === "53300" || code === "25P03");
}
