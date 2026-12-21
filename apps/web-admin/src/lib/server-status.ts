import { useSyncExternalStore } from "react";

/**
 * Whether the last calls to the server got through. Pages fall back to empty
 * lists when a load fails, which looks exactly like "no orders, ₹0 revenue",
 * so the dashboard shell says so whenever loads are failing.
 *
 * "recovered" = the server answers again, but the page was loaded without it.
 */
export type ServerStatus = "ok" | "down" | "recovered";

let status: ServerStatus = "ok";
const listeners = new Set<() => void>();

function set(next: ServerStatus) {
  if (next === status) return;
  status = next;
  listeners.forEach((notify) => notify());
}

export function reportServerDown() {
  set("down");
}

/** Only for the banner's own recheck: another page loading fine says nothing about the load that failed. */
export function reportServerBack() {
  if (status === "down") set("recovered");
}

/** The figures on screen are about to be loaded afresh. */
export function resetServerStatus() {
  set("ok");
}

export function useServerStatus(): ServerStatus {
  return useSyncExternalStore(
    (notify) => {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    () => status,
    () => "ok"
  );
}
