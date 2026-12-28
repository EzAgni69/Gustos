/**
 * KDS-TV — Dishes on the menu and whether they are sold out
 *
 * `refreshKey` changes whenever the menu may have changed (POS, ERP, another
 * kitchen screen) or the connection came back.
 */

import { useCallback, useEffect, useRef, useState } from "react";

export interface Dish {
  id: string;
  name: string;
  categoryId: string;
  categoryName: string;
  isAvailable: boolean;
}

/** null when it worked, otherwise what to tell the cook */
export type DishResult = string | null;

export function useDishes(serverUrl: string, refreshKey: number) {
  const [dishes, setDishes] = useState<Dish[]>([]);
  // Only the newest answer counts: an older one may predate a change
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    const mine = ++requestRef.current;
    try {
      const res = await fetch(`${serverUrl}/api/menu/kitchen`);
      const json = (await res.json()) as { success: boolean; data?: Dish[] };
      if (mine === requestRef.current && json.success && json.data) setDishes(json.data);
    } catch {
      // POS unreachable: loaded again on reconnect
    }
  }, [serverUrl]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const change = useCallback(
    async (id: string, action: "sold-out" | "back-on-sale", body: object): Promise<DishResult> => {
      try {
        const res = await fetch(`${serverUrl}/api/menu/items/${id}/${action}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          const json = (await res.json().catch(() => null)) as { message?: string } | null;
          return json?.message ?? "That didn't work. Try again.";
        }
        setDishes((all) => all.map((d) => (d.id === id ? { ...d, isAvailable: action === "back-on-sale" } : d)));
        void load();
        return null;
      } catch {
        return "The POS can't be reached. Nothing was changed.";
      }
    },
    [serverUrl, load]
  );

  const markSoldOut = useCallback((id: string) => change(id, "sold-out", {}), [change]);
  const putBackOnSale = useCallback((id: string, pin: string) => change(id, "back-on-sale", { pin }), [change]);

  return { dishes, markSoldOut, putBackOnSale };
}
