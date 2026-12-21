import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importFolder, installNative, installProgram, launcherEnv, needsSetup, writeNewSettings } from "../install.js";

const OUTLET = "11111111-2222-3333-4444-555555555555";
let tmp: string;
let root: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gusto-desktop-"));
  root = path.join(tmp, "pos");
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const read = (...p: string[]) => fs.readFileSync(path.join(...p), "utf8");

function bundle(version: string) {
  const dir = path.join(tmp, `bundle-${version}`);
  for (const f of ["server/dist/launcher.mjs", "packages/a.sql", "public/pos/index.html", "assets/logo.png", "package.json"]) {
    write(path.join(dir, f), version);
  }
  write(path.join(dir, "VERSION"), `${version}\n`);
  return dir;
}

describe("installProgram", () => {
  it("installs, upgrades with a database backup, and never downgrades", () => {
    expect(installProgram(bundle("1.1.0"), root)).toBe(true);
    write(path.join(root, "data/local.sqlite"), "orders");
    write(path.join(root, ".env"), `OUTLET_ID=${OUTLET}`);

    expect(installProgram(bundle("1.10.0"), root)).toBe(true);
    expect(read(root, "server/dist/launcher.mjs")).toBe("1.10.0");
    expect(read(root, "data/local.sqlite")).toBe("orders");
    expect(read(root, "backups/before-1.10.0/local.sqlite")).toBe("orders");
    expect(needsSetup(root)).toBe(false);

    expect(installProgram(bundle("1.9.0"), root)).toBe(false);
    expect(read(root, "VERSION").trim()).toBe("1.10.0");
  });

  it("finishes an interrupted install", () => {
    write(path.join(root, "server/dist/launcher.mjs"), "half");
    expect(installProgram(bundle("1.0.0"), root)).toBe(true);
    expect(read(root, "server/dist/launcher.mjs")).toBe("1.0.0");
  });
});

describe("installNative", () => {
  it("replaces the engine only when the build changes", () => {
    const native = path.join(tmp, "native");
    write(path.join(native, "BUILD"), "one");
    write(path.join(native, "better-sqlite3/package.json"), "{}");
    installNative(native, root);
    write(path.join(root, "node_modules/kept"), "");
    installNative(native, root);
    expect(fs.existsSync(path.join(root, "node_modules/kept"))).toBe(true);
    write(path.join(native, "BUILD"), "two");
    installNative(native, root);
    expect(fs.existsSync(path.join(root, "node_modules/kept"))).toBe(false);
  });
});

describe("settings", () => {
  it("asks for setup until a branch is set, and refuses a bad id", () => {
    expect(needsSetup(root)).toBe(true);
    expect(() => writeNewSettings(root, "rajkot", "key")).toThrow(/outlet ID/);
    writeNewSettings(root, OUTLET, "key");
    expect(needsSetup(root)).toBe(false);
  });

  it("lets .env win over defaults but always uses this folder's database", () => {
    write(path.join(root, ".env"), `OUTLET_ID=${OUTLET}\nPOS_LOCAL_PORT=9090\nCLOUD_SYNC_ENABLED=false\nPOS_LOCAL_DB_PATH=C:/old/x.sqlite`);
    const env = launcherEnv(root, { PORT: "3000", PATH: "p" });
    expect(env).toMatchObject({ POS_LOCAL_PORT: "9090", CLOUD_SYNC_ENABLED: "false", PATH: "p" });
    expect(env.POS_LOCAL_DB_PATH).toBe(path.join(root, "data", "local.sqlite"));
    expect(env.PORT).toBeUndefined();
  });
});

describe("importFolder", () => {
  it("copies settings and the whole database, leaving the old folder alone", () => {
    const old = path.join(tmp, "old");
    write(path.join(old, ".env"), `OUTLET_ID=${OUTLET}\nPOS_API_KEY=k\nPOS_BILL_PRINTER_HOST=192.168.1.9`);
    write(path.join(old, "data/local.sqlite"), "db");
    write(path.join(old, "data/local.sqlite-wal"), "latest orders");
    importFolder(old, root);
    expect(read(root, "data/local.sqlite-wal")).toBe("latest orders");
    expect(read(root, ".env")).toContain("192.168.1.9");
    expect(read(old, "data/local.sqlite")).toBe("db");
  });

  it("changes nothing when the folder is not a complete POS", () => {
    const old = path.join(tmp, "old");
    fs.mkdirSync(old);
    expect(() => importFolder(old, root)).toThrow(/start-pos.bat/);
    write(path.join(old, ".env"), `OUTLET_ID=${OUTLET}`);
    expect(() => importFolder(old, root)).toThrow(/database was not found/);
    expect(needsSetup(root)).toBe(true);
  });
});
