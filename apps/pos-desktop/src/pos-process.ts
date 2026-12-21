/**
 * Gusto POS Desktop — runs the POS launcher
 *
 * The launcher (server/dist/launcher.mjs) installs updates and keeps the POS
 * server running. We start it on the bundled Node runtime, keep it running,
 * and ask it to stop over the message channel so the database closes cleanly.
 */

import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { launcherEnv } from "./install.js";

const MAX_LOG_BYTES = 5_000_000;
const STOP_TIMEOUT_MS = 12_000;

export const logFile = (root: string) => path.join(root, "logs", "pos-server.log");

export class PosProcess {
  private child: ChildProcess | null = null;
  private stopping = false;
  private restartTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly runtime: string,
    private readonly root: string
  ) {}

  start(): void {
    if (this.child || this.stopping) return;
    const file = logFile(this.root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > MAX_LOG_BYTES) fs.renameSync(file, `${file}.1`);
    const log = fs.createWriteStream(file, { flags: "a" });
    log.on("error", () => undefined); // a full disk must not stop the POS

    const child = spawn(this.runtime, [path.join(this.root, "server", "dist", "launcher.mjs")], {
      cwd: this.root,
      env: launcherEnv(this.root, process.env),
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    this.child = child;
    child.stdout?.pipe(log, { end: false });
    child.stderr?.pipe(log, { end: false });

    let ended = false;
    const onEnd = (why: string) => {
      if (ended) return;
      ended = true;
      log.end(`[Desktop] POS launcher ended (${why})\n`);
      this.child = null;
      if (!this.stopping) this.restartTimer = setTimeout(() => this.start(), 3000);
    };
    child.on("error", (err) => onEnd(err.message));
    child.on("exit", (code, signal) => onEnd(String(code ?? signal)));
  }

  /** Resolves once the POS server has closed. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const force = setTimeout(() => {
        // Including the server under it, which would keep the port
        if (process.platform === "win32" && child.pid) {
          execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => resolve());
        } else {
          child.kill("SIGKILL");
          resolve();
        }
      }, STOP_TIMEOUT_MS);
      child.once("exit", () => {
        clearTimeout(force);
        resolve();
      });
      if (child.connected) child.send("shutdown", () => undefined);
      else child.kill();
    });
  }
}

export function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "0.0.0.0", () => probe.close(() => resolve(true)));
  });
}

export function isServing(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/health", timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => req.destroy());
  });
}
