import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { createHash } from "node:crypto";
import type { Database as DatabaseType } from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import * as schema from "@gusto/db-schema/local";
import dotenv from "dotenv";
import { openDatabase } from "./safety.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Load environment from project root or current working directory
dotenv.config();
if (fs.existsSync(path.resolve(__dirname, "../../../../.env"))) {
  dotenv.config({ path: path.resolve(__dirname, "../../../../.env") });
}

// Resolve database path from environment variables or default
const dbPath = process.env.POS_LOCAL_DB_PATH || "./data/local.sqlite";

const resolvedDbPath = path.resolve(dbPath);

// Checked, and repaired from the last good copy if damaged (see safety.ts)
export const sqlite: DatabaseType = openDatabase(resolvedDbPath);

// Initialize Drizzle ORM
export const db = drizzle(sqlite, { schema });

/**
 * Initializes the SQLite database schema by running any pending Drizzle migrations.
 */
export function initializeDatabase(): void {
  console.log(`[Database] Initializing SQLite database at ${resolvedDbPath}...`);

  const candidates = [
    path.resolve(__dirname, "../../../../packages/db-schema/drizzle/local"),
    // Built server started from the repo (apps/pos-local-server/dist/index.js)
    path.resolve(__dirname, "../../../packages/db-schema/drizzle/local"),
    path.resolve(__dirname, "../../packages/db-schema/drizzle/local"),
    path.resolve(__dirname, "../packages/db-schema/drizzle/local"),
    path.resolve(__dirname, "../server/db-schema/drizzle/local"),
    path.resolve(__dirname, "../db-schema/drizzle/local"),
    path.resolve(process.cwd(), "packages/db-schema/drizzle/local"),
    path.resolve(process.cwd(), "server/db-schema/drizzle/local"),
  ];

  const migrationsFolder = candidates.find((p) => fs.existsSync(p));

  // Check if tables already exist in SQLite database
  const existingTables = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='dining_tables'"
    )
    .get();

  if (migrationsFolder) {
    console.log(`[Database] Applying migrations from ${migrationsFolder}...`);
    try {
      migrate(db, { migrationsFolder });
      console.log("[Database] Migrations applied successfully!");
    } catch (error: any) {
      if (/already exists|duplicate column/i.test(`${error?.message} ${error?.cause?.message}`)) {
        catchUpMigrations(migrationsFolder);
      } else {
        console.error("[Database] Migration error:", error);
        throw error;
      }
    }
  } else if (existingTables) {
    console.log("[Database] Pre-seeded SQLite database ready (no migrations folder required).");
  } else {
    throw new Error(
      `Migrations folder not found and SQLite database is uninitialized.`
    );
  }

  ensurePerformanceIndexes();
}

/**
 * Some POS databases were set up without the list of applied migrations, so
 * migrate() stops at the first table that is already there and would never
 * reach a newer one: the next version's columns would be missing. Go through
 * every migration not on the list, skip what already exists, and complete the
 * list, so later updates apply normally.
 */
function catchUpMigrations(folder: string): void {
  const journal = JSON.parse(fs.readFileSync(path.join(folder, "meta/_journal.json"), "utf8")) as {
    entries: { tag: string; when: number }[];
  };
  sqlite.exec("CREATE TABLE IF NOT EXISTS `__drizzle_migrations` (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)");
  const last = (sqlite.prepare("SELECT max(created_at) AS at FROM `__drizzle_migrations`").get() as { at: number | null }).at ?? 0;
  let changes = 0;
  sqlite.transaction(() => {
    for (const entry of journal.entries) {
      if (entry.when <= Number(last)) continue;
      const text = fs.readFileSync(path.join(folder, `${entry.tag}.sql`), "utf8");
      for (const statement of text.split("--> statement-breakpoint")) {
        if (!statement.trim()) continue;
        try {
          sqlite.exec(statement);
          changes++;
        } catch (err) {
          if (!/already exists|duplicate column/i.test((err as Error).message)) throw err;
        }
      }
      sqlite
        .prepare("INSERT INTO `__drizzle_migrations` (hash, created_at) VALUES (?, ?)")
        .run(createHash("sha256").update(text).digest("hex"), entry.when);
    }
  })();
  console.log(`[Database] Existing database brought up to date (${changes} change(s))`);
}

/**
 * Indexes the screens and cloud sync depend on (migrations 0014 and 0015). Also created here
 * because some POS databases were set up without a migration journal, and on
 * those migrate() stops at the first "already exists" and never reaches 0014.
 * Without them every ticket list scans every ticket ever made, the sync sweep
 * scans every invoice once per order, each cloud upload sorts the whole outbox,
 * and each order change searches every unsent event's text: after a few months the POS freezes whenever a kitchen screen
 * refreshes, and every few minutes while the internet is down.
 */
function ensurePerformanceIndexes(): void {
  const statements = [
    "CREATE INDEX IF NOT EXISTS `kot_status_created_idx` ON `kitchen_order_tickets` (`status`,`created_at`)",
    "CREATE INDEX IF NOT EXISTS `kot_order_idx` ON `kitchen_order_tickets` (`order_id`)",
    "CREATE INDEX IF NOT EXISTS `kot_items_kot_idx` ON `kot_items` (`kot_id`)",
    "CREATE INDEX IF NOT EXISTS `order_items_order_idx` ON `order_items` (`order_id`)",
    "CREATE INDEX IF NOT EXISTS `invoices_order_idx` ON `invoices` (`order_id`)",
    "CREATE INDEX IF NOT EXISTS `sync_outbox_status_created_idx` ON `sync_outbox` (`status`,`created_at`)",
    'CREATE INDEX IF NOT EXISTS `sync_outbox_payload_key_idx` ON `sync_outbox` (substr("payload", 1, 49))',
    // Migration 0015: floor plan, open bills, day history, pass history
    "CREATE INDEX IF NOT EXISTS `orders_table_status_idx` ON `orders` (`table_id`,`status`)",
    "CREATE INDEX IF NOT EXISTS `orders_status_created_idx` ON `orders` (`status`,`created_at`)",
    "CREATE INDEX IF NOT EXISTS `orders_created_idx` ON `orders` (`created_at`)",
    "CREATE INDEX IF NOT EXISTS `invoices_created_idx` ON `invoices` (`created_at`)",
    "CREATE INDEX IF NOT EXISTS `event_log_order_idx` ON `event_log` (`order_id`)",
    "CREATE INDEX IF NOT EXISTS `kot_bumped_idx` ON `kitchen_order_tickets` (`expo_bumped_at`)",
    "CREATE INDEX IF NOT EXISTS `kot_items_order_item_idx` ON `kot_items` (`order_item_id`)",
  ];
  for (const sql of statements) {
    try {
      sqlite.exec(sql);
    } catch (err) {
      console.error("[Database] Could not create index:", sql, err instanceof Error ? err.message : err);
    }
  }
}
