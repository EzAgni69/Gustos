/**
 * Demo POS for App Store / Google Play reviewers.
 *
 * Runs the real, built POS server on a throwaway database with invented data.
 * It never talks to the cloud ERP, a printer or another POS: every such setting
 * is switched off here, whatever .env files or the host say.
 * The data is wiped and seeded again at start and every day at 10:00 UTC
 * (night in the US, where most reviews happen).
 *
 *   pnpm --filter "@gusto/pos-local-server..." build
 *   PORT=8090 node apps/pos-local-server/demo/start-demo.mjs
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEMO_USER, OUTLET_ID, ORGANIZATION_ID, seedDatabase, seedOrders } from "./demo-data.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.resolve(here, "../dist/index.js");
const PORT = process.env.PORT || "8080";
const PIN = process.env.DEMO_PIN || "1234";
const RESET_HOUR_UTC = 10;
// Its own folder: also the working directory, so no .env is picked up from there
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a9-demo-pos-"));
const dbPath = path.join(dir, "demo.sqlite");

// Only what the server needs is passed on. Values set here (also empty ones)
// win over .env files, because dotenv never overrides an existing variable.
const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  NODE_ENV: "production",
  PORT,
  POS_LOCAL_PORT: PORT,
  POS_LOCAL_DB_PATH: dbPath,
  OUTLET_ID,
  ORGANIZATION_ID,
  CLOUD_SYNC_ENABLED: "false",
  API_GATEWAY_URL: "",
  CLOUD_API_URL: "",
  POS_API_KEY: "",
  POS_AUTO_UPDATE: "false",
  POS_ALLOW_LEGACY_AUTH: "false",
  GUSTO_POS_ROOT: dir,
  GUSTO_POS_LAUNCHER: "0",
  GUSTO_POS_VERSION: "demo",
  AUTO_KOT_ONLINE_ORDERS: "false",
  KOT_AUTO_PRINT: "false",
  // Kept over the daily reset, so a reviewer stays signed in
  POS_SESSION_SECRET: randomBytes(32).toString("hex"),
};
for (const who of ["BILL_PRINTER", "POS_BILL_PRINTER", "CAPTAIN_BILL_PRINTER", "KITCHEN_PRINTER"]) {
  for (const key of ["HOST", "QUEUE", "DEVICE"]) env[`${who}_${key}`] = "";
  env[`${who}_MODE`] = "preview";
}

let child = null;
let resetting = false;
let stopping = false;

function stopServer() {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.once("exit", resolve);
    child.kill("SIGTERM");
  });
}

async function startFresh() {
  resetting = true;
  await stopServer();
  if (stopping) return;
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });

  child = spawn(process.execPath, [server], { cwd: dir, env, stdio: "inherit" });
  child.on("exit", (code) => {
    // A crash ends the demo too, so that the host restarts it with fresh data
    if (!resetting && !stopping) process.exit(code || 1);
  });

  const base = `http://127.0.0.1:${PORT}`;
  for (let i = 0; ; i++) {
    if (child.exitCode !== null) throw new Error("The POS server stopped while starting");
    const ok = await fetch(`${base}/health`).then((r) => r.ok, () => false);
    if (ok) break;
    if (i > 120) throw new Error("The POS server did not start");
    await new Promise((r) => setTimeout(r, 250));
  }
  seedDatabase(dbPath, PIN);
  await seedOrders(base, PIN);
  resetting = false;
  console.log(`[Demo] Ready. Sign in as "${DEMO_USER.name}".`);
  scheduleReset();
}

function scheduleReset() {
  const next = new Date();
  next.setUTCHours(RESET_HOUR_UTC, 0, 0, 0);
  if (next <= new Date()) next.setUTCDate(next.getUTCDate() + 1);
  setTimeout(() => startFresh().catch(fail), next - Date.now());
}

async function fail(err) {
  console.error("[Demo]", err);
  stopping = true;
  await stopServer();
  process.exit(1);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    await stopServer();
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  });
}

startFresh().catch(fail);
