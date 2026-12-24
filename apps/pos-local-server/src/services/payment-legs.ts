import { roundCurrency, type PaymentSplitInput } from "@gusto/core-logic";

const SPLIT_LEG_MODES = ["CASH", "CARD", "UPI", "ONLINE", "OTHER"];

export function cleanSubMethod(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().toUpperCase().slice(0, 40) : null;
}

/** The parts of a split payment, spelled the way the cash drawer figures expect. */
export function cleanSplitLegs(legs: unknown): PaymentSplitInput[] {
  if (!Array.isArray(legs) || legs.length === 0) {
    throw new Error("Split payment requires paymentSplits to be provided");
  }
  return (legs as Array<Partial<PaymentSplitInput> | null>).map((leg, i) => {
    const mode = String(leg?.mode ?? "").toUpperCase();
    if (!SPLIT_LEG_MODES.includes(mode)) {
      throw new Error(`Payment leg ${i + 1} has an invalid mode: ${String(leg?.mode)}`);
    }
    const sub = cleanSubMethod(leg?.subMethod);
    const reference = typeof leg?.reference === "string" && leg.reference.trim() ? leg.reference.trim().slice(0, 80) : undefined;
    return {
      mode,
      ...(sub ? { subMethod: sub } : {}),
      amount: roundCurrency(Number(leg?.amount)),
      ...(reference ? { reference } : {}),
    } as PaymentSplitInput;
  });
}
