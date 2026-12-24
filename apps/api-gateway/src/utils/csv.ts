/**
 * Gusto API Gateway — CSV cells
 *
 * Quotes inside a value are doubled. A value that Excel would run as a formula
 * (a customer can type anything as a name) gets a leading apostrophe, which
 * Excel hides; numbers and phone numbers such as +91 98… stay as they are.
 */
export function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text) && !/^[+-]?[\d\s().,-]+$/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export const csvLine = (values: unknown[]): string => values.map(csvCell).join(",") + "\n";
