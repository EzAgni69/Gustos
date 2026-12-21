/**
 * Gusto POS Desktop — the POS folder on this computer
 *
 * The installer's own files are read-only (Program Files), but the POS updates
 * itself and keeps its database next to the program. So the POS lives in a
 * writable folder with the same layout as the start-pos.bat packages:
 *
 *   server/ public/ packages/ assets/ VERSION   program, replaced by updates
 *   node_modules/                               database engine
 *   data/ .env updates/ backups/                this restaurant's own
 *
 * This module creates and refreshes that folder. No Electron in here.
 */

import fs from "node:fs";
import path from "node:path";

/** The cloud new computers connect to. GUSTO_DESKTOP_API points tests at a private one. */
export const DEFAULT_API = process.env.GUSTO_DESKTOP_API ?? "https://api-service-production-a0cd.up.railway.app";
const PROGRAM_ENTRIES = ["server", "packages", "public", "assets", "package.json"];
const DB_NAME = "local.sqlite";
const DB_SUFFIXES = ["", "-wal", "-shm"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION_RE = /^\d+\.\d+\.\d+$/;

export type Settings = Record<string, string>;

export function parseEnv(text: string): Settings {
  const out: Settings = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}

export function readSettings(root: string): Settings {
  try {
    return parseEnv(fs.readFileSync(path.join(root, ".env"), "utf8"));
  } catch {
    return {};
  }
}

export const isOutletId = (id: string | undefined): id is string => !!id && UUID_RE.test(id);

/** A POS without a branch has no menu, tables or staff: ask before starting. */
export const needsSetup = (root: string) => !isOutletId(readSettings(root).OUTLET_ID);

export function posPort(settings: Settings): number {
  const port = Number(settings.POS_LOCAL_PORT);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 8080;
}

/** Environment for the launcher: .env wins, then the packaged defaults. */
export function launcherEnv(root: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // An empty line in .env means "use the default"
  const settings = Object.fromEntries(Object.entries(readSettings(root)).filter(([, value]) => value !== ""));
  const env: NodeJS.ProcessEnv = { ...base };
  // Set on a developer's or shared computer, these would change how the POS runs
  for (const key of ["PORT", "NODE_OPTIONS", "NODE_PATH", "ELECTRON_RUN_AS_NODE"]) delete env[key];
  return {
    ...env,
    API_GATEWAY_URL: DEFAULT_API,
    CLOUD_API_URL: DEFAULT_API,
    CLOUD_SYNC_ENABLED: "true",
    ...settings,
    POS_LOCAL_PORT: String(posPort(settings)),
    POS_LOCAL_DB_PATH: path.join(root, "data", DB_NAME),
    GUSTO_POS_ROOT: root,
  };
}

function readVersion(dir: string): string | null {
  try {
    const v = fs.readFileSync(path.join(dir, "VERSION"), "utf8").trim();
    return VERSION_RE.test(v) ? v : null;
  } catch {
    return null;
  }
}

export function isNewer(a: string, b: string): boolean {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return (pa[i] ?? 0) > (pb[i] ?? 0);
  }
  return false;
}

function copyDatabase(fromFile: string, toDir: string): void {
  fs.mkdirSync(toDir, { recursive: true });
  for (const suffix of DB_SUFFIXES) {
    const to = path.join(toDir, DB_NAME + suffix);
    if (fs.existsSync(fromFile + suffix)) fs.copyFileSync(fromFile + suffix, to);
    else fs.rmSync(to, { force: true });
  }
}

/**
 * Put the installer's POS version in place when there is none, or an older one.
 * A POS that updated itself past the installer is left alone. The server must
 * not be running. Returns true when files were installed.
 */
export function installProgram(bundle: string, root: string): boolean {
  const bundled = readVersion(bundle);
  if (!bundled) throw new Error("The installation is incomplete. Please install Gusto POS again.");
  const current = readVersion(root);
  if (current && !isNewer(bundled, current)) return false;

  const db = path.join(root, "data", DB_NAME);
  if (current && fs.existsSync(db)) copyDatabase(db, path.join(root, "backups", `before-${bundled}`));

  fs.mkdirSync(root, { recursive: true });
  // VERSION goes last: if this is interrupted, the next start does it again
  fs.rmSync(path.join(root, "VERSION"), { force: true });
  for (const entry of PROGRAM_ENTRIES) {
    fs.rmSync(path.join(root, entry), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    fs.cpSync(path.join(bundle, entry), path.join(root, entry), { recursive: true });
  }
  fs.writeFileSync(path.join(root, "VERSION"), `${bundled}\n`);
  return true;
}

/** Put the database engine built for our bundled runtime in place. */
export function installNative(native: string, root: string): void {
  const wanted = fs.readFileSync(path.join(native, "BUILD"), "utf8");
  const target = path.join(root, "node_modules");
  const marker = path.join(target, ".gusto-build");
  if (fs.existsSync(marker) && fs.readFileSync(marker, "utf8") === wanted) return;
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  fs.cpSync(native, target, { recursive: true });
  fs.writeFileSync(marker, wanted);
}

/** First start at a branch: write its settings. */
export function writeNewSettings(root: string, outletId: string, posKey: string): void {
  if (!isOutletId(outletId)) throw new Error("That is not an outlet ID. Copy it from ERP → Outlets.");
  if (!/^\S+$/.test(posKey)) throw new Error("Enter the POS key from ERP → Outlets → POS key.");
  writeEnvFile(
    root,
    [
      "# Gusto POS settings for this branch. Never copy this file to another branch.",
      "POS_LOCAL_PORT=8080",
      `API_GATEWAY_URL=${DEFAULT_API}`,
      `CLOUD_API_URL=${DEFAULT_API}`,
      `OUTLET_ID=${outletId}`,
      `POS_API_KEY=${posKey}`,
      "CLOUD_SYNC_ENABLED=true",
      "# New POS versions install themselves when the POS starts. false = never update.",
      "POS_AUTO_UPDATE=true",
      "",
    ].join("\n")
  );
}

/**
 * Take over from a start-pos.bat folder: its settings and its database, with
 * all orders and bills. The old folder is only read. That POS must be closed.
 */
export function importFolder(from: string, root: string): void {
  const source = path.resolve(from);
  if (source === path.resolve(root)) throw new Error("That is this app's own folder. Choose the old POS folder.");
  let env: string;
  try {
    env = fs.readFileSync(path.join(source, ".env"), "utf8");
  } catch {
    throw new Error("That folder has no Gusto POS settings. Choose the folder that contains start-pos.bat.");
  }
  const settings = parseEnv(env);
  if (!isOutletId(settings.OUTLET_ID)) throw new Error("The settings in that folder have no outlet ID.");

  const db = path.resolve(source, settings.POS_LOCAL_DB_PATH || `./data/${DB_NAME}`);
  if (!fs.existsSync(db)) throw new Error(`The POS database was not found at ${db}. Nothing was moved.`);
  // Never write over a database this app already has
  if (fs.existsSync(path.join(root, "data", DB_NAME))) {
    copyDatabase(path.join(root, "data", DB_NAME), path.join(root, "backups", `before-import-${Date.now()}`));
  }
  copyDatabase(db, path.join(root, "data"));
  // Settings last: they mark the setup as done
  writeEnvFile(root, env);
}

function writeEnvFile(root: string, text: string): void {
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, ".env");
  fs.writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}
