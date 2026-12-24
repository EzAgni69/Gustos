/** Power cuts, damaged files, old databases and printers that go away. */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { Pos, STAFF, TABLES, fakePrinter, freePort, line, sleep, until } from "./harness.js";

let pos: Pos;
afterEach(() => pos?.dispose());
const MIGRATIONS = path.resolve(import.meta.dirname, "../../../packages/db-schema/drizzle/local");
const sale = async () => { const o = await pos.order({}); return pos.ok("POST", `/orders/${o.id}/checkout`, { paymentMode: "CASH" }); };
const backups = () => { const d = path.join(pos.dir, "backups"); return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith(".sqlite")) : []; };

describe("power cuts", () => {
  it("writes each bill through to the disk before saying it is paid", async () => {
    // In-process: the setting belongs to the server's own connection
    pos = new Pos();
    process.env.POS_LOCAL_DB_PATH = path.join(pos.dir, "x.sqlite");
    const { sqlite } = await import("../src/db/index.js");
    expect(sqlite.pragma("synchronous", { simple: true })).toBe(2);
    sqlite.close();
  });

  it("loses no paid bill and leaves no half order, plug pulled 3 times in a rush", async () => {
    pos = await new Pos().start();
    const paid: string[] = [];
    for (let round = 0; round < 3; round++) {
      let stop = false;
      const devices = Array.from({ length: 8 }, async (_, w) => {
        while (!stop) {
          try {
            const o = await pos.order({ table: TABLES[w]!.id, items: [line(w % 4, 2), line(0, 1)] });
            await pos.ok("POST", `/orders/${o.id}/checkout`, { paymentMode: "CASH" });
            paid.push(o.id);
          } catch { if (!stop) await sleep(5); }
        }
      });
      await sleep(1200);
      await pos.kill();
      stop = true;
      await Promise.all(devices);
      await pos.start({ seed: false });
    }
    expect(paid.length).toBeGreaterThan(50);
    const done = new Set(pos.read("select order_id o from invoices where is_paid=1").map((r) => r.o));
    expect(paid.filter((id) => !done.has(id))).toEqual([]);
    expect(pos.read("select count(*) n from orders o where status='COMPLETED' and not exists (select 1 from invoices i where i.order_id=o.id)")[0].n).toBe(0);
    expect(pos.read("select invoice_number n, count(*) c from invoices group by 1 having c>1")).toEqual([]);
    expect(pos.read("pragma integrity_check")[0].integrity_check).toBe("ok");
  }, 60_000);
});

