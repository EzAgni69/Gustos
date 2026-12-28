/** Gusto POS Local Server — finding the printers a person can choose from. */
import { spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import { windowsListJob } from "./windows-printer.js";

export interface InstalledPrinter {
  name: string;
  isDefault: boolean;
  /** Prints to a file or a fax, not on paper */
  isVirtual: boolean;
}

const VIRTUAL = /pdf|xps|onenote|\bfax\b/i;

/** Printers installed on this computer, real ones first, the default one on top. */
export async function installedPrinters(): Promise<InstalledPrinter[]> {
  const found =
    process.platform === "win32"
      ? parseWindowsPrinters(await output(windowsListJob()))
      : (await output({ command: "lpstat", args: ["-e"] }).catch(() => ""))
          .split("\n")
          .filter(Boolean)
          .map((name) => ({ name, isDefault: false, isVirtual: VIRTUAL.test(name) }));
  return found.sort(
    (a, b) => Number(a.isVirtual) - Number(b.isVirtual) || Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name)
  );
}

export function parseWindowsPrinters(json: string): InstalledPrinter[] {
  const list = JSON.parse(json || "[]") as { name: string; isDefault: boolean; port: string }[];
  return list
    .filter((p) => p.name)
    .map((p) => ({ name: p.name, isDefault: p.isDefault, isVirtual: VIRTUAL.test(p.name) || /^(PORTPROMPT|nul|SHRFAX):?$/i.test(p.port) }));
}

function output(job: { command: string; args: string[] }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(job.command, job.args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 20_000 });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(Buffer.concat(out).toString("utf8")) : reject(new Error(err.trim() || "The list of printers could not be read"))
    );
  });
}

// ─── Printers on the network ───

const PRINTER_PORT = 9100;

/** Every other address in this computer's own part of the network. */
export function neighbours(address: string): string[] {
  const parts = address.split(".");
  return Array.from({ length: 254 }, (_, i) => [...parts.slice(0, 3), i + 1].join(".")).filter((a) => a !== address);
}

function answers(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port, timeout: 1200 });
    const done = (yes: boolean) => {
      socket.destroy();
      resolve(yes);
    };
    socket.on("connect", () => done(true));
    socket.on("timeout", () => done(false));
    socket.on("error", () => done(false));
  });
}

/** Addresses that answer like a network receipt printer. */
export async function networkPrinters(): Promise<string[]> {
  const own = Object.values(os.networkInterfaces())
    .flatMap((list) => list ?? [])
    .filter((a) => a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254."))
    .slice(0, 3);
  const hosts = [...new Set(own.flatMap((a) => neighbours(a.address)))];
  const found: string[] = [];
  // In groups: a cheap router copes badly with hundreds of connections at once
  for (let i = 0; i < hosts.length; i += 64) {
    const group = hosts.slice(i, i + 64);
    const up = await Promise.all(group.map((host) => answers(host, PRINTER_PORT)));
    found.push(...group.filter((_, n) => up[n]));
  }
  return found;
}
