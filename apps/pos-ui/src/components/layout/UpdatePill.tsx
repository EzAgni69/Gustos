import React from "react";
import { apiClient } from "../../api/client";
import { useAuthStore } from "../../store/useAuthStore";
import { useUIStore } from "../../store/useUIStore";

interface VersionInfo {
  version: string;
  autoUpdate: boolean;
  updateReady: boolean;
  updateVersion: string | null;
  updateNotes: string | null;
}

const MANAGER_ROLES = ["SUPER_ADMIN", "ADMIN", "POS_ADMIN", "OWNER", "MANAGER"];
const POLL_MS = 5 * 60_000;

/**
 * POS version, which looks for a new one when pressed, and — when the launcher has downloaded a new version — a
 * button for a manager to install it now. Otherwise it installs itself the
 * next time the POS is started.
 */
export const UpdatePill: React.FC = () => {
  const [info, setInfo] = React.useState<VersionInfo | null>(null);
  const [installing, setInstalling] = React.useState(false);
  const [checking, setChecking] = React.useState(false);
  const role = useAuthStore((s) => s.user?.role);
  const showNotification = useUIStore((s) => s.showNotification);
  const isManager = !!role && MANAGER_ROLES.includes(role);

  React.useEffect(() => {
    let alive = true;
    const load = () =>
      apiClient<{ data: VersionInfo }>("/system/version", { requireAuth: false })
        .then((res) => alive && setInfo(res.data))
        .catch(() => undefined);
    load();
    const t = setInterval(load, POLL_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  if (!info) return null;

  const check = async () => {
    if (checking) return;
    setChecking(true);
    try {
      const res = await apiClient<{ message: string }>("/system/check-update", { method: "POST" });
      const latest = await apiClient<{ data: VersionInfo }>("/system/version", { requireAuth: false });
      setInfo(latest.data);
      showNotification(res.message);
    } catch (err) {
      showNotification(`⚠️ ${err instanceof Error ? err.message : "Could not check for updates"}`);
    } finally {
      setChecking(false);
    }
  };

  const install = async () => {
    if (!isManager || installing) return;
    const ok = window.confirm(
      `Install POS version ${info.updateVersion} now?\n\nThe POS restarts and is back in under a minute. Open orders and bills are kept. Captain apps and the kitchen screen reconnect by themselves.`
    );
    if (!ok) return;
    setInstalling(true);
    try {
      await apiClient("/system/install-update", { method: "POST" });
      showNotification(`⬆️ Installing version ${info.updateVersion}…`);
      // Wait for the POS to come back on the new version, then load the new screens
      const started = Date.now();
      await new Promise((r) => setTimeout(r, 4000));
      while (Date.now() - started < 3 * 60_000) {
        try {
          const res = await apiClient<{ data: VersionInfo }>("/system/version", { requireAuth: false });
          if (res.data.version !== info.version) break;
        } catch {
          // still restarting
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
      window.location.reload();
    } catch (err) {
      setInstalling(false);
      showNotification(`⚠️ ${err instanceof Error ? err.message : "Could not install the update"}`);
    }
  };

  if (info.updateReady) {
    return (
      <button
        onClick={install}
        disabled={!isManager || installing}
        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all border bg-secondary/10 text-secondary border-secondary/40 hover:bg-secondary/20 disabled:cursor-default disabled:hover:bg-secondary/10"
        title={
          isManager
            ? `Version ${info.updateVersion} is downloaded. Click to install now, or it installs the next time the POS starts.${info.updateNotes ? `\n\n${info.updateNotes}` : ""}`
            : `Version ${info.updateVersion} is downloaded and installs the next time the POS starts. A manager can install it now.`
        }
      >
        <span>{installing ? "⏳ Installing…" : `⬆️ Update ${info.updateVersion}`}</span>
      </button>
    );
  }

  // Started without the launcher (development): there is nothing to update
  if (!info.autoUpdate) return <span className="text-[10px] font-mono text-text-muted px-1.5">v{info.version}</span>;

  return (
    <button
      onClick={check}
      disabled={checking}
      className="flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-xs font-bold transition-all border bg-surface-hover text-text-muted border-border-hover hover:text-text-main disabled:cursor-wait"
      title={`Version ${info.version}. Click to check for updates.`}
      aria-label="Check for updates"
    >
      <span className={checking ? "animate-spin" : ""}>🔄</span>
      <span>{checking ? "Checking…" : `v${info.version}`}</span>
      {!checking && <span className="hidden min-[1600px]:inline">Check for updates</span>}
    </button>
  );
};
