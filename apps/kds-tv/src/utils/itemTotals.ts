/**
 * KDS-TV — Item totals
 *
 * How many of each dish are still to be cooked across all open tickets, so a
 * cook can make "Margherita × 7" in one go. Ticked-off portions and cancelled
 * dishes don't count. Sizes are counted apart.
 */

import type { KDSKot, KDSKotItem } from "../types";

export interface ItemTotal {
  key: string;
  name: string;
  variant: string | null;
  quantity: number;
}

/** The dish name without the size some menus repeat in it */
export function dishName(item: KDSKotItem): string {
  return item.variantName ? item.name.replace(`(${item.variantName})`, "").trim() : item.name;
}

export function getItemTotals(kots: KDSKot[]): ItemTotal[] {
  const totals = new Map<string, ItemTotal>();
  for (const kot of kots) {
    if (kot.status === "READY" || kot.status === "SERVED") continue;
    for (const item of kot.items) {
      if (item.cancelled) continue;
      const left = item.quantity - (item.readyQuantity ?? 0);
      if (left <= 0) continue;
      const name = dishName(item);
      const variant = item.variantName ?? null;
      const key = `${name}|${variant ?? ""}`.toLowerCase();
      const have = totals.get(key);
      if (have) have.quantity += left;
      else totals.set(key, { key, name, variant, quantity: left });
    }
  }
  return Array.from(totals.values()).sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name));
}
