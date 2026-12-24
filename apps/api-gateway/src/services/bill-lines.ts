/**
 * Gusto API Gateway — What each line of a saved bill comes to
 */

import { billedWithOldAddOnRule, calculateLineGross, calculateLineGrossOldRule } from "@gusto/core-logic";

/** The add-ons saved with an order line (JSON text). */
export function addOnsOf(json: string | null): { name: string; unitPrice: number; quantity: number }[] {
  let saved: unknown;
  try {
    saved = JSON.parse(json ?? "[]");
  } catch {
    saved = [];
  }
  return (Array.isArray(saved) ? saved : [])
    .filter((a) => a && typeof a === "object")
    .map((a) => ({ name: String(a.name ?? ""), unitPrice: Number(a.unitPrice ?? 0) || 0, quantity: Number(a.quantity ?? 1) || 0 }));
}

/** Value of each line before discount, by the add-on rule the bill was made with. */
export function lineGrossAmounts(order: { subtotal: unknown; items: { unitPrice: unknown; quantity: number; addOns: string | null }[] }): number[] {
  const lines = order.items.map((item) => ({ unitPrice: Number(item.unitPrice), quantity: item.quantity, addOns: addOnsOf(item.addOns) }));
  const rule = billedWithOldAddOnRule(lines, Number(order.subtotal)) ? calculateLineGrossOldRule : calculateLineGross;
  return lines.map((line) => rule(line));
}
