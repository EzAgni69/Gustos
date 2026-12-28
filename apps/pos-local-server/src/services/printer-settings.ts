/**
 * Gusto POS Local Server — printer settings
 *
 * The POS screen's "Printer setup" writes the same .env lines a technician
 * would, and applies them at once: no restart, no file to open by hand.
 * Imported by load-env.ts, so nothing here may read other settings on load.
 */
import fs from "node:fs";
import path from "node:path";

export type PrinterChoice =
  | { type: "windows"; name: string }
  | { type: "network"; host: string; port: number };

export interface PrinterSetup {
  /** Bills, from the POS and from Captain */
  bill: PrinterChoice | null;
  /** Paper kitchen tickets: none, on the bill printer, or on their own printer */
  kitchen: "off" | "same" | PrinterChoice;
}

const MARKER = "# Printers: set in the POS (printer button > Set up printer)";
/** CAPTAIN_BILL_PRINTER_* is left alone: a separate floor printer, set by hand. */
const MANAGED = /^(?:(?:POS_BILL|BILL|KITCHEN)_PRINTER_(?:MODE|HOST|PORT|QUEUE|DEVICE)|KOT_AUTO_PRINT)$/;
const LINE = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;

/** The installed POS keeps its settings here; a developer's copy has none. */
function envFile(): string | null {
  return process.env.GUSTO_POS_ROOT ? path.join(process.env.GUSTO_POS_ROOT, ".env") : null;
}

function managedSettings(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = LINE.exec(line);
    if (m && MANAGED.test(m[1]!)) out[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}

function apply(settings: Record<string, string>): void {
  for (const key of Object.keys(process.env)) if (MANAGED.test(key)) delete process.env[key];
  Object.assign(process.env, settings);
}

/** Once printers were set up on screen, the file decides, not what the launcher read earlier. */
export function loadSavedPrinters(): void {
  const file = envFile();
  if (!file) return;
  try {
    const text = fs.readFileSync(file, "utf8");
    if (text.includes(MARKER)) apply(managedSettings(text));
  } catch {
    // No file: nothing was set up yet
  }
}

function printerLines(prefix: string, printer: PrinterChoice): Record<string, string> {
  return printer.type === "windows"
    ? { [`${prefix}_MODE`]: "system", [`${prefix}_QUEUE`]: printer.name }
    : { [`${prefix}_MODE`]: "network", [`${prefix}_HOST`]: printer.host, [`${prefix}_PORT`]: String(printer.port) };
}

/** Save and use from now on. Every other line of the file stays as it is. */
export function savePrinterSetup(setup: PrinterSetup): void {
  const settings: Record<string, string> = {
    ...(setup.bill ? printerLines("BILL_PRINTER", setup.bill) : {}),
    ...(typeof setup.kitchen === "object" ? printerLines("KITCHEN_PRINTER", setup.kitchen) : {}),
    KOT_AUTO_PRINT: setup.kitchen === "off" ? "false" : "true",
  };

  const file = envFile();
  if (file) {
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (err) {
      // Any other error: the file is there, and writing would lose the POS key
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const kept = text.split(/\r?\n/).filter((line) => line.trim() !== MARKER && !MANAGED.test(LINE.exec(line)?.[1] ?? ""));
    while (kept.length > 0 && kept.at(-1)!.trim() === "") kept.pop();
    const block = Object.entries(settings).map(([key, value]) => (key.endsWith("_QUEUE") ? `${key}="${value}"` : `${key}=${value}`));
    const temp = `${file}.printers.tmp`;
    fs.writeFileSync(temp, [...kept, "", MARKER, ...block, ""].join(eol), { mode: 0o600 });
    fs.renameSync(temp, file);
  }
  apply(settings);
}
