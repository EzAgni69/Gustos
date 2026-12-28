/**
 * Gusto POS — Launcher (the desktop app, start-pos.bat and start-pos.sh run this)
 *
 *   1. Asks the cloud which POS version this branch should run and, if it is
 *      newer, downloads it (checked against its SHA-256) and installs it —
 *      only here, before the POS starts, so no order is ever interrupted.
 *   2. Starts the POS server and keeps it running (restarts it if it crashes).
 *   3. Checks for updates every 30 minutes while the POS runs and downloads
 *      them in the background; they are installed at the next start, or when
 *      a manager taps "Install now" in the POS (the server exits with code 75).
 *   4. If a new version fails to start, puts the previous version back and
 *      never tries that version again on this POS.
 *
 * Restaurant data (data/, .env) is never touched. Set POS_AUTO_UPDATE=false in
 * .env to turn updates off for a branch.
 */

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  clearStaged,
  findStaged,
  installStaged,
  isVersion,
  readState,
  readVersion,
  rollback,
  sha256File,
  stageArchive,
  stagedDir,
  updatesDir,
  writeJsonAtomic,
  writeState,
  type LauncherState,
} from "./update-core.js";

/** Exit code the POS server uses to ask for a staged update to be installed now. */
export const INSTALL_UPDATE_EXIT_CODE = 75;
const START_GRACE_MS = 90_000;
const MAX_DOWNLOAD_BYTES = 300 * 1024 * 1024;

// server/dist/launcher.mjs → install folder
const ROOT = process.env.GUSTO_POS_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// ─── Settings (.env, without overriding what the start script set) ───
function loadEnvFile(file: string): void {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith("#")) continue;
    const value = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
    if (process.env[m[1]!] === undefined) process.env[m[1]!] = value;
  }
}
loadEnvFile(path.join(ROOT, ".env"));

const API = (process.env.API_GATEWAY_URL ?? "").replace(/\/+$/, "");
const OUTLET_ID = process.env.OUTLET_ID ?? "";
const POS_API_KEY = process.env.POS_API_KEY ?? "";
const PORT = Number(process.env.POS_LOCAL_PORT ?? process.env.PORT ?? 8080);
const AUTO_UPDATE = process.env.POS_AUTO_UPDATE !== "false";
const CHECK_EVERY_MS = Number(process.env.POS_UPDATE_CHECK_MS) || 30 * 60_000;

// ─── Logging ───
fs.mkdirSync(updatesDir(ROOT), { recursive: true });
const LOG_FILE = path.join(updatesDir(ROOT), "launcher.log");
function log(message: string): void {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.log(`[Updater] ${message}`);
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 1_000_000) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    fs.appendFileSync(LOG_FILE, line + "\n");
  } catch {
    // logging must never stop the POS
  }
}

// ─── Status for the POS screen (read by GET /api/system/version) ───
interface Status {
  current: string | null;
  staged: string | null;
  lastCheck: string | null;
  message: string;
  notes?: string;
  /** The last check could not be completed */
  failed?: boolean;
}
const status: Status = { current: readVersion(ROOT), staged: findStaged(ROOT), lastCheck: null, message: "" };
function saveStatus(patch: Partial<Status>): void {
  Object.assign(status, patch);
  try {
    writeJsonAtomic(path.join(updatesDir(ROOT), "status.json"), status);
  } catch {
    // not critical
  }
}

// ─── Check + download ───
interface UpdateAnswer {
  install: boolean;
  reason: string;
  release: { version: string; url: string; sha256: string; size: number; notes: string } | null;
}

let running: Promise<string | null> | null = null;

/** One check at a time: whoever asks during one gets its result. */
function checkAndStage(state: LauncherState): Promise<string | null> {
  running ??= runCheck(state).finally(() => { running = null; });
  return running;
}

