/**
 * Runs the real POS server as its own process, on a throwaway database, the
 * way a restaurant runs it. Nothing here reads or writes real data: every
 * address, key and file is replaced, including those in the repo's .env.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const OUTLET = "11111111-1111-4111-8111-111111111111";
export const ORG = "22222222-2222-4222-8222-222222222222";
export const uuid = randomUUID;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until<T>(check: () => T | Promise<T>, ms = 15_000, what = "condition"): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(40);
  }
}

export async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

// ─── The shop ───

export const ITEMS = [
  { id: uuid(), name: "Margherita", price: 200, gst: "5", cat: 0 },
  { id: uuid(), name: "Farmhouse", price: 349.5, gst: "5", cat: 0 },
  { id: uuid(), name: "Cola", price: 60, gst: "18", cat: 1 },
  { id: uuid(), name: "Garlic Bread", price: 129.99, gst: "12", cat: 1 },
];
const CATS = [
  { id: uuid(), name: "Pizzas" },
  { id: uuid(), name: "Sides" },
];
export const TABLES = Array.from({ length: 30 }, (_, i) => ({ id: uuid(), name: `T${i + 1}` }));
export const STAFF = {
  owner: { id: uuid(), name: "Owner", role: "OWNER", pin: "9001" },
  manager: { id: uuid(), name: "Manager", role: "MANAGER", pin: "9002" },
  cashier: { id: uuid(), name: "Cashier", role: "CASHIER", pin: "9003" },
  waiter: { id: uuid(), name: "Waiter", role: "WAITER", pin: "9004" },
  kitchen: { id: uuid(), name: "Cook", role: "KITCHEN", pin: "9005" },
} as const;
export type Role = keyof typeof STAFF;

export function line(i = 0, quantity = 1, extra: Record<string, unknown> = {}) {
  const item = ITEMS[i]!;
  return { menuItemId: item.id, menuItemName: item.name, quantity, unitPrice: item.price, gstRate: item.gst, ...extra };
}

/** What the cloud sends the till when it asks for menu, tables and staff. */
export function cloudData() {
  const at = new Date().toISOString();
  return {
    menuCategories: CATS.map((c, i) => ({ ...c, outletId: OUTLET, sortOrder: i, isActive: true })),
    menuItems: ITEMS.map((m, i) => ({
      id: m.id, categoryId: CATS[m.cat]!.id, outletId: OUTLET, name: m.name, description: null, variants: null,
      price: m.price, gstRate: m.gst, isVeg: true, isAvailable: true, sortOrder: i, createdAt: at, updatedAt: at,
    })) as Record<string, unknown>[],
    addOnGroups: [] as unknown[],
    diningTables: TABLES.map((t, i) => ({ ...t, outletId: OUTLET, capacity: 4, status: "AVAILABLE", section: null, sortOrder: i })) as Record<string, unknown>[],
    users: Object.values(STAFF).map((u) => ({ ...u, isActive: true })) as Record<string, unknown>[],
    outletConfig: { outletId: OUTLET, outletName: "Test Shop", address: "1 Test Road", phone: null, gstNumber: null, billPrefix: "TST", requireDeletionApproval: false } as Record<string, unknown>,
    lastSyncTimestamp: at,
  };
}

// ─── A pretend cloud ───

export interface PushedEvent { id: string; eventType: string; payload: any }
export interface FakeCloud {
  url: string;
  data: ReturnType<typeof cloudData>;
  received: PushedEvent[];
  attempts: number;
  /** Decide the answer to an upload; default accepts everything. */
  onPush: (event: PushedEvent) => number;
  pullStatus: number;
  commands: unknown[];
  acks: any[];
  close(): Promise<void>;
}

export async function fakeCloud(port?: number): Promise<FakeCloud> {
  const cloud = { data: cloudData(), received: [], attempts: 0, onPush: () => 200, pullStatus: 200, commands: [], acks: [] } as unknown as FakeCloud;
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const answer = (status: number, data: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ success: status < 400, data }));
      };
      const url = req.url ?? "";
      if (url.startsWith("/api/v1/sync/pull")) return answer(cloud.pullStatus, { ...cloud.data, lastSyncTimestamp: new Date().toISOString() });
      if (url.startsWith("/api/v1/sync/push")) {
        const event = JSON.parse(body).events[0] as PushedEvent;
        cloud.attempts++;
        const status = cloud.onPush(event);
        if (status < 300) cloud.received.push(event);
        return answer(status, {});
      }
      if (url.startsWith("/api/v1/sync/commands/ack")) {
        cloud.acks.push(...JSON.parse(body).results);
        cloud.commands = [];
        return answer(200, {});
      }
      if (url.startsWith("/api/v1/sync/commands")) return answer(200, cloud.commands);
      if (url.startsWith("/api/v1/sync/heartbeat")) return answer(200, {});
      answer(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(port ?? 0, "127.0.0.1", r));
  cloud.url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  cloud.close = () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); });
  return cloud;
}

