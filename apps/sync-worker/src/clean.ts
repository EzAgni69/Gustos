/**
 * Gusto Sync Worker — Input cleaning
 *
 * Tills send whatever staff typed or scanned. A value the column cannot hold
 * must be trimmed, never allowed to fail the whole order: by the time an event
 * gets here the till already considers it delivered.
 */

/** Largest amount numeric(10,2) can store. */
const MAX_MONEY = 99_999_999.99;

export function money(value: unknown): string {
  const n = Number(value);
  return (Number.isFinite(n) ? Math.max(-MAX_MONEY, Math.min(MAX_MONEY, n)) : 0).toFixed(2);
}

export function count(value: unknown, min = 0, max = 1_000_000): number {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : min;
}

/** Text cut to `max` characters (whole characters: an emoji is never halved). Empty → null. */
export function text(value: unknown, max: number): string | null {
  if (value === null || value === undefined || value === "") return null;
  const s = typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value);
  return s.length <= max ? s : Array.from(s).slice(0, max).join("");
}

export function date(value: unknown, fallback: Date): Date {
  if (typeof value !== "string" && typeof value !== "number" && !(value instanceof Date)) return fallback;
  const d = new Date(value);
  const year = d.getUTCFullYear(); // NaN for an invalid date
  return year >= 1970 && year < 3000 ? d : fallback;
}

export function pick<T extends string>(allowed: readonly T[], value: unknown): T | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

/** Postgres cannot store NUL characters in text; barcode scanners do produce them. */
export function stripNul<T>(value: T): T {
  if (typeof value === "string") return value.replaceAll("\u0000", "") as T;
  if (Array.isArray(value)) return value.map(stripNul) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stripNul(v)])) as T;
  }
  return value;
}