/** Ask the cloud, and download + stage the version it names. Returns the staged version. */
async function runCheck(state: LauncherState): Promise<string | null> {
  if (!API || !OUTLET_ID) {
    saveStatus({ message: "Updates need API_GATEWAY_URL and OUTLET_ID in .env", failed: true });
    return null;
  }
  try {
    const current = readVersion(ROOT);
    const url = `${API}/api/v1/pos/update?outletId=${encodeURIComponent(OUTLET_ID)}&current=${current ?? ""}`;
    const res = await fetch(url, {
      headers: { "X-POS-API-Key": POS_API_KEY, "X-Outlet-Id": OUTLET_ID },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`update check answered ${res.status}`);
    const answer = ((await res.json()) as { data: UpdateAnswer }).data;
    saveStatus({ lastCheck: new Date().toISOString(), failed: false });

    const release = answer.release;
    if (!answer.install || !release || !isVersion(release.version)) {
      saveStatus({ message: answer.reason });
      return null;
    }
    if (state.badVersions.includes(release.version)) {
      saveStatus({ message: `Version ${release.version} failed to start on this POS earlier and is skipped` });
      return null;
    }
    if (findStaged(ROOT) === release.version) return release.version;

    log(`Downloading version ${release.version} (current ${current ?? "unknown"})...`);
    const archive = path.join(updatesDir(ROOT), "download", `gusto-pos-update-${release.version}.tar.gz`);
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    const dl = await fetch(release.url, { signal: AbortSignal.timeout(10 * 60_000) });
    if (!dl.ok || !dl.body) throw new Error(`download answered ${dl.status}`);
    const declared = Number(dl.headers.get("content-length") ?? 0);
    if (declared > MAX_DOWNLOAD_BYTES) throw new Error("update is unexpectedly large");
    await pipeline(Readable.fromWeb(dl.body as never), fs.createWriteStream(archive));

    const hash = await sha256File(archive);
    if (hash !== release.sha256.toLowerCase()) {
      fs.rmSync(archive, { force: true });
      throw new Error(`downloaded file does not match its checksum (got ${hash.slice(0, 12)}…)`);
    }
    stageArchive(ROOT, archive, release.version);
    fs.rmSync(archive, { force: true });
    clearStaged(ROOT, release.version);
    log(`Version ${release.version} downloaded and ready to install`);
    saveStatus({ staged: release.version, message: `Version ${release.version} is ready to install`, notes: release.notes });
    return release.version;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`Update check failed: ${msg}`);
    saveStatus({ message: `Could not check for updates: ${msg}`, failed: true });
    return findStaged(ROOT);
  }
}

/** Install the staged version, if there is one newer than what is installed. */
function installIfStaged(state: LauncherState): void {
  const staged = findStaged(ROOT);
  const current = readVersion(ROOT);
  if (!staged || staged === current || state.badVersions.includes(staged)) return;
  try {
    log(`Installing version ${staged} (replacing ${current ?? "unknown"})...`);
    const { from } = installStaged(ROOT, staged);
    state.pending = { version: staged, from, installedAt: new Date().toISOString() };
    writeState(ROOT, state);
    log(`Version ${staged} installed`);
    saveStatus({ current: staged, staged: null, message: `Updated to ${staged}` });
  } catch (err) {
    log(`Installing ${staged} failed, keeping ${current}: ${err instanceof Error ? err.message : err}`);
    fs.rmSync(stagedDir(ROOT, staged), { recursive: true, force: true });
    state.badVersions.push(staged);
    writeState(ROOT, state);
    saveStatus({ staged: null, message: `Version ${staged} could not be installed` });
  }
}

// ─── Running the POS server ───
let child: ChildProcess | null = null;
let stopping = false;
let recentCrashes: number[] = [];

function probeHealth(): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port: PORT, path: "/health", timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

