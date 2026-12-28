/** Setting up a printer from the POS screen, without opening .env. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Pos, fakePrinter, freePort, sleep, until } from "./harness.js";
import { loadLogo, toBitmap } from "../src/services/receipt-logo.js";
import { neighbours, parseWindowsPrinters } from "../src/services/printer-discovery.js";

let root: string;
let pos: Pos;
const envFile = () => fs.readFileSync(path.join(root, ".env"), "utf8");
const lan = (port: number) => ({ type: "network", host: "127.0.0.1", port });
const NAME = "EPSON  TM-T82   Receipt Printer (Copy 1) #2 ";

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "gusto-printer-"));
  // Windows line ends, and printer lines someone typed earlier
  fs.writeFileSync(path.join(root, ".env"), "# My branch\r\nPOS_API_KEY=secret-key\r\nPOS_BILL_PRINTER_HOST=10.0.0.9\r\nKOT_AUTO_PRINT=true\r\nCAPTAIN_BILL_PRINTER_HOST=10.0.0.8\r\n");
  pos = new Pos({ GUSTO_POS_ROOT: root, PRINT_RETRY_MS: "60000" });
});
afterEach(async () => {
  await pos.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("printer setup", () => {
  it("tests, saves and uses a printer at once, and keeps it after a restart", async () => {
    const printer = await fakePrinter();
    await pos.start();
    expect((await pos.request("GET", "/print/queue-status")).body.data.configured).toBe(false);

    await pos.ok("POST", "/print/setup/test", { printer: lan(printer.port) }, "manager");
    await until(() => printer.printed.length === 1, 3000, "the test page");
    expect(printer.printed[0]).toContain("Rs.100.00");
    expect((await pos.request("GET", "/print/queue-status")).body.data.configured).toBe(false); // a test saves nothing

    await pos.ok("PUT", "/print/setup", { bill: lan(printer.port), kitchen: "same" }, "manager");
    const o = await pos.order({});
    await until(() => printer.printed.some((p) => p.includes(o.kots[0].kotNumber)), 3000, "the kitchen ticket");
    await pos.ok("POST", `/orders/${o.id}/checkout`, { paymentMode: "UPI" });
    expect((await pos.ok("POST", `/print/reprint/${o.id}`, {})).printerConfigured).toBe(true);
    await until(() => printer.printed.some((p) => p.includes("DUPLICATE")), 3000, "the duplicate bill");
    const bill = printer.printed.find((p) => p.includes("DUPLICATE"))!;
    expect(bill).toContain("\x1ba\x01\x1dv0\x00\x20\x00"); // the logo, centred, 256 dots wide
    expect(bill.indexOf("\x1dv0")).toBeLessThan(bill.indexOf("DUPLICATE"));

    expect(envFile()).toContain("# My branch\r\nPOS_API_KEY=secret-key\r\nCAPTAIN_BILL_PRINTER_HOST=10.0.0.8\r\n");
    expect(envFile()).not.toContain("10.0.0.9");
    expect(fs.readdirSync(root).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // The launcher still passes what it read when the computer started
    await pos.stop();
    await pos.start({ seed: false, env: { POS_BILL_PRINTER_MODE: "network", POS_BILL_PRINTER_HOST: "10.0.0.9" } });
    expect((await pos.ok("GET", "/print/setup", undefined, "manager")).bill.printer).toEqual(lan(printer.port));
    await printer.close();
  }, 60_000);

  it("keeps a Windows name with many spaces exactly, also after a restart and a second save", async () => {
    await pos.start();
    const setup = { bill: { type: "windows", name: NAME }, kitchen: { type: "network", host: "127.0.0.1", port: await freePort() } };
    await pos.ok("PUT", "/print/setup", setup, "owner");
    await pos.ok("PUT", "/print/setup", setup, "owner");
    expect(envFile().match(/BILL_PRINTER_QUEUE/g)).toHaveLength(1);
    await pos.stop();
    await pos.start({ seed: false });
    const now = await pos.ok("GET", "/print/setup", undefined, "owner");
    expect(now.bill.printer.name).toBe(NAME);
    expect(now.kitchen).toMatchObject({ mode: "other", printer: { printer: setup.kitchen } });
  }, 60_000);

  it("prints what was waiting only when asked", async () => {
    await pos.start({ env: { BILL_PRINTER_HOST: "127.0.0.1", BILL_PRINTER_PORT: String(await freePort()) } });
    const printer = await fakePrinter();
    const o = await pos.order({ fire: false });
    const fail = async () => {
      await pos.ok("POST", `/print/bill/${o.id}`, {});
      await until(() => pos.read("select count(*) n from print_queue where status='FAILED'")[0].n === 1, 3000, "a failed print");
    };
    await fail();
    await pos.ok("PUT", "/print/setup", { bill: lan(await freePort()), kitchen: "off" }, "manager");
    expect(pos.read("select count(*) n from print_queue where status='FAILED'")[0].n).toBe(0);
    await fail();
    await pos.ok("PUT", "/print/setup", { bill: lan(printer.port), kitchen: "off", printWaiting: true }, "manager");
    await until(() => printer.printed.length === 1, 3000, "the waiting bill");
    await sleep(300);
    expect(printer.printed).toHaveLength(1);
    await printer.close();
  }, 60_000);

  it("is for managers, and refuses anything that could add lines to the settings", async () => {
    await pos.start();
    const before = envFile();
    for (const role of ["cashier", "waiter", "kitchen"] as const) {
      expect((await pos.request("PUT", "/print/setup", { bill: lan(9100), kitchen: "off" }, role)).status).toBe(403);
      expect((await pos.request("POST", "/print/setup/test", { printer: lan(9100) }, role)).status).toBe(403);
      expect((await pos.request("GET", "/print/setup/network", undefined, role)).status).toBe(403);
    }
    const bad = [{ type: "windows", name: "A\nPOS_API_KEY=x" }, { type: "windows", name: ' " ' }, { type: "windows", name: " " }, { type: "network", host: "1.2.3.4\nA=b" }, { type: "network", host: "printer" }, { type: "network", host: "1.2.3.4", port: 0 }, {}, undefined];
    for (const bill of bad) expect((await pos.request("PUT", "/print/setup", { bill, kitchen: "off" }, "manager")).status).toBe(400);
    expect((await pos.request("PUT", "/print/setup", { bill: null, kitchen: "same" }, "manager")).status).toBe(400);
    expect(envFile()).toBe(before);
    const test = await pos.request("POST", "/print/setup/test", { printer: lan(await freePort()) }, "manager");
    expect(test.status).toBe(502);
    expect(test.body.message).toMatch(/did not answer/);
  }, 60_000);
});

describe("the logo", () => {
  it("prints dark dots only, without its empty border", () => {
    // 4 x 2: a clear edge, one red dot, one see-through black dot, one white dot
    const data = new Uint8Array([0, 0, 0, 0, 200, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 255]);
    const b = toBitmap({ width: 4, height: 2, data })!;
    expect(b.bytesPerRow).toBe(32);
    expect([b.data[0], b.data[15], b.data[31]]).toEqual([255, 0, 255]);
  });

  it("never stops a bill when the picture is missing or damaged", () => {
    const file = path.join(root, "logo.png");
    expect(loadLogo(file)).toBeNull();
    fs.writeFileSync(file, "not a picture");
    expect(loadLogo(file)).toBeNull();
  });
});

it("reads the Windows printer list", () => {
  expect(parseWindowsPrinters("")).toEqual([]);
  const list = parseWindowsPrinters(JSON.stringify([
    { name: NAME, isDefault: true, port: "USB001" },
    { name: "Microsoft Print to PDF", isDefault: false, port: "PORTPROMPT:" },
  ]));
  expect(list.map((p) => [p.name, p.isVirtual])).toEqual([[NAME, false], ["Microsoft Print to PDF", true]]);
});

it("searches the computer's own network only", () => {
  const all = neighbours("192.168.1.20");
  expect(all).toHaveLength(253);
  expect(all).not.toContain("192.168.1.20");
  expect(all.every((a) => a.startsWith("192.168.1."))).toBe(true);
});
