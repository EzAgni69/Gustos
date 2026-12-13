/**
 * Gusto POS — Update installation core (used by the launcher)
 *
 * A POS install folder holds two kinds of things:
 *   program files  — replaced by every update (PROGRAM_ENTRIES)
 *   restaurant data — never touched: data/ (SQLite), .env (branch id + POS key),
 *                     node_modules/better-sqlite3 (native engine), updates/
 *
 * An update is a .tar.gz of program files only. It is downloaded and checked
 * against its SHA-256, unpacked into updates/staged/<version>, and installed
 * while the POS server is stopped: the current program files move to
 * updates/previous (with a copy of the database), the staged ones move in.
 * If the new version fails to start, `rollback` puts the previous one back.
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createHash } from "node:crypto";

/** Everything an update replaces, relative to the install folder. */
export const PROGRAM_ENTRIES = [
  "server",
  "packages",
  "public",
  "assets",
  "package.json",
  "VERSION",
] as const;

const DB_FILES = ["local.sqlite", "local.sqlite-wal", "local.sqlite-shm"];
const VERSION_RE = /^\d+\.\d+\.\d+$/;

export interface LauncherState {
  /** Versions that failed to start here; never installed again */
  badVersions: string[];
  /** Set while a just-installed version has not yet proved it starts */
  pending?: { version: string; from: string | null; installedAt: string };
}

export const updatesDir = (root: string) => path.join(root, "updates");
export const stagedDir = (root: string, version: string) => path.join(updatesDir(root), "staged", version);
const previousDir = (root: string) => path.join(updatesDir(root), "previous");

export function isVersion(v: unknown): v is string {
  return typeof v === "string" && VERSION_RE.test(v);
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export function readVersion(dir: string): string | null {
  try {
    const v = fs.readFileSync(path.join(dir, "VERSION"), "utf8").trim();
    return isVersion(v) ? v : null;
  } catch {
    return null;
  }
}

// ─── State ───

export function readState(root: string): LauncherState {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(updatesDir(root), "state.json"), "utf8"));
    return { badVersions: Array.isArray(raw.badVersions) ? raw.badVersions.filter(isVersion) : [], pending: raw.pending ?? undefined };
  } catch {
    return { badVersions: [] };
  }
}

export function writeState(root: string, state: LauncherState): void {
  fs.mkdirSync(updatesDir(root), { recursive: true });
  writeJsonAtomic(path.join(updatesDir(root), "state.json"), state);
}

export function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

// ─── Files ───

export async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Sleep without timers keeping the event loop busy (used between rename retries). */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Move a file or folder. Windows briefly locks files (antivirus, indexer), so
 * renames are retried; across drives a copy + delete is used instead.
 */
export function movePath(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EXDEV") {
        fs.cpSync(from, to, { recursive: true });
        fs.rmSync(from, { recursive: true, force: true });
        return;
      }
      if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 10) {
        pause(300);
        continue;
      }
      throw err;
    }
  }
}

/**
 * Unpack a .tar.gz (ustar) into `dest`. Only plain files and folders are
 * accepted; links, absolute paths and ".." are refused so an archive can
 * never write outside the folder.
 */
export function extractTarGz(archive: string, dest: string): void {
  const data = zlib.gunzipSync(fs.readFileSync(archive));
  const destRoot = path.resolve(dest);
  fs.mkdirSync(destRoot, { recursive: true });

  const str = (buf: Buffer) => {
    const end = buf.indexOf(0);
    return buf.subarray(0, end === -1 ? buf.length : end).toString("utf8");
  };

  let offset = 0;
  let longName: string | null = null;
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break; // end of archive

    const name = str(header.subarray(0, 100));
    const size = parseInt(str(header.subarray(124, 136)).trim() || "0", 8);
    const type = String.fromCharCode(header[156] || 48); // "\0" means a file
    const prefix = header.subarray(257, 263).toString("latin1").startsWith("ustar") ? str(header.subarray(345, 500)) : "";
    const body = data.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;

    if (type === "L") {
      // GNU long name for the next entry
      longName = str(body);
      continue;
    }
    if (type === "x" || type === "g") continue; // pax metadata

    let rel = longName ?? (prefix ? `${prefix}/${name}` : name);
    longName = null;
    rel = rel.replace(/^\.\//, "");
    if (!rel || rel === ".") continue;

    const target = path.resolve(destRoot, rel);
    if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..") || !target.startsWith(destRoot + path.sep)) {
      throw new Error(`Unsafe path in update archive: ${rel}`);
    }

    if (type === "5") {
      fs.mkdirSync(target, { recursive: true });
    } else if (type === "0" || type === "7") {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body);
    } else {
      throw new Error(`Unsupported entry type "${type}" in update archive: ${rel}`);
    }
  }
}

