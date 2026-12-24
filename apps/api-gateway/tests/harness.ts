/**
 * Runs the REAL gateway as a child process against a throwaway Postgres + Redis
 * and talks to it over HTTP, the way the ERP website and the tills do.
 * Needs ERP_TEST_DATABASE_URL and ERP_TEST_REDIS_URL — see README.md in this folder.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

// Test files run side by side, each on its own copy of the database and its own Redis number
const lane = Number(process.env.VITEST_POOL_ID ?? 1);
export const DB_URL = process.env.ERP_TEST_DATABASE_URL ? `${process.env.ERP_TEST_DATABASE_URL}_${lane}` : "";
export const REDIS_URL = process.env.ERP_TEST_REDIS_URL ? `${process.env.ERP_TEST_REDIS_URL}/${lane}` : "";
export const enabled = Boolean(DB_URL && REDIS_URL);

// These tests write and delete freely: never let them near a real database
for (const url of enabled ? [DB_URL, REDIS_URL] : []) {
  if (!["127.0.0.1", "localhost"].includes(new URL(url).hostname)) throw new Error("ERP tests only run against localhost");
}
if (enabled && !new URL(DB_URL).pathname.includes("erptest")) throw new Error('Test database name must contain "erptest"');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const JWT_SECRET = "erp-test-secret-".repeat(4);
export const POS_KEY = "erp-test-shared-pos-key";
export const uuid = randomUUID;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const sql = enabled ? postgres(DB_URL, { max: 4, onnotice: () => {} }) : (undefined as never);

export interface Gateway { base: string; proc: ChildProcess; output: () => string; stop: (signal?: NodeJS.Signals) => Promise<number | null>; }

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as net.AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

export async function startGateway(env: Record<string, string> = {}): Promise<Gateway> {
  const port = await freePort();
  let out = "";
  const proc = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: root,
    env: {
      ...process.env, PORT: String(port), DATABASE_URL: DB_URL, REDIS_URL, JWT_SECRET, POS_API_KEY: POS_KEY, POS_OUTLET_API_KEYS: "",
      LOG_LEVEL: "error", SENTRY_DSN: "", NODE_ENV: "test", DISABLE_REGISTRATION: "", CORS_ORIGIN: "", ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const s of [proc.stdout!, proc.stderr!]) s.on("data", (d: Buffer) => { out = (out + d).slice(-400_000); });
  const base = `http://127.0.0.1:${port}`;
  const end = Date.now() + 30_000;
  while (!(await fetch(`${base}/api/v1/auth/me`).then(() => true, () => false))) {
    if (proc.exitCode !== null || Date.now() > end) throw new Error(`Gateway did not start\n${out.slice(-3000)}`);
    await sleep(100);
  }
  return {
    base, proc, output: () => out,
    async stop(signal = "SIGTERM") {
      if (proc.exitCode !== null || proc.signalCode !== null) return proc.exitCode;
      const exited = new Promise<number | null>((r) => proc.once("exit", (code) => r(code)));
      proc.kill(signal);
      return exited;
    },
  };
}

export interface Person { id: string; org: string; role: string; outlet: string | null; token: string; }

export function tokenFor(id: string, org: string, role: string): string {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = `${part({ alg: "HS256", typ: "JWT" })}.${part({ id, organizationId: org, role, iat: now, exp: now + 86_400 })}`;
  return `${head}.${createHmac("sha256", JWT_SECRET).update(head).digest("base64url")}`;
}

export interface Answer { status: number; text: string; body: any; data: any; ms: number; headers: Headers; }

export async function call(gw: Gateway, who: Person | null, method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const started = performance.now();
  const raw = typeof body === "string";
  const res = await fetch(gw.base + (url.startsWith("/api") || url === "/health" ? url : `/api/v1${url}`), {
    method,
    headers: {
      ...(who ? { authorization: `Bearer ${who.token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : raw ? (body as string) : JSON.stringify(body),
    signal: AbortSignal.timeout(45_000),
  });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { /* CSV, PDF, XML */ }
  return { status: res.status, text, body: parsed, data: parsed?.data, ms: performance.now() - started, headers: res.headers };
}

/** Insert a row given in camelCase or snake_case; returns its id. */
export async function put(table: string, row: Record<string, unknown>): Promise<string> {
  const values: Record<string, unknown> = { id: uuid() };
  for (const [k, v] of Object.entries(row)) values[k.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase())] = v;
  await sql`insert into ${sql(table)} ${sql(values as any)}`;
  return values.id as string;
}

export async function person(org: string, role: string, outlet: string | null, name = role): Promise<Person> {
  const id = await put("users", {
    organizationId: org, outletId: outlet, name, role, email: `${uuid()}@example.test`, phone: "9800000000",
    passwordHash: "LEAKED-HASH", pin: "7391",
  });
  return { id, org, role, outlet, token: tokenFor(id, org, role) };
}

/** Fingerprint of every table: any change anywhere in the database changes it. */
export async function fingerprint(): Promise<Record<string, string>> {
  const tables = await sql`select table_name as t from information_schema.tables where table_schema = 'public' order by 1`;
  const out: Record<string, string> = {};
  for (const { t } of tables) {
    out[t] = (await sql`select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as h from ${sql(t)} x`)[0]!.h;
  }
  return out;
}
