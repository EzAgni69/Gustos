/**
 * Gusto Sync Worker — Cloud Database Connection
 */

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@gusto/db-schema/cloud";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, "../../../.env") });
dotenv.config();

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error("DATABASE_URL environment variable is required");
}

/** Jobs of the pos-sync queue processed at the same time. */
export const CONCURRENCY = Math.max(1, Math.min(50, Math.trunc(Number(process.env.SYNC_WORKER_CONCURRENCY)) || 5));

// One connection per job that can run at once (pos-sync + 3 inventory + 2 webhook)
const client = postgres(connectionString, {
  max: CONCURRENCY + 5,
  connect_timeout: 10,
  // Come back within a second of the database returning, instead of up to 20 s
  backoff: (attempt) => Math.min(0.1 * 2 ** attempt, 1),
  // A statement stuck behind a lock gives up and is retried rather than blocking a slot forever
  connection: { statement_timeout: 30_000, idle_in_transaction_session_timeout: 60_000 },
});

// Initialize Drizzle ORM
export const db = drizzle(client, { schema });

/** Close the connection pool (graceful shutdown). */
export async function closeDb(): Promise<void> {
  await client.end({ timeout: 5 });
}
