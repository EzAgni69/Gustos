"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "./api-client";

export interface CurrentUser {
  name: string;
  role: string;
  organizationId: string;
  /** The branch they work at; null = head office */
  outletId: string | null;
}

/**
 * Who is signed in, to hide what the server would refuse anyway.
 * `seesAllBranches`: owner or head office; everybody else has one branch.
 */
export function useCurrentUser() {
  const [user, setUser] = useState<CurrentUser | null>(null);
  useEffect(() => {
    let gone = false;
    apiFetch<CurrentUser>("/auth/me").then((res) => {
      if (!gone && res?.success && res.data) setUser(res.data);
    });
    return () => {
      gone = true;
    };
  }, []);
  const isOwner = user?.role === "OWNER" || user?.role === "SUPER_ADMIN";
  return { user, isOwner, seesAllBranches: isOwner || (!!user && !user.outletId) };
}
