import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  compareVersions,
  extractTarGz,
  findStaged,
  installStaged,
  readVersion,
  rollback,
  stageArchive,
} from "../update-core.js";

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gusto-update-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function write(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** A program folder for `version`, as an update archive would contain it. */
function makeProgram(dir: string, version: string) {
  write(path.join(dir, "VERSION"), version);
  write(path.join(dir, "server/dist/index.js"), `// pos ${version}`);
  write(path.join(dir, "server/dist/launcher.mjs"), `// launcher ${version}`);
  write(path.join(dir, "public/pos/index.html"), `<p>${version}</p>`);
  write(path.join(dir, "node_modules/@gusto/db-schema/drizzle/local/0001.sql"), `-- ${version}`);
  write(path.join(dir, "package.json"), `{"version":"${version}"}`);
}

/** An install folder running `version`, with restaurant data next to it. */
function makeInstall(root: string, version: string) {
  makeProgram(root, version);
  write(path.join(root, ".env"), "OUTLET_ID=abc\nPOS_API_KEY=secret");
  write(path.join(root, "data/local.sqlite"), "orders-before-update");
  write(path.join(root, "node_modules/better-sqlite3/build/Release/better_sqlite3.node"), "native");
}

function tarGz(srcDir: string, out: string) {
  execFileSync("tar", ["--format", "ustar", "-czf", out, "-C", srcDir, "."]);
}

describe("compareVersions", () => {
  it("orders numerically, not as text", () => {
    expect(compareVersions("1.10.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.9.0", "1.0.0")).toBeLessThan(0);
  });
});

describe("extractTarGz", () => {
  it("unpacks files and folders from a tar.gz made by the system tar", () => {
    const src = path.join(tmp, "src");
    makeProgram(src, "1.2.0");
    const archive = path.join(tmp, "u.tar.gz");
    tarGz(src, archive);
    const out = path.join(tmp, "out");
    extractTarGz(archive, out);
    expect(readVersion(out)).toBe("1.2.0");
    expect(fs.readFileSync(path.join(out, "node_modules/@gusto/db-schema/drizzle/local/0001.sql"), "utf8")).toBe("-- 1.2.0");
  });

  it("refuses entries that would escape the folder", () => {
    // Hand-built archive with a single "../evil.txt" entry
    const header = Buffer.alloc(512);
    header.write("../evil.txt", 0);
    header.write("0000644\0", 100);
    header.write("00000000004\0", 124);
    header.write("0", 156);
    header.write("ustar\0", 257);
    const body = Buffer.alloc(512);
    body.write("evil");
    const archive = path.join(tmp, "evil.tar.gz");
    fs.writeFileSync(archive, zlib.gzipSync(Buffer.concat([header, body, Buffer.alloc(1024)])));
    expect(() => extractTarGz(archive, path.join(tmp, "out"))).toThrow(/Unsafe path/);
    expect(fs.existsSync(path.join(tmp, "evil.txt"))).toBe(false);
  });
});

describe("stage, install and roll back", () => {
  it("installs a staged version and keeps data, .env and the database engine", () => {
    const root = path.join(tmp, "pos");
    makeInstall(root, "1.0.0");
    const src = path.join(tmp, "release");
    makeProgram(src, "1.1.0");
    const archive = path.join(tmp, "release.tar.gz");
    tarGz(src, archive);

    stageArchive(root, archive, "1.1.0");
    expect(findStaged(root)).toBe("1.1.0");

    const { from } = installStaged(root, "1.1.0");
    expect(from).toBe("1.0.0");
    expect(readVersion(root)).toBe("1.1.0");
    expect(fs.readFileSync(path.join(root, "server/dist/index.js"), "utf8")).toBe("// pos 1.1.0");
    expect(fs.readFileSync(path.join(root, "public/pos/index.html"), "utf8")).toBe("<p>1.1.0</p>");
    // Restaurant data untouched
    expect(fs.readFileSync(path.join(root, ".env"), "utf8")).toContain("POS_API_KEY=secret");
    expect(fs.readFileSync(path.join(root, "data/local.sqlite"), "utf8")).toBe("orders-before-update");
    expect(fs.existsSync(path.join(root, "node_modules/better-sqlite3/build/Release/better_sqlite3.node"))).toBe(true);
    expect(findStaged(root)).toBeNull();
  });

  it("refuses an archive that is not the version it claims", () => {
    const root = path.join(tmp, "pos");
    makeInstall(root, "1.0.0");
    const src = path.join(tmp, "release");
    makeProgram(src, "1.1.0");
    const archive = path.join(tmp, "release.tar.gz");
    tarGz(src, archive);
    expect(() => stageArchive(root, archive, "2.0.0")).toThrow(/not a complete POS 2.0.0/);
    expect(findStaged(root)).toBeNull();
    expect(readVersion(root)).toBe("1.0.0");
  });

  it("rolls back to the previous version, restoring the database only when asked", () => {
    const root = path.join(tmp, "pos");
    makeInstall(root, "1.0.0");
    const src = path.join(tmp, "release");
    makeProgram(src, "1.1.0");
    const archive = path.join(tmp, "release.tar.gz");
    tarGz(src, archive);
    stageArchive(root, archive, "1.1.0");
    installStaged(root, "1.1.0");

    // The new version migrated the database, then failed to start
    fs.writeFileSync(path.join(root, "data/local.sqlite"), "migrated-by-1.1.0");
    fs.writeFileSync(path.join(root, "data/local.sqlite-wal"), "wal");

    expect(rollback(root, { restoreData: true })).toBe("1.0.0");
    expect(fs.readFileSync(path.join(root, "server/dist/index.js"), "utf8")).toBe("// pos 1.0.0");
    expect(fs.readFileSync(path.join(root, "data/local.sqlite"), "utf8")).toBe("orders-before-update");
    expect(fs.existsSync(path.join(root, "data/local.sqlite-wal"))).toBe(false);
    expect(fs.readFileSync(path.join(root, ".env"), "utf8")).toContain("OUTLET_ID=abc");
  });

  it("keeps orders taken on the new version when it rolls back after serving", () => {
    const root = path.join(tmp, "pos");
    makeInstall(root, "1.0.0");
    const src = path.join(tmp, "release");
    makeProgram(src, "1.1.0");
    const archive = path.join(tmp, "release.tar.gz");
    tarGz(src, archive);
    stageArchive(root, archive, "1.1.0");
    installStaged(root, "1.1.0");
    fs.writeFileSync(path.join(root, "data/local.sqlite"), "orders-taken-on-1.1.0");

    rollback(root, { restoreData: false });
    expect(readVersion(root)).toBe("1.0.0");
    expect(fs.readFileSync(path.join(root, "data/local.sqlite"), "utf8")).toBe("orders-taken-on-1.1.0");
  });
});
