/**
 * Collects what the installer carries besides the window itself:
 *   program/   the POS (scripts/build-pos-update.sh)
 *   runtime/   Node.js, renamed so it is recognisable in Task Manager
 *   native/    the database engine built for that Node.js
 *
 *   node scripts/prepare-resources.mjs win32 x64
 *
 * Downloads are pinned to a SHA-256. To move to a newer Node.js, change the
 * version and hashes here; the engine must match its ABI (22.x = v127).
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const NODE_VERSION = "v22.24.0";
const SQLITE_VERSION = "11.10.0";
const PINNED = {
  "win32-x64": {
    node: ["win-x64/node.exe", "f691be7921d1e32d13307f3ed4ef16958d2ea36b69586c5a51043cbd220ca825"],
    sqlite: "94bdd2d44203759a4e1b76f4f7e91750cfeca4190e9fe356b05c1f73599124e9",
  },
  "darwin-arm64": {
    node: [`node-${NODE_VERSION}-darwin-arm64.tar.gz`, "3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b"],
    sqlite: "63241aadcd63e71febe5aff617f2dbac7ad461896241f479b11ec746d805bb7a",
  },
  "darwin-x64": {
    node: [`node-${NODE_VERSION}-darwin-x64.tar.gz`, "c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741"],
    sqlite: "0ae1a474d577ff3b68ed7988deaee814253e90b3052837657cbbd68194bf58a7",
  },
};

const [platform = process.platform, arch = process.arch] = process.argv.slice(2);
const target = `${platform}-${arch}`;
const pinned = PINNED[target];
if (!pinned) throw new Error(`No runtime is pinned for ${target}`);

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../..");
const program = path.join(repo, "dist-packages/pos-update/program");
if (!fs.existsSync(path.join(program, "VERSION"))) throw new Error("Run scripts/build-pos-update.sh first");

const base = path.join(repo, "dist-packages/desktop");
const cache = path.join(base, "cache");
const out = path.join(base, "staging", target);
fs.mkdirSync(cache, { recursive: true });
fs.rmSync(out, { recursive: true, force: true });

async function download(url, sha256) {
  const file = path.join(cache, `${sha256.slice(0, 12)}-${path.basename(url)}`);
  if (!fs.existsSync(file)) {
    console.log(`Downloading ${url}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  const actual = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  if (actual !== sha256) {
    fs.rmSync(file);
    throw new Error(`${url} does not match its pinned checksum (got ${actual})`);
  }
  return file;
}

// Relative paths: GNU tar on Windows reads "C:" as a remote host name
function untar(file, dir, ...entries) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-xzf", path.relative(dir, file).split(path.sep).join("/"), ...entries], { cwd: dir, stdio: "inherit" });
}

// The POS itself
fs.cpSync(program, path.join(out, "program"), { recursive: true });

// Node.js
const [nodePath, nodeSha] = pinned.node;
const nodeFile = await download(`https://nodejs.org/dist/${NODE_VERSION}/${nodePath}`, nodeSha);
fs.mkdirSync(path.join(out, "runtime"), { recursive: true });
if (platform === "win32") {
  fs.copyFileSync(nodeFile, path.join(out, "runtime/gusto-pos-server.exe"));
} else {
  const folder = nodePath.replace(".tar.gz", "");
  untar(nodeFile, path.join(out, "tmp"), `${folder}/bin/node`);
  fs.renameSync(path.join(out, "tmp", folder, "bin/node"), path.join(out, "runtime/gusto-pos-server"));
  fs.rmSync(path.join(out, "tmp"), { recursive: true });
}

// Database engine: JavaScript from node_modules, binary for the target
const serverRequire = createRequire(path.join(repo, "apps/pos-local-server/package.json"));
const sqliteDir = path.dirname(serverRequire.resolve("better-sqlite3/package.json"));
const installed = JSON.parse(fs.readFileSync(path.join(sqliteDir, "package.json"), "utf8")).version;
if (installed !== SQLITE_VERSION) throw new Error(`better-sqlite3 is ${installed} but ${SQLITE_VERSION} is pinned here`);
const sqliteRequire = createRequire(path.join(sqliteDir, "package.json"));
const bindingsDir = path.dirname(sqliteRequire.resolve("bindings/package.json"));
const uriDir = path.dirname(createRequire(path.join(bindingsDir, "package.json")).resolve("file-uri-to-path/package.json"));

const native = path.join(out, "native");
const copy = (from, name, files) => {
  for (const f of files) fs.cpSync(path.join(from, f), path.join(native, name, f), { recursive: true, dereference: true });
};
copy(sqliteDir, "better-sqlite3", ["package.json", "lib", "LICENSE"]);
copy(bindingsDir, "bindings", ["package.json", "bindings.js", "LICENSE.md"]);
copy(uriDir, "file-uri-to-path", ["package.json", "index.js", "LICENSE"]);
const engine = `better-sqlite3-v${SQLITE_VERSION}-node-v127-${target}.tar.gz`;
untar(
  await download(`https://github.com/WiseLibs/better-sqlite3/releases/download/v${SQLITE_VERSION}/${engine}`, pinned.sqlite),
  path.join(native, "better-sqlite3")
);
fs.writeFileSync(path.join(native, "BUILD"), `node ${NODE_VERSION} better-sqlite3 ${SQLITE_VERSION} ${target}\n`);

console.log(`Ready: ${out}`);
