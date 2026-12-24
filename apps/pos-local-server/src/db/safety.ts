/**
 * Gusto POS Local Server — Keeping the database file safe
 *
 * A POS computer gets switched off at the wall and its disk wears out. So:
 *  - the file is checked every time the POS starts;
 *  - a copy is made while the POS runs and once more when it closes
 *    (<data folder>/backups);
 *  - a damaged file is set aside, never deleted, and the newest good copy takes
 *    its place, together with every newer bill that can still be read from the
 *    damaged file. Whatever is missing after that is still in the cloud, for
 *    everything uploaded before the damage.
 */

import fs from "node:fs";
import path from "node:path";
import Database, { type Database as DatabaseType } from "better-sqlite3";

const COPIES_TO_KEEP = 8;
/** Bill numbers skipped after a repair, when the last number used cannot be read. */
const NUMBER_GAP = 500;

const backupDir = (dbPath: string) => path.join(path.dirname(dbPath), "backups");

function isDamage(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code ?? "";
  return code.startsWith("SQLITE_CORRUPT") || code === "SQLITE_NOTADB";
}

/** "ok", or what is wrong with the file. Errors other than damage are thrown. */
function checkFile(db: DatabaseType): string {
  try {
    const run = () => String(db.pragma("quick_check(1)", { simple: true }));
    const first = run();
    if (first === "ok") return first;
    // Only an index out of step with its table? Those can be rebuilt.
    db.exec("REINDEX");
    return run();
  } catch (err) {
    if (isDamage(err)) return (err as Error).message;
    throw err;
  }
}

/** Every statement that says "saved" must be on the disk, not in Windows' memory. */
function configure(db: DatabaseType): DatabaseType {
  db.pragma("journal_mode = WAL");
  // The default for WAL (NORMAL) may lose the last bills in a power cut
  db.pragma("synchronous = FULL");
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");
  return db;
}

