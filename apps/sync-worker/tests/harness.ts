/**
 * Runs the REAL worker as a child process against a throwaway Postgres + Redis,
 * so tests can kill it, restart it and replay events in any order.
 *
 * Needs SYNC_TEST_DATABASE_URL (migrated, database name containing "synctest")
 * and SYNC_TEST_REDIS_URL, both on this machine — see README.md in this folder.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { Queue } from "bullmq";

// Test files run side by side, each in its own "lane": a copy of the test
// database (made by global-setup.ts) and its own Redis database number.
const lane = Number(process.env.VITEST_POOL_ID ?? 1);
export const DB_URL = process.env.SYNC_TEST_DATABASE_URL ? `${process.env.SYNC_TEST_DATABASE_URL}_${lane}` : "";
export const REDIS_URL = process.env.SYNC_TEST_REDIS_URL ? `${process.env.SYNC_TEST_REDIS_URL}/${lane}` : "";
export const enabled = Boolean(DB_URL && REDIS_URL);

// These tests write and delete freely: never let them near a real database
for (const url of enabled ? [DB_URL, REDIS_URL] : []) {
  if (!["127.0.0.1", "localhost"].includes(new URL(url).hostname)) throw new Error("Sync tests only run against localhost");
}
if (enabled && !new URL(DB_URL).pathname.includes("synctest")) throw new Error('Test database name must contain "synctest"');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const uuid = randomUUID;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const sql = enabled ? postgres(DB_URL, { max: 5, onnotice: () => {} }) : (undefined as never);
const r = enabled ? new URL(REDIS_URL) : null;
const connection = { host: r?.hostname, port: Number(r?.port), db: lane, maxRetriesPerRequest: null };

// Same job options as the gateway (apps/api-gateway/src/config/queue.ts)
const defaultJobOptions = {
  attempts: 3,
  backoff: { type: "exponential", delay: 2000 },
  removeOnComplete: { age: 3600, count: 5000 },
  removeOnFail: { age: 7 * 24 * 3600, count: 5000 },
};
export const queue = enabled ? new Queue("pos-sync", { connection, defaultJobOptions }) : (undefined as never);
export const inventory = enabled ? new Queue("inventory-deduction", { connection }) : (undefined as never);
export const webhooks = enabled ? new Queue("webhook-processing", { connection, defaultJobOptions }) : (undefined as never);

/** Start a test file from empty queues with a running worker. */
export async function open(env: Record<string, string> = {}): Promise<void> {
  for (const q of [queue, inventory, webhooks]) await q.obliterate({ force: true });
  await startWorker(env);
}
export async function close(): Promise<void> {
  await stopWorker();
  await Promise.all([queue.close(), inventory.close(), webhooks.close()]);
  await sql.end();
}

// POS clock for the tests: every event gets a later time
let clock = Date.now() - 3_600_000;
export const tick = (ms = 1000) => (clock += ms);
export const now = () => clock;

let child: ChildProcess | null = null;
export let output = "";

export async function startWorker(env: Record<string, string> = {}, waitReady = true): Promise<ChildProcess> {
  output = "";
  const proc = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: DB_URL, REDIS_URL, SENTRY_DSN: "", SYNC_WORKER_CONCURRENCY: "5", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child = proc;
  const onData = (d: Buffer) => { output = (output + d).slice(-400_000); };
  proc.stdout!.on("data", onData);
  proc.stderr!.on("data", onData);
  if (waitReady) await until(() => output.includes("Listening") || proc.exitCode !== null, 30_000, "worker start");
  return proc;
}

export async function stopWorker(signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  const proc = child;
  child = null;
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((res) => proc.once("exit", res));
  proc.kill(signal);
  await exited;
}