/** A thermal printer: like the real ones it talks to one till connection at a time. */
export async function fakePrinter(port?: number) {
  const printed: string[] = [];
  let busy = false;
  let refused = 0;
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    if (busy) { refused++; socket.resetAndDestroy(); return; }
    busy = true;
    let text = "";
    socket.on("data", (d) => (text += d.toString("latin1")));
    socket.on("close", () => { busy = false; if (text) printed.push(text); });
    socket.on("end", () => setTimeout(() => socket.end(), 30)); // paper takes a moment
  });
  server.on("connection", () => {});
  await new Promise<void>((r) => server.listen({ port: port ?? 0, host: "127.0.0.1", allowHalfOpen: true } as net.ListenOptions, r));
  return {
    port: (server.address() as net.AddressInfo).port,
    printed,
    get refused() { return refused; },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

// ─── The POS ───

export interface Reply { status: number; body: any; ms: number }

export class Pos {
  proc: ChildProcess | null = null;
  output = "";
  exitCode: number | null = null;
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), "gusto-pos-test-"));
  readonly file = path.join(this.dir, "local.sqlite");
  port = 0;
  private tokens = new Map<Role, string>();

  constructor(private env: Record<string, string> = {}) {}

  get url() { return `http://127.0.0.1:${this.port}`; }

  async start(options: { seed?: boolean; env?: Record<string, string>; expectExit?: boolean } = {}): Promise<this> {
    this.port ||= await freePort();
    this.exitCode = null;
    Object.assign(this.env, options.env);
    const blank = Object.fromEntries(
      ["KITCHEN_PRINTER", "POS_BILL_PRINTER", "CAPTAIN_BILL_PRINTER", "BILL_PRINTER"].flatMap((p) =>
        ["MODE", "HOST", "PORT", "QUEUE", "DEVICE"].map((k) => [`${p}_${k}`, ""])
      )
    );
    this.proc = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: APP,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, TZ: process.env.TZ ?? "Asia/Kolkata",
        ...blank,
        NODE_ENV: "test", PORT: String(this.port), POS_LOCAL_PORT: String(this.port), POS_LOCAL_DB_PATH: this.file,
        // An address nothing listens on, unless the test provides a cloud
        API_GATEWAY_URL: "http://127.0.0.1:9", CLOUD_API_URL: "http://127.0.0.1:9", CLOUD_SYNC_ENABLED: "false",
        OUTLET_ID: OUTLET, ORGANIZATION_ID: ORG, POS_API_KEY: "test-key", POS_SESSION_SECRET: "test-secret",
        DATABASE_URL: "", REDIS_URL: "", SENTRY_DSN: "", AUTO_KOT_ONLINE_ORDERS: "false", KOT_AUTO_PRINT: "",
        POS_ALLOW_LEGACY_AUTH: "", GUSTO_POS_LAUNCHER: "", GUSTO_POS_ROOT: "",
        ...this.env,
      } as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const proc = this.proc;
    const collect = (d: Buffer) => { this.output = (this.output + d.toString()).slice(-400_000); };
    proc.stdout!.on("data", collect);
    proc.stderr!.on("data", collect);
    proc.on("exit", (code) => { if (this.proc === proc) { this.exitCode = code ?? -1; this.proc = null; } });
    await until(async () => {
      if (this.exitCode !== null) {
        if (options.expectExit) return true;
        throw new Error(`POS stopped while starting (${this.exitCode}):\n${this.output.slice(-3000)}`);
      }
      return fetch(`${this.url}/health`).then((r) => r.ok, () => false);
    }, 40_000, "the POS to start");
    if (options.seed !== false) this.seed();
    return this;
  }

  /** Put menu, tables and staff in, as a first download from the cloud would. */
  seed(): void {
    const d = cloudData();
    this.write((db) => {
      const put = (table: string, row: Record<string, unknown>) => {
        const keys = Object.keys(row);
        db.prepare(`INSERT OR IGNORE INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`)
          .run(...keys.map((k) => (typeof row[k] === "boolean" ? Number(row[k]) : row[k])));
      };
      db.transaction(() => {
        for (const c of d.menuCategories) put("menu_categories", { id: c.id, outlet_id: OUTLET, name: c.name, sort_order: c.sortOrder, is_active: 1 });
        for (const m of d.menuItems as any[]) put("menu_items", { id: m.id, category_id: m.categoryId, outlet_id: OUTLET, name: m.name, price: m.price, gst_rate: m.gstRate, is_veg: 1, is_available: 1, sort_order: m.sortOrder, created_at: m.createdAt, updated_at: m.updatedAt });
        for (const t of d.diningTables as any[]) put("dining_tables", { id: t.id, outlet_id: OUTLET, name: t.name, capacity: 4, status: "AVAILABLE", sort_order: t.sortOrder });
        for (const u of d.users as any[]) put("local_users", { id: u.id, name: u.name, pin: u.pin, role: u.role, is_active: 1 });
        put("outlet_config", { id: "cfg", outlet_id: OUTLET, outlet_name: "Test Shop", address: "1 Test Road", bill_prefix: "TST", updated_at: new Date().toISOString() });
      })();
    });
  }

  async request(method: string, route: string, body?: unknown, as: Role | null = "manager", raw?: string): Promise<Reply> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (as) headers.authorization = `Bearer ${await this.token(as)}`;
    const t = performance.now();
    const r = await fetch(`${this.url}/api${route}`, {
      method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), signal: AbortSignal.timeout(30_000),
    });
    const text = await r.text();
    let parsed: any = text;
    try { parsed = JSON.parse(text); } catch { /* keep text */ }
    return { status: r.status, body: parsed, ms: performance.now() - t };
  }

  /** A call that must work. Returns its data. */
  async ok(method: string, route: string, body?: unknown, as: Role = "manager"): Promise<any> {
    const r = await this.request(method, route, body, as);
    if (r.status >= 300) throw new Error(`${method} ${route} answered ${r.status}: ${JSON.stringify(r.body).slice(0, 300)}`);
    return r.body.data;
  }

  async token(role: Role): Promise<string> {
    const have = this.tokens.get(role);
    if (have) return have;
    const r = await fetch(`${this.url}/api/auth/pin-login`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pin: STAFF[role].pin, userId: STAFF[role].id }),
    });
    const body = (await r.json()) as any;
    if (!r.ok) throw new Error(`login as ${role}: ${JSON.stringify(body)}`);
    this.tokens.set(role, body.token);
    return body.token;
  }

  /** Seat a table, order, and (unless told not to) send it to the kitchen. */
  async order(options: { table?: string; items?: unknown[]; fire?: boolean; as?: Role } = {}): Promise<any> {
    const as = options.as ?? "manager";
    const o = await this.ok("POST", "/orders", options.table ? { orderMode: "DINE_IN", tableId: options.table, paxCount: 2 } : { orderMode: "TAKEAWAY" }, as);
    await this.ok("POST", `/orders/${o.id}/items`, { items: options.items ?? [line()] }, as);
    if (options.fire !== false) await this.ok("POST", `/orders/${o.id}/kot`, {}, as);
    return this.ok("GET", `/orders/${o.id}`, undefined, as);
  }

  read<T = any>(sql: string, ...params: unknown[]): T[] {
    const db = new Database(this.file, { readonly: true });
    try { return db.prepare(sql).all(...params) as T[]; } finally { db.close(); }
  }

  write<T>(fn: (db: Database.Database) => T): T {
    const db = new Database(this.file);
    db.pragma("busy_timeout = 10000");
    try { return fn(db); } finally { db.close(); }
  }

  /** The plug is pulled: no chance to tidy up. */
  async kill(): Promise<void> {
    const p = this.proc;
    if (!p) return;
    const gone = new Promise((r) => p.once("exit", r));
    p.kill("SIGKILL");
    await gone;
  }

  async stop(): Promise<void> {
    const p = this.proc;
    if (!p) return;
    const gone = new Promise((r) => p.once("exit", r));
    p.kill("SIGTERM");
    await gone;
  }

  async dispose(): Promise<void> {
    await this.kill();
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}
