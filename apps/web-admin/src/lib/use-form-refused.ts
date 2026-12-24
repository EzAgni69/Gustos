"use client";

import { useCallback } from "react";
import type { FieldErrors } from "react-hook-form";
import { formProblem } from "./form";
import { useToast } from "./toast";

/** Second argument of handleSubmit: says which field stops the save, also when the form has no room for it. */
export function useFormRefused() {
  const { toast } = useToast();
  return useCallback(
    (errors: FieldErrors) => toast({ title: "Not saved", description: formProblem(errors), variant: "error" }),
    [toast]
  );
}
