/**
 * Gusto POS Local Server — Software version and updates
 *
 *   GET  /api/system/version         — running version, and any update downloaded and waiting
 *   POST /api/system/check-update    — look for a new version now, and download it
 *   POST /api/system/install-update  — (manager) restart now and install the waiting update
 *
 * The launcher (server/dist/launcher.mjs) does the downloading and installing
 * and writes updates/status.json; this server only reports it, and asks the
 * launcher to install by exiting with code 75. Without the launcher (e.g. in
 * development) updates are reported as unavailable.
 */

import { Router } from "express";
import fs from "node:fs";
import path from "node:path";
import { requireRole, MANAGER_ROLES } from "../middleware/auth.js";

export const INSTALL_UPDATE_EXIT_CODE = 75;

let restartForUpdate: (() => void) | null = null;

/** index.ts hands over its graceful shutdown, so the database is closed cleanly first. */
export function setRestartForUpdate(fn: () => void): void {
  restartForUpdate = fn;
}

interface LauncherStatus {
  current: string | null;
  staged: string | null;
  lastCheck: string | null;
  message: string;
  notes?: string;
  failed?: boolean;
}

function readLauncherStatus(): LauncherStatus | null {
  const root = process.env.GUSTO_POS_ROOT;
  if (!root) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(root, "updates", "status.json"), "utf8")) as LauncherStatus;
  } catch {
    return null;
  }
}

const router = Router();

router.get("/version", (_req, res) => {
  const managed = process.env.GUSTO_POS_LAUNCHER === "1";
  const status = managed ? readLauncherStatus() : null;
  const version = process.env.GUSTO_POS_VERSION || status?.current || "dev";
  const updateReady = !!status?.staged && status.staged !== version;
  res.json({
    success: true,
    data: {
      version,
      autoUpdate: managed,
      updateReady,
      updateVersion: updateReady ? status!.staged : null,
      updateNotes: updateReady ? status!.notes ?? null : null,
      lastCheck: status?.lastCheck ?? null,
      message: status?.message ?? null,
    },
  });
});

/** Resolves true once the launcher says `text`, false after `ms`. */
function launcherSays(text: string, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (heard: boolean) => {
      clearTimeout(timer);
      process.off("message", listen);
      resolve(heard);
    };
    const listen = (message: unknown) => { if (message === text) done(true); };
    const timer = setTimeout(() => done(false), ms);
    process.on("message", listen);
  });
}

router.post("/check-update", async (_req, res) => {
  if (process.env.GUSTO_POS_LAUNCHER !== "1" || !process.send) {
    res.status(409).json({ success: false, message: "This POS cannot update itself" });
    return;
  }
  const started = launcherSays("update-check-started", 3_000);
  const finished = launcherSays("update-check-done", 60_000);
  process.send("check-update");
  if (!(await started)) {
    // The launcher is replaced only when the whole app is reopened: this one is from before the button
    res.status(409).json({ success: false, message: "Close Gusto POS and open it again. It looks for updates when it opens." });
    return;
  }
  if (!(await finished)) {
    res.json({ success: true, data: { result: "downloading" }, message: "The update is still downloading. The update button appears when it is ready." });
    return;
  }
  const status = readLauncherStatus();
  const version = process.env.GUSTO_POS_VERSION || status?.current;
  if (status?.staged && status.staged !== version) {
    res.json({ success: true, data: { result: "ready" }, message: `Version ${status.staged} is ready to install` });
  } else if (!status || status.failed) {
    res.status(502).json({ success: false, message: "Could not check for updates. Check the internet connection and try again." });
  } else {
    const upToDate = status.message === "Up to date";
    res.json({ success: true, data: { result: "none" }, message: upToDate ? `You have the latest version (${version})` : status.message });
  }
});

router.post("/install-update", requireRole(...MANAGER_ROLES), (req, res) => {
  const status = process.env.GUSTO_POS_LAUNCHER === "1" ? readLauncherStatus() : null;
  if (!status?.staged || !restartForUpdate) {
    res.status(409).json({ success: false, message: "No update is waiting to be installed" });
    return;
  }
  console.log(`[System] ${req.currentUser?.name} asked to install version ${status.staged} now`);
  res.status(202).json({
    success: true,
    message: `Installing version ${status.staged}. The POS will be back in under a minute.`,
  });
  // Let the response reach the screen before shutting down
  setTimeout(() => restartForUpdate?.(), 500);
});

export default router;
