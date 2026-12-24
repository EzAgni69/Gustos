"use client";

import { useCallback, useEffect, useState } from "react";
import type { Outlet } from "@gusto/api-contracts";
import { apiFetch } from "./api-client";
import { getPersistedOutletId, setPersistedOutletId } from "./outlet-context";

/** The branches this user may see and the one a page is showing, remembered across pages. */
export function useBranch() {
  const [outlets, setOutlets] = useState<Outlet[]>([]);
  const [outletId, setOutletId] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let gone = false;
    apiFetch<Outlet[]>("/outlets").then((res) => {
      if (gone) return;
      if (!res.success || !res.data) return setError(res.message || "Failed to load outlets.");
      if (res.data.length === 0) return setError("Create an outlet first.");
      setOutlets(res.data);
      const saved = getPersistedOutletId();
      const pick = res.data.find((o) => o.id === saved) ?? res.data.find((o) => o.isActive) ?? res.data[0]!;
      setOutletId(pick.id);
    });
    return () => {
      gone = true;
    };
  }, []);

  const selectOutlet = useCallback((id: string) => {
    setOutletId(id);
    setPersistedOutletId(id);
  }, []);

  return { outlets, outletId, selectOutlet, error };
}