describe("the database file", () => {
  it("is copied while the POS runs", async () => {
    pos = await new Pos({ POS_BACKUP_FIRST_MS: "300" }).start();
    const bill = await sale();
    await until(() => backups().length > 0, 10_000, "a backup");
    await pos.stop(); // closing time makes a last copy
    const copy = new Database(path.join(pos.dir, "backups", backups().sort().pop()!), { readonly: true });
    expect(copy.prepare("select count(*) n from invoices where invoice_number=?").get(bill.invoiceNumber)).toEqual({ n: 1 });
    copy.close();
  });

  it("is brought back from the last copy when it is damaged, and the damaged one is kept", async () => {
    pos = await new Pos({ POS_BACKUP_FIRST_MS: "300" }).start();
    const bill = await sale();
    await pos.stop();
    const size = fs.statSync(pos.file).size;
    const fd = fs.openSync(pos.file, "r+");
    fs.writeSync(fd, Buffer.alloc(size - 4096, 0xab), 0, size - 4096, 4096);
    fs.closeSync(fd);
    await pos.start({ seed: false });
    expect(pos.read("select count(*) n from invoices where invoice_number=?", bill.invoiceNumber)[0].n).toBe(1);
    expect(fs.readdirSync(pos.dir).some((f) => f.includes("damaged"))).toBe(true);
    await sale();
  }, 40_000);

  it("keeps bills made after the last copy, and never repeats a bill number", async () => {
    pos = await new Pos({ POS_BACKUP_FIRST_MS: "300" }).start();
    const before = await sale();
    await until(() => backups().length > 0, 10_000, "a backup");
    const after = [await sale(), await sale(), await sale()];
    await pos.kill();
    // Fold the journal in, then ruin one page of an index the bills do not need
    const db = new Database(pos.file);
    db.pragma("wal_checkpoint(TRUNCATE)");
    const page = (db.prepare("select rootpage r from sqlite_master where name='dining_tables'").get() as { r: number }).r;
    db.close();
    const fd = fs.openSync(pos.file, "r+");
    fs.writeSync(fd, Buffer.alloc(4096, 0xab), 0, 4096, (page - 1) * 4096);
    fs.closeSync(fd);
    await pos.start({ seed: false });
    expect(fs.readdirSync(pos.dir).some((f) => f.includes("damaged"))).toBe(true);
    const next = await sale();
    const numbers = pos.read("select invoice_number n from invoices").map((r) => r.n);
    for (const bill of [before, ...after, next]) expect(numbers).toContain(bill.invoiceNumber);
    expect(new Set(numbers).size).toBe(numbers.length);
  }, 40_000);

  it("starts again from the cloud when it is damaged and there is no copy", async () => {
    pos = new Pos();
    fs.writeFileSync(pos.file, Buffer.alloc(40_960, 0x5a));
    await pos.start();
    await sale();
    expect(fs.readdirSync(pos.dir).some((f) => f.includes("damaged"))).toBe(true);
  }, 40_000);

  it("gets new versions of the tables even when it was set up without a list of updates", async () => {
    pos = new Pos();
    const db = new Database(pos.file);
    for (const f of fs.readdirSync(MIGRATIONS).filter((f) => /^000\d.*\.sql$/.test(f)).sort()) for (const s of fs.readFileSync(path.join(MIGRATIONS, f), "utf8").split("--> statement-breakpoint")) if (s.trim()) db.exec(s);
    db.close();
    await pos.start(); // seeding needs columns added by later updates
    await sale();
    const missing = pos.read("select name from pragma_table_info('dining_tables')").map((c) => c.name);
    expect(missing).toContain("shape");
    const last = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort().pop()!;
    const hash = createHash("sha256").update(fs.readFileSync(path.join(MIGRATIONS, last), "utf8")).digest("hex");
    expect(pos.read("select count(*) n from __drizzle_migrations where hash=?", hash)[0].n).toBe(1);
  });

  it("does not open twice: a second POS leaves the first one alone", async () => {
    pos = await new Pos().start();
    const second = new Pos({ POS_LOCAL_DB_PATH: pos.file });
    second.port = pos.port;
    await second.start({ seed: false, expectExit: true });
    await until(() => second.exitCode !== null, 15_000, "the second POS to give up");
    await sale();
    await second.dispose();
  }, 40_000);
});

describe("printers", () => {
  const withPrinter = (port: number) => ({ KITCHEN_PRINTER_HOST: "127.0.0.1", KITCHEN_PRINTER_PORT: String(port), POS_BILL_PRINTER_HOST: "127.0.0.1", POS_BILL_PRINTER_PORT: String(port), PRINT_RETRY_MS: "400" });

  it("print a burst of tickets at once, each exactly once, in order", async () => {
    const printer = await fakePrinter();
    pos = await new Pos(withPrinter(printer.port)).start();
    const orders = await Promise.all(Array.from({ length: 12 }, () => pos.order({ fire: false })));
    const kots = await Promise.all(orders.map((o) => pos.ok("POST", `/orders/${o.id}/kot`, {})));
    await until(() => printer.printed.length >= 12, 3000, "12 tickets");
    await sleep(700);
    expect(printer.printed).toHaveLength(12);
    for (const k of kots) expect(printer.printed.filter((p) => p.includes(k.kotNumber))).toHaveLength(1);
    expect(printer.refused).toBe(0);
    await printer.close();
  }, 30_000);

  it("print what is waiting once the paper is back, even after many tries", async () => {
    const port = await freePort();
    pos = await new Pos(withPrinter(port)).start();
    const o = await pos.order({});
    await sleep(3000); // more than the old limit of 3 tries
    const printer = await fakePrinter(port);
    await until(() => printer.printed.some((p) => p.includes(o.kots[0].kotNumber)), 4000, "the waiting ticket");
    await printer.close();
  }, 30_000);

  it("never hold up a sale", async () => {
    pos = await new Pos(withPrinter(await freePort())).start();
    const o = await pos.order({ table: TABLES[0]!.id });
    expect((await pos.request("POST", `/orders/${o.id}/checkout`, { paymentMode: "CASH" })).status).toBe(200);
    expect((await pos.request("POST", `/print/bill/${o.id}`, {})).ms).toBeLessThan(1000);
  });
});

it("keeps everyone signed in after a restart", async () => {
  pos = await new Pos().start();
  await pos.token("waiter");
  await pos.stop();
  await pos.start({ seed: false });
  expect((await pos.request("GET", "/auth/me", undefined, "waiter")).body.data.id).toBe(STAFF.waiter.id);
});
