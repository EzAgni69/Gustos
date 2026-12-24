import { zodResolver } from "@hookform/resolvers/zod";
import type { FieldErrors, FieldValues, Resolver } from "react-hook-form";
import { z, type ZodTypeAny } from "zod";

/**
 * An empty input holds "" (or NaN for a number), which an "optional" rule
 * refuses: "" is not an e-mail address. Left blank means "not given".
 */
function withoutBlanks(values: unknown): unknown {
  if (!values || typeof values !== "object") return values;
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      (typeof value === "string" && value.trim() === "") || Number.isNaN(value) ? undefined : value,
    ])
  );
}

/** zodResolver for forms people fill in: fields left blank count as not given. */
export function formResolver<T extends FieldValues>(schema: ZodTypeAny): Resolver<T> {
  return zodResolver(z.preprocess(withoutBlanks, schema) as never) as unknown as Resolver<T>;
}

const sentence = (field: string) => {
  const words = field.replace(/Id$/, "").replace(/([A-Z])/g, " $1").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** What is wrong with a form, for a message: a refused save must never look like nothing happened. */
export function formProblem(errors: FieldErrors): string {
  for (const [field, error] of Object.entries(errors)) {
    if (!error) continue;
    const message = typeof error.message === "string" ? error.message : "";
    if (!message || message === "Required") return `${sentence(field)}: please fill this in.`;
    return `${sentence(field)}: ${message}`;
  }
  return "Check the fields and try again.";
}
