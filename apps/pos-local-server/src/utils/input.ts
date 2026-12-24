/** Checks for values typed or sent by the devices on the shop network. */

/** Text, trimmed and cut to `max`; undefined when absent or blank. Anything else is refused. */
export function optionalText(value: unknown, label: string, max = 200): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" && typeof value !== "number") throw new Error(`${label} must be text`);
  const text = String(value).replaceAll("\u0000", "").trim().slice(0, max);
  return text || undefined;
}

export function requiredText(value: unknown, label: string, max = 200): string {
  const text = optionalText(value, label, max);
  if (!text) throw new Error(`${label} is required`);
  return text;
}

/** One value from the address bar (?a=1&a=2 gives a list: not usable as text). */
export function queryText(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** A saved JSON list; [] when it is empty or damaged. */
export function jsonList<T = string>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/** Messages from the database or from a programming slip mean nothing to a cashier. */
const INTERNAL_MESSAGE =
  /^Failed query|SQLite|constraint failed|can only bind|datatype mismatch|^Cannot (read|destructure|set|convert)|is not a function|is not iterable|is not defined|Unexpected token|in JSON at/i;

export function isInternalMessage(message: unknown): boolean {
  return typeof message === "string" && INTERNAL_MESSAGE.test(message);
}
