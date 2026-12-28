/** "Check for updates" on the POS screen: the real launcher, the real server and a pretend cloud. */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { OUTLET, Pos, freePort, until } from "./harness.js";

const APP = path.resolve(import.meta.dirname, "..");
let root: string, pos: Pos, launcher: ChildProcess | null, cloud: http.Server;
let answer: { status: number; version: string | null };

/** A program folder whose server is this source code. */
function program(dir: string, version: string) {
  fs.mkdirSync(path.join(dir, "server/dist"), { recursive: true });
  fs.writeFileSync(path.join(dir, "VERSION"), version);
  fs.writeFileSync(path.join(dir, "package.json"), "{}");
  fs.writeFileSync(path.join(dir, "server/package.json"), '{"type":"module"}');
  fs.writeFileSync(path.join(dir, "server/dist/index.js"), `import ${JSON.stringify(path.join(APP, "src/index.ts"))};`);
}

async function start(file = path.join(APP, "src/launcher/main.ts"), env: Record<string, string> = {}) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "gusto-launch-"));
  program(path.join(root, "next"), "1.0.1");
  const archive = path.join(root, "next.tar.gz");
  execFileSync("tar", ["--format", "ustar", "-czf", archive, "-C", path.join(root, "next"), "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const sha256 = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
  program(root, "1.0.0");
  answer = { status: 200, version: null };
  cloud = http.createServer((req, res) => {
    if (req.url === "/file") return void fs.createReadStream(archive).pipe(res);
    const release = answer.version ? { version: answer.version, url: `http://${req.headers.host}/file`, sha256, size: 1, notes: "" } : null;
    res.writeHead(answer.status, { "content-type": "application/json" });
    res.end(JSON.stringify({ success: true, data: { install: !!release, reason: release ? "" : "Up to date", release } }));
  });
  const cloudPort = await freePort();
  await new Promise<void>((r) => cloud.listen(cloudPort, "127.0.0.1", r));

  // Once by itself, for the database and a sign-in that outlives a restart
  pos = await new Pos().start();
  await pos.token("cashier");
  await pos.token("manager");
  await pos.stop();
  const url = `http://127.0.0.1:${cloudPort}`;
  launcher = spawn(process.execPath, ["--import", "tsx", file], {
    cwd: APP,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, NODE_ENV: "test",
      NODE_OPTIONS: `--import ${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`, TSX_TSCONFIG_PATH: path.join(APP, "tsconfig.json"),
      GUSTO_POS_ROOT: root, POS_LOCAL_PORT: String(pos.port), PORT: String(pos.port), POS_LOCAL_DB_PATH: pos.file,
      API_GATEWAY_URL: url, CLOUD_API_URL: url, CLOUD_SYNC_ENABLED: "false", OUTLET_ID: OUTLET, POS_API_KEY: "k",
      POS_SESSION_SECRET: "test-secret", DATABASE_URL: "", REDIS_URL: "", SENTRY_DSN: "", ...env,
    },
  });
  await up("1.0.0");
}
const version = () => pos.request("GET", "/system/version", undefined, null).then((r) => r.body.data, () => null);
const up = (v: string) => until(async () => (await version())?.version === v, 40_000, `POS ${v}`);
const check = () => pos.request("POST", "/system/check-update", {}, "cashier");

afterEach(async () => {
  if (launcher && launcher.exitCode === null) {
    const gone = new Promise((r) => launcher!.once("exit", r));
    launcher.send("shutdown");
    await gone;
  }
  launcher = null;
  cloud?.close();
  await pos?.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

it("finds, downloads and installs a new version when asked", async () => {
  await start();
  expect((await check()).body).toMatchObject({ data: { result: "none" }, message: "You have the latest version (1.0.0)" });

  answer.status = 503;
  const offline = await check();
  expect(offline.status).toBe(502);
  expect(offline.body.message).toMatch(/internet/);

  answer = { status: 200, version: "1.0.1" };
  // Pressed on several screens at once: one download, the same answer for all
  for (const r of await Promise.all([check(), check(), check()])) expect(r.body.data.result).toBe("ready");
  expect(await version()).toMatchObject({ version: "1.0.0", updateReady: true, updateVersion: "1.0.1" });
  expect((await pos.request("POST", "/system/install-update", {}, "cashier")).status).toBe(403);
  expect((await pos.request("POST", "/system/install-update", {}, "manager")).status).toBe(202);
  await up("1.0.1");
}, 90_000);

it("still checks when automatic updates are off, and only then", async () => {
  await start(undefined, { POS_AUTO_UPDATE: "false" });
  expect((await version()).lastCheck).toBeNull();
  answer.version = "1.0.1";
  expect((await check()).body.data.result).toBe("ready");
}, 90_000);

it("says what to do when the launcher is older than the button", async () => {
  const source = fs.readFileSync(path.join(APP, "src/launcher/main.ts"), "utf8");
  const without = source.replace('if (message !== "check-update") return;', "return;").replace("./update-core.js", path.join(APP, "src/launcher/update-core.ts"));
  expect(without).toContain("    return;\n    const reply");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gusto-old-"));
  fs.writeFileSync(path.join(dir, "launcher.mts"), without);
  try {
    await start(path.join(dir, "launcher.mts"));
    const r = await check();
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/open it again/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);