export async function until(check: () => boolean | Promise<boolean>, timeout = 20_000, what = "condition"): Promise<void> {
  const end = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}\n${output.slice(-1500)}`);
    await sleep(50);
  }
}

/** Every queue empty: nothing waiting, running or waiting to retry. */
export async function drained(timeout = 30_000): Promise<void> {
  await until(async () => {
    let n = 0;
    for (const q of [queue, inventory]) {
      const c = await q.getJobCounts("waiting", "active", "delayed", "prioritized", "paused");
      n += Object.values(c).reduce((a, b) => a + b, 0);
    }
    return n === 0;
  }, timeout, "queues to drain");
}

// ─── Shop fixtures ───

export interface Shop {
  org: string; outlet: string; tables: string[]; items: { id: string; name: string; price: number }[]; dough: string;
}

export async function createShop({ locked = false, tables = 4 } = {}): Promise<Shop> {
  const [org, franchise, outlet, category, dough] = [uuid(), uuid(), uuid(), uuid(), uuid()];
  await sql`insert into organizations (id, name, slug) values (${org}, 'Test', ${org})`;
  await sql`insert into franchises (id, organization_id, name) values (${franchise}, ${org}, 'F')`;
  await sql`insert into outlets (id, franchise_id, organization_id, name, require_deletion_approval) values (${outlet}, ${franchise}, ${org}, 'O', ${locked})`;
  await sql`insert into menu_categories (id, outlet_id, name) values (${category}, ${outlet}, 'Pizza')`;
  await sql`insert into inventory_items (id, organization_id, name, unit) values (${dough}, ${org}, 'Dough', 'kg')`;
  const shop: Shop = { org, outlet, tables: [], items: [], dough };
  for (let i = 0; i < tables; i++) {
    const id = uuid();
    await sql`insert into dining_tables (id, outlet_id, name, capacity) values (${id}, ${outlet}, ${"T" + (i + 1)}, 4)`;
    shop.tables.push(id);
  }
  for (let i = 0; i < 5; i++) {
    const item = { id: uuid(), name: `Pizza ${i}`, price: 100 + i * 50 };
    const recipe = uuid();
    await sql`insert into menu_items (id, category_id, outlet_id, name, price) values (${item.id}, ${category}, ${outlet}, ${item.name}, ${item.price})`;
    await sql`insert into recipes (id, menu_item_id) values (${recipe}, ${item.id})`;
    await sql`insert into recipe_ingredients (recipe_id, inventory_item_id, quantity, unit) values (${recipe}, ${dough}, 0.25, 'kg')`;
    shop.items.push(item);
  }
  return shop;
}

/** Delivers an event as the gateway would. `at` = POS clock, `arrived` = when the gateway queued it. */
export function send(shop: Shop, eventType: string, payload: Record<string, unknown>, at: number, arrived = at) {
  return queue.add(
    eventType,
    { eventType, payload: { ...payload, outletId: shop.outlet, organizationId: shop.org }, localTimestamp: new Date(at).toISOString() },
    { jobId: `pos-${uuid()}`, timestamp: arrived }
  );
}

/** Like `send`, but saved in Postgres first, as the gateway does (services/till-inbox.ts). */
export async function deliver(shop: Shop, eventType: string, payload: Record<string, unknown>, at: number, arrived = at, inRedis = true) {
  const inboxId = uuid();
  const jobId = `pos-${uuid()}`;
  const data = { eventType, payload: { ...payload, outletId: shop.outlet, organizationId: shop.org }, localTimestamp: new Date(at).toISOString(), inboxId };
  await sql`insert into sync_queue (id, outlet_id, event_type, payload, local_timestamp, status, created_at)
    values (${inboxId}, ${shop.outlet}, ${eventType}, ${JSON.stringify({ jobId, data })}, ${data.localTimestamp}, 'RECEIVED', ${new Date(arrived).toISOString()})`;
  if (inRedis) await queue.add(eventType, data, { jobId, timestamp: arrived });
  return { inboxId, jobId };
}
export const inbox = async (shop: Shop) => (await sql`select id, status from sync_queue where outlet_id = ${shop.outlet}`) as unknown as { id: string; status: string }[];
/** Redis comes back empty, as after a restart without a disk. */
export async function wipeRedis(): Promise<void> {
  await (await queue.client).flushdb();
}

export interface Order { id: string; number: string; table: string | null; lines: any[]; }
export function newOrder(shop: Shop, table: string | null = null, qty = 2): Order {
  const id = uuid();
  const line = (i: number, quantity: number) => ({
    id: uuid(), menuItemId: shop.items[i]!.id, menuItemName: shop.items[i]!.name, quantity,
    unitPrice: shop.items[i]!.price, gstRate: 5, status: "SENT", kotId: "kot",
  });
  return { id, number: `G-${id.slice(0, 8)}`, table, lines: [line(0, qty), line(1, 1)] };
}

export function snapshot(o: Order, status: string, at: number, extra: Record<string, unknown> = {}) {
  const subtotal = o.lines.filter((l) => l.status !== "VOIDED").reduce((s, l) => s + l.quantity * l.unitPrice, 0);
  const total = subtotal * 1.05;
  return {
    orderId: o.id, orderNumber: o.number, tableId: o.table, orderMode: o.table ? "DINE_IN" : "TAKEAWAY", status, subtotal,
    discountAmount: 0, taxAmount: subtotal * 0.05, totalAmount: total, paxCount: 2, createdAt: new Date(at).toISOString(),
    snapshotAt: new Date(at).toISOString(), items: o.lines, paymentMode: status === "COMPLETED" ? "CASH" : null,
    invoice: status === "COMPLETED" ? {
      invoiceNumber: `INV-${o.number}`, subtotal, discountAmount: 0, cgstAmount: subtotal * 0.025, sgstAmount: subtotal * 0.025,
      totalQuantity: 3, totalAmount: total, paymentMode: "CASH", isPaid: true,
    } : null,
    ...extra,
  };
}

export function completed(o: Order, at: number) {
  const s = snapshot(o, "COMPLETED", at);
  return { ...s, invoiceNumber: s.invoice!.invoiceNumber, completedAt: new Date(at).toISOString() };
}

export const getOrder = async (id: string) => (await sql`select * from orders where id = ${id}`)[0];
export const getTable = async (id: string) => (await sql`select status from dining_tables where id = ${id}`)[0]!.status;
export const getStock = async (s: Shop) =>
  Number((await sql`select current_stock from outlet_stock where outlet_id = ${s.outlet} and inventory_item_id = ${s.dough}`)[0]?.current_stock ?? 0);
