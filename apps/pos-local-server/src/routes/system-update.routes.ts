/**
 * Gusto POS Local Server — Software version and updates
 *
 *   GET  /api/system/version         — running version, and any update downloaded and waiting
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
