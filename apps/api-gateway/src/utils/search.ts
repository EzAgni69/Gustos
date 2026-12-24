/** Pattern for ILIKE that finds the text as typed: % and _ are ordinary characters to the user. */
export function contains(text: string): string {
  return `%${text.replace(/[\\%_]/g, "\\$&")}%`;
}