function startServer(state: LauncherState): void {
  const version = readVersion(ROOT);
  const startedAt = Date.now();
  let servedOnce = false;

  child = spawn(process.execPath, [path.join(ROOT, "server", "dist", "index.js")], {
    cwd: ROOT,
    // The extra channel carries "shutdown": Windows has no signals, so kill()
    // there would end the server without closing the database
    stdio: ["inherit", "inherit", "inherit", "ipc"],
    windowsHide: true,
    env: { ...process.env, GUSTO_POS_ROOT: ROOT, GUSTO_POS_VERSION: version ?? "", GUSTO_POS_LAUNCHER: "1" },
  });
  log(`POS ${version ?? ""} started (pid ${child.pid})`);

  // "Check for updates" on the POS screen; works with automatic updates off too
  const server = child;
  server.on("message", (message) => {
    if (message !== "check-update") return;
    const reply = (text: string) => { if (server.connected) server.send(text, () => undefined); };
    reply("update-check-started");
    void checkAndStage(state).finally(() => reply("update-check-done"));
  });

  // Watch the first minutes: a freshly installed version must come up
  const probe = setInterval(async () => {
    if (await probeHealth()) servedOnce = true;
    if (Date.now() - startedAt > START_GRACE_MS) {
      clearInterval(probe);
      if (state.pending && servedOnce) {
        log(`Version ${state.pending.version} is running well`);
        state.pending = undefined;
        writeState(ROOT, state);
      }
    }
  }, 3000);

  child.on("exit", (code, signal) => {
    clearInterval(probe);
    child = null;
    if (stopping) process.exit(0);

    if (code === INSTALL_UPDATE_EXIT_CODE) {
      log("Install requested from the POS");
      installIfStaged(state);
      startServer(state);
      return;
    }
    if (code === 0 && !signal) {
      log("POS stopped");
      process.exit(0);
    }

    const uptime = Date.now() - startedAt;
    if (state.pending && uptime < START_GRACE_MS) {
      const bad = state.pending.version;
      log(`Version ${bad} stopped after ${Math.round(uptime / 1000)}s (code ${code ?? signal}). Going back to ${state.pending.from ?? "the previous version"}.`);
      try {
        // If it never served, no orders were taken on it: restore the database too
        rollback(ROOT, { restoreData: !servedOnce });
        state.badVersions.push(bad);
        state.pending = undefined;
        writeState(ROOT, state);
        saveStatus({ current: readVersion(ROOT), message: `Version ${bad} did not start; went back to ${readVersion(ROOT)}` });
      } catch (err) {
        log(`Rollback failed: ${err instanceof Error ? err.message : err}`);
      }
      startServer(state);
      return;
    }

    // Ordinary crash: restart, slowing down if it keeps happening
    const now = Date.now();
    recentCrashes = recentCrashes.filter((t) => now - t < 5 * 60_000);
    recentCrashes.push(now);
    const delay = recentCrashes.length > 5 ? 30_000 : 3_000;
    log(`POS stopped unexpectedly (code ${code ?? signal}); restarting in ${delay / 1000}s`);
    setTimeout(() => startServer(state), delay);
  });
}

function stop(): void {
  if (stopping) return;
  stopping = true;
  if (!child) process.exit(0);
  if (process.platform === "win32" && child.connected) child.send("shutdown", () => undefined);
  else child.kill("SIGINT");
  // Never leave a server behind holding the port
  setTimeout(() => {
    child?.kill("SIGKILL");
    process.exit(0);
  }, 10_000).unref();
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
// Started by the desktop app: stop when it asks, or when it is gone
if (process.send) {
  process.on("message", (message) => {
    if (message === "shutdown") stop();
  });
  process.on("disconnect", stop);
}

// ─── Main ───
async function main(): Promise<void> {
  const state = readState(ROOT);
  saveStatus({ current: readVersion(ROOT), staged: findStaged(ROOT) });

  if (AUTO_UPDATE) {
    // Opening time: get anything new before the POS starts (bounded so a slow
    // connection never keeps the restaurant waiting)
    await Promise.race([checkAndStage(state), new Promise((r) => setTimeout(r, 60_000))]);
    if (stopping) return;
    installIfStaged(state);
  } else {
    log("Automatic updates are off (POS_AUTO_UPDATE=false)");
  }

  startServer(state);

  if (AUTO_UPDATE) {
    setInterval(() => {
      void checkAndStage(state);
    }, CHECK_EVERY_MS).unref();
  }
}

void main();
