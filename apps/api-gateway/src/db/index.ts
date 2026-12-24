/**
 * Gusto API Gateway — PostgreSQL Database Connection
 *
 * Connects to the cloud PostgreSQL database using postgres.js driver
 * and initializes Drizzle ORM with the cloud schema.
 */

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@gusto/db-schema/cloud";
import dotenv from "dotenv";

import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, "../../../../.env") });

const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  throw new Error("DATABASE_URL environment variable is required");
}

function connect() {
  const client = postgres(DATABASE_URL!, {
    max: Math.max(1, Math.min(100, Math.trunc(Number(process.env.DB_POOL_MAX)) || 10)),
    idle_timeout: 20,
    connect_timeout: 10,
    // Queries wait while a lost connection is retried. The driver's own pauses grow
    // to 20 s each, which leaves people watching a spinner long after the database
    // went away, and again after it came back.
    backoff: (attempt) => Math.min(0.1 * 2 ** attempt, 1),
    // One runaway report or forgotten transaction must not hold a connection for good
    connection: { statement_timeout: 30_000, idle_in_transaction_session_timeout: 60_000 },
    types: {
      numeric: {
        to: 1700,
        from: [1700],
        parse: parseFloat,
        serialize: (x: any) => x.toString()
      }
    }
  });
  // Drizzle also prepares the client's date handling, so every new client goes through it
  drizzle(client, { schema });
  return client;
}

type Client = ReturnType<typeof connect>;
let current = connect();

/** Always the current pool, also after `replacePool()`. */
export const pgClient = new Proxy(function () {} as unknown as Client, {
  get(_target, property) {
    const value = (current as any)[property];
    return typeof value === "function" ? value.bind(current) : value;
  },
  apply(_target, _this, args) {
    return (current as any)(...args);
  },
});

// Initialize Drizzle ORM with cloud schema
export const db = drizzle(pgClient, { schema });

/**
 * Give up on every running and waiting query and start with fresh connections.
 * Used when the database has stopped answering: a write whose user was already
 * told "try again" must not be carried out minutes later.
 */
export function replacePool(): void {
  const old = current;
  current = connect();
  old.end({ timeout: 0 }).catch(() => undefined);
}

// ─── Is the database there? ───
// Asked on a connection of its own, so a busy pool is not mistaken for an outage.

const connectProbe = () => postgres(DATABASE_URL!, { max: 1, idle_timeout: 60, connect_timeout: 3, backoff: () => 0.1 });
let probe = connectProbe();
let asking: Promise<boolean> | null = null;

export function databaseAnswers(timeoutMs = 3_000): Promise<boolean> {
  asking ??= (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answered = await Promise.race([
      probe`select 1`.then(() => true, () => false),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
    clearTimeout(timer);
    if (!answered) {
      const old = probe;
      probe = connectProbe();
      old.end({ timeout: 0 }).catch(() => undefined);
    }
    return answered;
  })().finally(() => { asking = null; });
  return asking;
}

/** Close every connection (graceful shutdown). */
export async function closeDb(): Promise<void> {
  await Promise.all([current.end({ timeout: 5 }), probe.end({ timeout: 1 })]);
}
