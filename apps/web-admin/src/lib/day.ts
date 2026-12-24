/**
 * YYYY-MM-DD by the calendar on the wall. `toISOString()` gives the UTC day,
 * which in India is still yesterday until half past five in the morning.
 */
export function localDay(date: Date | string = new Date()): string {
  const d = typeof date === "string" ? new Date(date) : date;
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