/** Open the POS database, repairing it from the last good copy if it is damaged. */
export function openDatabase(dbPath: string): DatabaseType {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  if (dbPath === ":memory:" || !fs.existsSync(dbPath) || fs.statSync(dbPath).size === 0) {
    return configure(new Database(dbPath));
  }

  let db: DatabaseType | null = null;
  let problem: string;
  try {
    db = new Database(dbPath);
    problem = checkFile(db);
    if (problem === "ok") return configure(db);
  } catch (err) {
    if (!isDamage(err)) throw err;
    problem = (err as Error).message;
  }
  try { db?.close(); } catch { /* it is being replaced */ }

  console.error(`[Database] ⚠️ The database file is damaged (${problem}). Repairing from the last good copy...`);
  const damaged = `${dbPath}.damaged-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  for (const suffix of ["", "-wal", "-shm"]) {
    if (fs.existsSync(dbPath + suffix)) fs.renameSync(dbPath + suffix, damaged + suffix);
  }

  const copy = listCopies(dbPath).reverse().find((file) => {
    try {
      const candidate = new Database(file, { readonly: true });
      try { return checkFile(candidate) === "ok"; } finally { candidate.close(); }
    } catch {
      return false;
    }
  });
  if (copy) {
    fs.copyFileSync(copy, dbPath);
    console.error(`[Database] Put back the copy ${path.basename(copy)}. The damaged file is kept as ${path.basename(damaged)}`);
  } else {
    console.error(
      `[Database] There is no copy to put back: starting with an empty database (menu, tables and staff download again from the cloud). The damaged file is kept as ${path.basename(damaged)}`
    );
  }
  const repaired = configure(new Database(dbPath));
  if (copy) rescueNewerRows(repaired, damaged);
  return repaired;
}

const RESCUE_TABLES = [
  "orders", "order_items", "kitchen_order_tickets", "kot_items", "invoices",
  "cashier_shifts", "event_log", "sync_outbox", "deletion_requests",
];

/** Bring over what was sold after the copy was made, as far as it can be read. */
function rescueNewerRows(db: DatabaseType, damagedPath: string): void {
  let rescued = 0;
  let numbersRead = false;
  let old: DatabaseType | null = null;
  db.pragma("foreign_keys = OFF");
  try {
    old = new Database(damagedPath, { readonly: true });
    for (const table of RESCUE_TABLES) {
      try {
        const from = Number((db.prepare(`SELECT coalesce(max(rowid), 0) AS n FROM ${table}`).get() as { n: number }).n);
        const columns = (db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name);
        const put = db.prepare(`INSERT OR IGNORE INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`);
        for (const row of old.prepare(`SELECT * FROM ${table} WHERE rowid > ? ORDER BY rowid`).iterate(from) as Iterable<Record<string, unknown>>) {
          rescued += put.run(...columns.map((c) => row[c] ?? null)).changes;
        }
      } catch (err) {
        console.error(`[Database] Could not read all of "${table}" from the damaged file: ${(err as Error).message}`);
      }
    }
    try {
      const raise = db.prepare(
        "INSERT INTO sequences (id, current_value, date_key) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET current_value = max(current_value, excluded.current_value)"
      );
      for (const s of old.prepare("SELECT id, current_value AS v, date_key AS d FROM sequences").all() as { id: string; v: number; d: string }[]) raise.run(s.id, s.v, s.d);
      numbersRead = true;
    } catch { /* handled below */ }
  } catch (err) {
    console.error(`[Database] Nothing more could be read from the damaged file: ${(err as Error).message}`);
  } finally {
    try { old?.close(); } catch { /* read-only */ }
  }
  try {
    // A bill number given to a guest must never be given out again
    if (!numbersRead) {
      const d = new Date();
      const today = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
      const skip = db.prepare(
        "INSERT INTO sequences (id, current_value, date_key) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET current_value = current_value + excluded.current_value"
      );
      for (const kind of ["order", "kot", "invoice"]) skip.run(`${kind}-${today}`, NUMBER_GAP, today);
    }
    db.exec(`
      DELETE FROM order_items WHERE order_id NOT IN (SELECT id FROM orders);
      DELETE FROM kitchen_order_tickets WHERE order_id NOT IN (SELECT id FROM orders);
      DELETE FROM kot_items WHERE kot_id NOT IN (SELECT id FROM kitchen_order_tickets) OR order_item_id NOT IN (SELECT id FROM order_items);
      DELETE FROM invoices WHERE order_id NOT IN (SELECT id FROM orders);
      UPDATE orders SET status = 'COMPLETED' WHERE status NOT IN ('COMPLETED','CANCELLED','MERGED')
        AND id IN (SELECT order_id FROM invoices WHERE is_paid = 1);
    `);
  } catch (err) {
    console.error(`[Database] Tidying after the repair failed: ${(err as Error).message}`);
  }
  db.pragma("foreign_keys = ON");
  console.error(`[Database] Repair finished: ${rescued} newer record(s) brought over from the damaged file`);
}

// ─── Copies ───

/** Copies of this database, oldest first. */
function listCopies(dbPath: string): string[] {
  const dir = backupDir(dbPath);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /^local-\d{4}-\d{2}-\d{2}T.*\.sqlite$/.test(f))
    .map((f) => path.join(dir, f))
    .sort();
}

/** Copies are made beside the data: skip when the disk has little room left. */
function hasRoom(dbPath: string): boolean {
  try {
    const disk = fs.statfsSync(path.dirname(dbPath));
    return disk.bavail * disk.bsize > fs.statSync(dbPath).size * 3 + 200 * 1024 * 1024;
  } catch {
    return true;
  }
}

/** Keep the newest three copies and the last one of each earlier day. */
function pruneCopies(dbPath: string): void {
  const copies = listCopies(dbPath).reverse();
  const days = new Set<string>();
  const keep = copies.filter((file, i) => {
    const day = path.basename(file).slice(6, 16);
    const first = !days.has(day);
    days.add(day);
    return i < 3 || first;
  });
  const kept = new Set(keep.slice(0, COPIES_TO_KEEP));
  for (const file of copies) if (!kept.has(file)) fs.rmSync(file, { force: true });
}

const copyName = (dbPath: string) =>
  path.join(backupDir(dbPath), `local-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite`);

/** Copy the live database in small steps, without holding up the POS. */
export async function backupDatabase(db: DatabaseType): Promise<string | null> {
  if (db.memory || !hasRoom(db.name)) return null;
  fs.mkdirSync(backupDir(db.name), { recursive: true });
  const target = copyName(db.name);
  await db.backup(`${target}.part`);
  fs.renameSync(`${target}.part`, target);
  pruneCopies(db.name);
  return target;
}

/** The copy made at closing time: the database is already closed and complete. */
export function backupClosedDatabase(dbPath: string): void {
  if (!fs.existsSync(dbPath) || !hasRoom(dbPath)) return;
  fs.mkdirSync(backupDir(dbPath), { recursive: true });
  const target = copyName(dbPath);
  fs.copyFileSync(dbPath, `${target}.part`);
  fs.renameSync(`${target}.part`, target);
  pruneCopies(dbPath);
}
