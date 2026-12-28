/**
 * Gusto POS Local Server — Printer setup
 *
 * Behind the POS screen's "Set up printer": find a printer, try it, save it.
 * Managers only: whoever sets the printer decides where every bill is sent.
 */
import { Router } from "express";
import net from "node:net";
import type { ReceiptLine } from "@gusto/printer";
import { requireRole, MANAGER_ROLES } from "../middleware/auth.js";
import { dropWaitingPrints, getPrinterConfig, isKotPrintingEnabled, printTest, retryFailedPrints, type PrinterConfig, type PrintSource } from "../services/print.service.js";
import { installedPrinters, networkPrinters } from "../services/printer-discovery.js";
import { DEFAULT_LOGO } from "../services/receipt-logo.js";
import { savePrinterSetup, type PrinterChoice, type PrinterSetup } from "../services/printer-settings.js";

const router = Router();
router.use(requireRole(...MANAGER_ROLES));

/** Reads a printer sent by the screen; throws a message for the person at the till. */
function parsePrinter(value: unknown): PrinterChoice {
  const v = (value ?? {}) as Record<string, unknown>;
  if (v.type === "windows") {
    const name = typeof v.name === "string" ? v.name : "";
    // These would end the line in the settings file
    if (!name.trim() || name.length > 250 || /[\u0000-\u001f\u007f"]/.test(name)) throw new Error("Choose a printer from the list.");
    return { type: "windows", name };
  }
  if (v.type === "network") {
    const host = typeof v.host === "string" ? v.host.trim() : "";
    const port = v.port === undefined ? 9100 : Number(v.port);
    if (!net.isIPv4(host)) throw new Error("Enter the printer's IP address, for example 192.168.1.200.");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("The port must be a number. Most printers use 9100.");
    return { type: "network", host, port };
  }
  throw new Error("Choose a printer first.");
}

function parseSetup(body: Record<string, unknown>): PrinterSetup {
  const bill = body.bill === null ? null : parsePrinter(body.bill);
  const kitchen = body.kitchen === "off" || body.kitchen === "same" ? body.kitchen : parsePrinter(body.kitchen);
  if (!bill && kitchen === "same") throw new Error("Kitchen tickets need a printer.");
  return { bill, kitchen };
}

const toConfig = (p: PrinterChoice): PrinterConfig =>
  p.type === "windows" ? { transport: "system", queue: p.name, port: 9100 } : { transport: "network", host: p.host, port: p.port };

/** What is in use now, in words the screen can show. */
function describe(source: PrintSource): { label: string; printer: PrinterChoice | null } | null {
  const c = getPrinterConfig(source);
  if (c.transport === "preview") return null;
  if (c.transport === "network") {
    return { label: `Network printer ${c.host ?? "(no address)"}`, printer: c.host ? { type: "network", host: c.host, port: c.port } : null };
  }
  if (c.transport === "device") return { label: c.device ?? "Cable printer", printer: null };
  return { label: c.queue ?? "Windows default printer", printer: c.queue ? { type: "windows", name: c.queue } : null };
}

function currentSetup() {
  const bill = describe("pos");
  const kitchen = describe("kitchen");
  const own = ["MODE", "HOST", "QUEUE", "DEVICE"].some((k) => process.env[`KITCHEN_PRINTER_${k}`]);
  return { bill, kitchen: { mode: !isKotPrintingEnabled() || !kitchen ? "off" : own ? "other" : "same", printer: own ? kitchen : null } };
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** GET /api/print/setup — the printers in use */
router.get("/", (_req, res) => {
  res.json({ success: true, data: currentSetup() });
});

/** GET /api/print/setup/installed — printers installed on the POS computer */
router.get("/installed", async (_req, res) => {
  try {
    res.json({ success: true, data: await installedPrinters() });
  } catch (err) {
    console.error("[Printer] Listing the installed printers failed:", message(err));
    res.status(500).json({ success: false, message: "The list of printers could not be read. Try again." });
  }
});

/** GET /api/print/setup/network — receipt printers that answer on this network */
router.get("/network", async (_req, res) => {
  try {
    res.json({ success: true, data: await networkPrinters() });
  } catch (err) {
    console.error("[Printer] Searching the network failed:", message(err));
    res.status(500).json({ success: false, message: "The network could not be searched. Type the address instead." });
  }
});

/** POST /api/print/setup/test — print a test page. Body: { printer, purpose?: "bill" | "kitchen" } */
router.post("/test", async (req, res) => {
  let printer: PrinterChoice;
  try {
    printer = parsePrinter(req.body?.printer);
  } catch (err) {
    res.status(400).json({ success: false, message: message(err) });
    return;
  }
  const purpose = req.body?.purpose === "kitchen" ? "Kitchen tickets" : "Bills";
  const page: ReceiptLine[] = [
    { type: "image", imagePath: DEFAULT_LOGO, align: "center" },
    { type: "text", content: "GUSTO POS", align: "center", bold: true, size: "double" },
    { type: "text", content: "Printer test", align: "center" },
    { type: "divider" },
    { type: "text", content: `${purpose} will print here.`, align: "center" },
    { type: "text", columns: [{ text: "Test item", width: 24 }, { text: "₹100.00", width: 18, align: "right" }] },
    { type: "divider" },
    { type: "text", content: new Date().toLocaleString("en-IN", { hour12: false }), align: "center" },
  ];
  try {
    await printTest(toConfig(printer), page);
    res.json({ success: true, message: "Test page sent" });
  } catch (err) {
    console.error("[Printer] Test print failed:", message(err));
    res.status(502).json({
      success: false,
      message:
        printer.type === "network"
          ? `The printer at ${printer.host} did not answer. Check that it is on, connected to the same network, and that the address is right.`
          : `Windows could not print on "${printer.name}". Check that it is on, connected, and still in the Windows printer list.`,
    });
  }
});

/** PUT /api/print/setup — save and use at once. Body: { bill, kitchen, printWaiting? } */
router.put("/", (req, res) => {
  let setup: PrinterSetup;
  try {
    setup = parseSetup(req.body ?? {});
  } catch (err) {
    res.status(400).json({ success: false, message: message(err) });
    return;
  }
  try {
    savePrinterSetup(setup);
  } catch (err) {
    console.error("[Printer] Saving the printer settings failed:", message(err));
    res.status(500).json({ success: false, message: "The printer could not be saved. Close any open settings file and try again." });
    return;
  }
  // Prints that failed on the old printer would otherwise all come out of the new one
  if (req.body?.printWaiting === true) void retryFailedPrints();
  else dropWaitingPrints();
  console.log(`[Printer] Set up by ${req.currentUser?.name}`);
  res.json({ success: true, message: "Printer saved", data: currentSetup() });
});

export { router as printerSetupRoutes };
