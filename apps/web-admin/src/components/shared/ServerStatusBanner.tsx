"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { apiFetch } from "@/lib/api-client";
import { reportServerBack, resetServerStatus, useServerStatus } from "@/lib/server-status";

const RECHECK_MS = 5_000;

/** Tells the owner that the figures on screen are missing, not zero. */
export function ServerStatusBanner() {
  const status = useServerStatus();
  const pathname = usePathname();

  // Once the server answers again, the next page loads real figures
  useEffect(() => {
    if (status === "recovered") resetServerStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when moving to another page
  }, [pathname]);

  useEffect(() => {
    if (status !== "down") return;
    const timer = setInterval(async () => {
      if ((await apiFetch("/auth/me")).success) reportServerBack();
    }, RECHECK_MS);
    return () => clearInterval(timer);
  }, [status]);

  if (status === "ok") return null;

  const down = status === "down";
  return (
    <div
      role="alert"
      className={`flex items-center gap-3 px-4 py-3 text-sm font-medium text-white ${down ? "bg-red-600" : "bg-emerald-600"}`}
    >
      {down ? <AlertTriangle className="h-5 w-5 shrink-0" /> : <CheckCircle2 className="h-5 w-5 shrink-0" />}
      <span className="flex-1">
        {down
          ? "Can't reach the server. Figures on this page are missing or out of date, not zero. Your outlets keep billing as normal."
          : "The server is back. Reload to see the real figures."}
      </span>
      <button type="button" onClick={() => window.location.reload()} className="rounded border border-white/60 px-3 py-1 font-semibold hover:bg-white/10">
        Reload
      </button>
    </div>
  );
}
