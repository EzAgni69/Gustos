/**
 * KDS-TV — Saving ticked-off portions on the POS
 *
 * A tick shows at once and is sent in the background. Until the POS confirms
 * it, it waits in localStorage and wins over what the POS lists, so it neither
 * flickers back nor gets lost when the network drops or the TV reloads.
 * Numbers are absolute ("3 done"), so sending one twice does no harm.
 */

import { useCallback, useEffect, useRef } from "react";
import type { KDSKot } from "../types";

const STORAGE_KEY = "gusto_kds_pending_ticks";
const RETRY_MS = 5_000;
/** Tickets are listed for 12 hours; older ticks have nowhere to go */
const KEEP_MS = 12 * 3600_000;

/** Portions done per order item */
export type Ticks = Record<string, number>;
type Pending = Record<string, { at: number; items: Ticks }>;

function load(): Pending {
  try {
    const all = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") as Pending;
    const kept: Pending = {};
    for (const [id, p] of Object.entries(all)) if (Date.now() - p.at < KEEP_MS) kept[id] = p;
    return kept;
  } catch {
    return {};
  }
}

let pending: Pending = load();

function save(next: Pending): void {
  pending = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable: ticks still go out, only a reload loses waiting ones
  }
}

function without(kotId: string): Pending {
  const next = { ...pending };
  delete next[kotId];
  return next;
}

/** The ticket with ticks the POS doesn't know yet */
export function withPendingTicks(kot: KDSKot): KDSKot {
  const mine = pending[kot.kotId]?.items;
  if (!mine) return kot;
  return {
    ...kot,
    items: kot.items.map((i) => {
      const n = i.orderItemId ? mine[i.orderItemId] : undefined;
      return n === undefined ? i : { ...i, readyQuantity: n };
    }),
  };
}

/** Leaves out items whose newer tick from this screen is still on its way */
export function withoutPending(kotId: string, items: Ticks): Ticks {
  const mine = pending[kotId]?.items ?? {};
  return Object.fromEntries(Object.entries(items).filter(([id]) => mine[id] === undefined));
}

/** The ticket is cooked again: ticks still waiting are about the first time. */
export function forgetTicks(kotId: string): void {
  if (pending[kotId]) save(without(kotId));
}

export function useTickSync(serverUrl: string, authToken: string) {
  const sendingRef = useRef(new Set<string>());

  const send = useCallback(
    async (kotId: string) => {
      // One request per ticket at a time, so an older number can't arrive last
      if (sendingRef.current.has(kotId)) return;
      sendingRef.current.add(kotId);
      try {
        while (pending[kotId]) {
          const sent = pending[kotId]!.items;
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (authToken) headers["Authorization"] = `Bearer ${authToken}`;
          const res = await fetch(`${serverUrl}/api/kots/${kotId}/progress`, {
            method: "PUT",
            headers,
            body: JSON.stringify({ items: sent }),
          });
          if (res.status >= 500) return; // retried later
          if (!res.ok) {
            // Cancelled or moved meanwhile: the POS will never take these
            console.warn("[KDS] POS refused ticks for", kotId, res.status);
            forgetTicks(kotId);
            return;
          }
          // Keep only what was ticked while this was on its way
          const now = pending[kotId];
          if (!now) return;
          const left = Object.fromEntries(Object.entries(now.items).filter(([id, n]) => sent[id] !== n));
          save(Object.keys(left).length > 0 ? { ...pending, [kotId]: { ...now, items: left } } : without(kotId));
        }
      } catch {
        // POS unreachable: retried later
      } finally {
        sendingRef.current.delete(kotId);
      }
    },
    [serverUrl, authToken]
  );

  const flushTicks = useCallback(() => {
    for (const kotId of Object.keys(pending)) void send(kotId);
  }, [send]);

  useEffect(() => {
    flushTicks();
    const t = setInterval(flushTicks, RETRY_MS);
    return () => clearInterval(t);
  }, [flushTicks]);

  const sendTicks = useCallback(
    (kotId: string, items: Ticks) => {
      save({ ...pending, [kotId]: { at: Date.now(), items: { ...pending[kotId]?.items, ...items } } });
      void send(kotId);
    },
    [send]
  );

  return { sendTicks };
}