/** True when `dir` looks like a complete program folder for `version`. */
export function isCompleteProgram(dir: string, version: string): boolean {
  return readVersion(dir) === version && fs.existsSync(path.join(dir, "server", "dist", "index.js"));
}

/** The newest fully unpacked staged version, if any. */
export function findStaged(root: string): string | null {
  const base = path.join(updatesDir(root), "staged");
  let versions: string[] = [];
  try {
    versions = fs.readdirSync(base).filter((v) => isVersion(v) && fs.existsSync(path.join(base, v, ".ready")));
  } catch {
    return null;
  }
  versions.sort(compareVersions);
  return versions.at(-1) ?? null;
}

/** Remove every staged version except `keep`. */
export function clearStaged(root: string, keep?: string): void {
  const base = path.join(updatesDir(root), "staged");
  if (!fs.existsSync(base)) return;
  for (const v of fs.readdirSync(base)) {
    if (v !== keep) fs.rmSync(path.join(base, v), { recursive: true, force: true });
  }
}

/**
 * Unpack a downloaded archive into updates/staged/<version> and mark it ready.
 * Throws (leaving nothing staged) when the archive is not that version.
 */
export function stageArchive(root: string, archive: string, version: string): void {
  const finalDir = stagedDir(root, version);
  const tmpDir = `${finalDir}.unpacking`;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(finalDir, { recursive: true, force: true });
  try {
    extractTarGz(archive, tmpDir);
    if (!isCompleteProgram(tmpDir, version)) {
      throw new Error(`Archive is not a complete POS ${version}`);
    }
    movePath(tmpDir, finalDir);
    fs.writeFileSync(path.join(finalDir, ".ready"), new Date().toISOString());
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Install a staged version. The POS server must not be running.
 * On any failure the folder is put back as it was and the error is rethrown.
 */
export function installStaged(root: string, version: string): { from: string | null } {
  const staged = stagedDir(root, version);
  if (!isCompleteProgram(staged, version)) throw new Error(`Staged update ${version} is incomplete`);

  const from = readVersion(root);
  const prev = previousDir(root);
  fs.rmSync(prev, { recursive: true, force: true });
  fs.mkdirSync(prev, { recursive: true });

  // Keep a copy of the database as it was before this version ran
  const dataDir = path.join(root, "data");
  for (const f of DB_FILES) {
    const src = path.join(dataDir, f);
    if (fs.existsSync(src)) {
      fs.mkdirSync(path.join(prev, "data"), { recursive: true });
      fs.copyFileSync(src, path.join(prev, "data", f));
    }
  }

  const movedOut: string[] = [];
  const movedIn: string[] = [];
  try {
    for (const entry of PROGRAM_ENTRIES) {
      const cur = path.join(root, entry);
      if (fs.existsSync(cur)) {
        movePath(cur, path.join(prev, entry));
        movedOut.push(entry);
      }
    }
    for (const entry of PROGRAM_ENTRIES) {
      const next = path.join(staged, entry);
      if (fs.existsSync(next)) {
        movePath(next, path.join(root, entry));
        movedIn.push(entry);
      }
    }
  } catch (err) {
    // Undo whatever was moved so the old version can still start
    for (const entry of movedIn) {
      try { movePath(path.join(root, entry), path.join(staged, entry)); } catch { /* best effort */ }
    }
    for (const entry of movedOut) {
      try { movePath(path.join(prev, entry), path.join(root, entry)); } catch { /* best effort */ }
    }
    throw err;
  }

  fs.writeFileSync(path.join(prev, "VERSION.from"), from ?? "");
  fs.rmSync(staged, { recursive: true, force: true });
  return { from };
}

/**
 * Put the previous version back after a failed update.
 * `restoreData` also restores the database copy taken before the update; use
 * it only when the new version never served (so no new orders can be lost).
 */
export function rollback(root: string, opts: { restoreData: boolean }): string | null {
  const prev = previousDir(root);
  if (!fs.existsSync(path.join(prev, "server"))) throw new Error("No previous version to go back to");

  const failed = path.join(updatesDir(root), "failed");
  fs.rmSync(failed, { recursive: true, force: true });
  for (const entry of PROGRAM_ENTRIES) {
    const cur = path.join(root, entry);
    if (fs.existsSync(cur)) movePath(cur, path.join(failed, entry));
  }
  for (const entry of PROGRAM_ENTRIES) {
    const old = path.join(prev, entry);
    if (fs.existsSync(old)) movePath(old, path.join(root, entry));
  }

  if (opts.restoreData && fs.existsSync(path.join(prev, "data"))) {
    for (const f of DB_FILES) {
      const live = path.join(root, "data", f);
      const saved = path.join(prev, "data", f);
      if (fs.existsSync(saved)) fs.copyFileSync(saved, live);
      else fs.rmSync(live, { force: true }); // e.g. a -wal file the new version created
    }
  }
  return readVersion(root);
}
