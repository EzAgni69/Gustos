/**
 * KDS-TV — Cancelled food
 *
 * Cancelled dishes stay on screen, crossed out, until the cook confirms they
 * stopped. This screen remembers (across reloads) what was confirmed, and which
 * tickets it was showing, so a ticket cancelled while the screen was offline is
 * still announced but one it never showed is not.
 */

import type { KDSKot, KDSKotItem } from "../types";

const CONFIRMED_KEY = "gusto_kds_cancel_confirmed";
const OPEN_KEY = "gusto_kds_open_tickets";
/** Longer than the 12 hours of tickets the POS sends */
const KEEP_MS = 24 * 3600_000;

export const isFullyCancelled = (kot: Pick<KDSKot, "items">): boolean =>
  kot.items.length > 0 && kot.items.every((i) => i.cancelled);

export const withoutCancelled = <T extends KDSKot>(kot: T): T =>
  kot.items.some((i) => i.cancelled) ? { ...kot, items: kot.items.filter((i) => !i.cancelled) } : kot;

/** Stable identity of a line on a ticket */
export const itemKey = (kotId: string, item: KDSKotItem): string => item.orderItemId ?? `${kotId}:${item.name}`;

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage unavailable: only a reload forgets
  }
}

let confirmed: Record<string, number> | null = null;

function confirmedMap(): Record<string, number> {
  if (!confirmed) confirmed = read<Record<string, number>>(CONFIRMED_KEY, {});
  return confirmed;
}

export function confirmCancelled(keys: string[]): void {
  const now = Date.now();
  const next: Record<string, number> = {};
  for (const [key, at] of Object.entries(confirmedMap())) if (now - at < KEEP_MS) next[key] = at;
  for (const key of keys) next[key] = now;
  confirmed = next;
  write(CONFIRMED_KEY, next);
}

/** Drops cancelled lines the cook already confirmed on this screen. */
export function withoutConfirmed(kot: KDSKot): KDSKot {
  const seen = confirmedMap();
  return { ...kot, items: kot.items.filter((i) => !i.cancelled || !seen[itemKey(kot.kotId, i)]) };
}

export const loadOpenTickets = (): string[] => read<string[]>(OPEN_KEY, []);
export const saveOpenTickets = (ids: string[]): void => write(OPEN_KEY, ids);
