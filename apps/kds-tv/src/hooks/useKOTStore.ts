/**
 * KDS-TV — KOT State Management
 *
 * useReducer-based store for managing the array of active KOTs.
 * Provides actions: HYDRATE, ADD_KOT, REMOVE_KOT, UPDATE_STATUS,
 * COMPLETE_KOT (move to history), RECALL_KOT (restore from history).
 * KOTs are always sorted by createdAt ascending (oldest first).
 *
 * Also provides Hold & Fire status computation for multi-course pacing.
 */

import { useReducer, useCallback, useEffect, useMemo, useRef } from "react";
import type {
  KDSKot,
  KDSKotItem,
  KotNewPayload,
  KotListItem,
  KotListLine,
  CompletedKot,
  KotModificationPayload,
  OrderMode,
} from "../types";
import { getItemStationId } from "../types";
import { withPendingTicks } from "./useTickSync";
import { computeHoldStatusMap } from "../utils/courses";
import {
  confirmCancelled,
  isFullyCancelled,
  itemKey,
  loadOpenTickets,
  saveOpenTickets,
  withoutCancelled,
  withoutConfirmed,
} from "../utils/cancelled";

const MAX_COMPLETED_KOTS = 50;

// ─── State ───

interface KOTState {
  kots: KDSKot[];
  completedKots: CompletedKot[];
}

// ─── Actions ───

type KOTAction =
  | { type: "HYDRATE"; kots: KDSKot[]; cancelled: KDSKot[] | null; known: string[] }
  | { type: "ADD_KOT"; kot: KDSKot }
  | { type: "REMOVE_KOT"; kotId: string }
  | { type: "CANCEL_KOT"; kotId: string; reason?: string }
  | { type: "SET_TICKS"; kotId: string; items: Record<string, number> }
  | { type: "DISMISS_CANCELLED"; kotId: string; keys: string[] }
  | { type: "RUSH_KOT"; kotId: string }
  | { type: "SET_ORDER_MODE"; orderId: string; oldMode: OrderMode; newMode: OrderMode }
  | { type: "MODIFY_KOT"; kotId: string; modifications: KotModificationPayload["modifications"] }
  | { type: "UPDATE_STATUS"; kotId: string; status: KDSKot["status"] }
  | { type: "COMPLETE_KOT"; kotId: string }
  | { type: "RECALL_KOT"; kotId: string; stationId?: string }
  | { type: "SET_READY_STATIONS"; kotId: string; readyStations: string[] }
  | { type: "STATION_COMPLETE"; kotId: string; stationId: string };

// ─── Reducer ───

export function kotReducer(state: KOTState, action: KOTAction): KOTState {
  switch (action.type) {
    case "HYDRATE": {
      // Cancelled tickets this screen was showing stay up until confirmed.
      // null: the POS could not say, so keep the ones already on screen.
      const known = new Set([...state.kots.map((k) => k.kotId), ...action.known]);
      const cancelled = action.cancelled
        ? action.cancelled.filter((k) => known.has(k.kotId))
        : state.kots.filter(isFullyCancelled);
      const doneBefore = new Map(state.kots.map((k) => [k.kotId, k.readyStations]));
      const incoming = [
        ...action.kots,
        ...cancelled.map((k) => ({ ...k, readyStations: doneBefore.get(k.kotId) ?? k.readyStations })),
      ];
      // Deduplicate by kotId — hydration can receive overlapping data
      const seen = new Set<string>();
      const uniqueKots = incoming.filter((k) => {
        if (seen.has(k.kotId)) return false;
        seen.add(k.kotId);
        return true;
      });
      // Server doesn't track "mode changed after firing" — keep that marker
      const prevMode = new Map(state.kots.map((k) => [k.kotId, k.previousOrderMode]));
      const merged = uniqueKots.map((k) =>
        prevMode.get(k.kotId) ? { ...k, previousOrderMode: prevMode.get(k.kotId) } : k
      );
      return { ...state, kots: sortByCreatedAt(merged) };
    }

    case "ADD_KOT": {
      // Deduplicate — if KOT already exists, skip
      if (state.kots.some((k) => k.kotId === action.kot.kotId)) return state;
      return { ...state, kots: sortByCreatedAt([...state.kots, action.kot]) };
    }

    case "CANCEL_KOT": {
      const kot = state.kots.find((k) => k.kotId === action.kotId);
      if (!kot) return state;
      // Already cooked: nothing left to stop
      if (kot.status === "READY" || kot.status === "SERVED") {
        return { ...state, kots: state.kots.filter((k) => k !== kot) };
      }
      const cancelled: KDSKot = {
        ...kot,
        cancelReason: action.reason,
        items: kot.items.map((i) => (i.cancelled ? i : { ...i, cancelled: true, cancelReason: action.reason })),
      };
      return { ...state, kots: sortByCreatedAt(state.kots.map((k) => (k === kot ? cancelled : k))) };
    }

    case "REMOVE_KOT":
      return { ...state, kots: state.kots.filter((k) => k.kotId !== action.kotId) };

    case "SET_ORDER_MODE": {
      const patch = (k: KDSKot): KDSKot =>
        k.orderId !== action.orderId
          ? k
          : {
              ...k,
              orderMode: action.newMode,
              platform: action.newMode === "ONLINE" ? k.platform : null,
              // Old table no longer applies once it leaves dine-in
              tableName: action.newMode === "DINE_IN" ? k.tableName : undefined,
              previousOrderMode: action.oldMode === action.newMode ? k.previousOrderMode : action.oldMode,
            };
      return {
        kots: state.kots.map(patch),
        completedKots: state.completedKots.map((k) => ({ ...patch(k), completedAt: k.completedAt })),
      };
    }

    case "RUSH_KOT":
      return {
        ...state,
        kots: sortByCreatedAt(
          state.kots.map((k) => (k.kotId === action.kotId ? { ...k, isRush: true } : k))
        ),
      };

    case "MODIFY_KOT":
      return {
        ...state,
        kots: sortByCreatedAt(
          state.kots.map((k) => {
            const mods = action.modifications.filter((m) => (m.kotId ?? action.kotId) === k.kotId);
            if (mods.length === 0) return k;
            return {
              ...k,
              items: k.items.map((item) =>
                mods
                  .filter((m) =>
                    m.orderItemId && item.orderItemId ? m.orderItemId === item.orderItemId : m.itemName === item.name
                  )
                  .reduce(applyModification, item)
              ),
            };
          })
        ),
      };

    case "SET_TICKS":
      return {
        ...state,
        kots: state.kots.map((k) =>
          k.kotId !== action.kotId
            ? k
            : {
                ...k,
                items: k.items.map((i) => {
                  const n = i.orderItemId ? action.items[i.orderItemId] : undefined;
                  return n === undefined ? i : { ...i, readyQuantity: n };
                }),
              }
        ),
      };

    case "DISMISS_CANCELLED":
      return {
        ...state,
        kots: state.kots
          .map((k) =>
            k.kotId === action.kotId
              ? { ...k, items: k.items.filter((i) => !i.cancelled || !action.keys.includes(itemKey(k.kotId, i))) }
              : k
          )
          .filter((k) => k.items.length > 0),
      };

    case "UPDATE_STATUS":
      return {
        ...state,
        kots: state.kots.map((k) =>
          k.kotId === action.kotId ? { ...k, status: action.status } : k
        ),
      };

    case "COMPLETE_KOT": {
      const kot = state.kots.find((k) => k.kotId === action.kotId);
      if (!kot) return state;

      const completedKot: CompletedKot = {
        ...withoutCancelled(kot),
        completedAt: new Date().toISOString(),
      };

      // Finished via a station bump on this screen → that entry is already in history
      if (state.completedKots.some((k) => k.kotId === action.kotId && k.stationId)) {
        return { ...state, kots: state.kots.filter((k) => k.kotId !== action.kotId) };
      }

      // Remove from active, add to completed (ring buffer, newest first)
      const updatedCompleted = [completedKot, ...state.completedKots].slice(
        0,
        MAX_COMPLETED_KOTS
      );

      return {
        kots: state.kots.filter((k) => k.kotId !== action.kotId),
        completedKots: updatedCompleted,
      };
    }

    case "SET_READY_STATIONS":
      return {
        ...state,
        kots: state.kots.map((k) =>
          k.kotId === action.kotId ? { ...k, readyStations: action.readyStations } : k
        ),
      };

    case "STATION_COMPLETE": {
      // One station finished its part: hide it from that station, log it in history
      const kot = state.kots.find((k) => k.kotId === action.kotId);
      if (!kot) return state;
      const readyStations = Array.from(new Set([...(kot.readyStations ?? []), action.stationId]));
      const pinned = kot.station?.toLowerCase() === action.stationId;
      const entry: CompletedKot = {
        ...kot,
        // History shows only what this station made
        items: withoutCancelled(kot).items.filter((i) => pinned || getItemStationId(i) === action.stationId),
        readyStations,
        stationId: action.stationId,
        completedAt: new Date().toISOString(),
      };
      return {
        kots: state.kots.map((k) =>
          k.kotId === action.kotId
            ? { ...k, readyStations, items: tickItems(k, action.stationId, (i) => i.quantity) }
            : k
        ),
        completedKots: [
          entry,
          ...state.completedKots.filter(
            (k) => !(k.kotId === action.kotId && k.stationId === action.stationId)
          ),
        ].slice(0, MAX_COMPLETED_KOTS),
      };
    }

    case "RECALL_KOT": {
      const completedKot = state.completedKots.find(
        (k) => k.kotId === action.kotId && (k.stationId ?? undefined) === action.stationId
      );
      if (!completedKot) return state;

      if (action.stationId) {
        // Station-level recall: only that station's part goes back on the line
        const stationId = action.stationId;
        const remainingHistory = state.completedKots.filter((k) => k !== completedKot);
        const live = state.kots.find((k) => k.kotId === action.kotId);
        const { completedAt: _c, stationId: _s, ...restored } = completedKot;
        const base = live ?? { ...restored, status: "IN_PROGRESS" as const };
        const updated: KDSKot = {
          ...base,
          items: tickItems(base, stationId, () => 0),
          status: base.status === "READY" || base.status === "SERVED" ? "IN_PROGRESS" : base.status,
          readyStations: (base.readyStations ?? []).filter((s) => s !== stationId),
        };
        return {
          kots: sortByCreatedAt([...state.kots.filter((k) => k.kotId !== action.kotId), updated]),
          completedKots: remainingHistory,
        };
      }

      // Restore to active with IN_PROGRESS status
      const { completedAt: _, ...restoredKot } = completedKot;
      // Whole ticket back on the line — server clears per-station marks too
      const kot: KDSKot = { ...restoredKot, status: "IN_PROGRESS", readyStations: [], items: tickItems(restoredKot, null, () => 0) };

      return {
        kots: sortByCreatedAt([...state.kots, kot]),
        completedKots: state.completedKots.filter(
          (k) => k.kotId !== action.kotId
        ),
      };
    }

    default:
      return state;
  }
}

/** Sets the portions done on a station's lines (null: the whole ticket) */
function tickItems(kot: KDSKot, stationId: string | null, done: (item: KDSKotItem) => number): KDSKotItem[] {
  const all = !stationId || kot.station?.toLowerCase() === stationId;
  return kot.items.map((i) => (all || getItemStationId(i) === stationId ? { ...i, readyQuantity: done(i) } : i));
}

type Modification = KotModificationPayload["modifications"][number];

/** Shows a change on the line at once; the POS list that follows is the truth. */
function applyModification(item: KDSKotItem, mod: Modification): KDSKotItem {
  if (mod.changeType === "QUANTITY_CHANGE") {
    if (mod.newValue?.startsWith("CANCELLED")) {
      const reason = /^CANCELLED \((.*)\)$/.exec(mod.newValue)?.[1];
      return { ...item, cancelled: true, cancelReason: reason ?? null };
    }
    const parsed = parseInt(mod.newValue || "", 10);
    const quantity = !isNaN(parsed) && parsed > 0 ? parsed : item.quantity;
    return {
      ...item,
      quantity,
      notes: mod.newValue ? `[QUANTITY_CHANGE] ${mod.oldValue ?? item.quantity} → ${mod.newValue}` : item.notes,
    };
  }
  if (mod.changeType === "NOTE_CHANGE") return { ...item, notes: mod.newValue || item.notes };
  return item;
}

/** Cancelled tickets first (stop cooking), then rush, then oldest first. */
function sortByCreatedAt(kots: KDSKot[]): KDSKot[] {
  return [...kots].sort(
    (a, b) =>
      Number(isFullyCancelled(b)) - Number(isFullyCancelled(a)) ||
      Number(!!b.isRush) - Number(!!a.isRush) ||
      new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  );
}

// ─── Converters ───

/** Convert a `kot:new` socket payload into a KDSKot */
export function payloadToKDSKot(payload: KotNewPayload): KDSKot {
  return {
    kotId: payload.kotId,
    kotNumber: payload.kotNumber,
    orderId: payload.orderId,
    orderNumber: payload.orderNumber,
    tableName: payload.tableName,
    waiterName: payload.waiterName,
    station: payload.station,
    items: payload.items,
    status: "PENDING",
    createdAt: payload.createdAt,
    orderMode: payload.orderMode,
    platform: payload.platform ?? null,
  };
}

function lineToKDSItem(i: KotListLine): KDSKotItem {
  return {
    orderItemId: i.orderItemId,
    name: i.menuItemName,
    quantity: i.quantity,
    readyQuantity: i.readyQuantity ?? 0,
    modifiers: i.modifiers ?? [],
    notes: i.notes,
    categoryId: i.categoryId,
    variantName: i.variantName,
  };
}

/** Convert a REST list item into a KDSKot */
export function listItemToKDSKot(item: KotListItem): KDSKot {
  return {
    kotId: item.id,
    kotNumber: item.kotNumber,
    orderId: item.orderId,
    orderNumber: item.orderNumber ?? "",
    tableName: item.tableName,
    waiterName: item.waiterName,
    cancelReason: item.cancelReason,
    station: item.station,
    items: [
      ...item.items.map(lineToKDSItem),
      ...(item.cancelledItems ?? []).map((i) => ({
        ...lineToKDSItem(i),
        notes: null,
        cancelled: true,
        cancelReason: i.cancelReason,
      })),
    ],
    status: item.status,
    createdAt: item.createdAt,
    isRush: !!item.isRush,
    readyStations: item.readyStations ?? [],
    orderMode: item.orderMode,
    platform: item.platform ?? null,
  };
}

// ─── Hook ───

export function useKOTStore() {
  const [state, dispatch] = useReducer(kotReducer, {
    kots: [],
    completedKots: [],
  });

  // Tickets on this screen before a reload; needed until the first list arrives
  const openBeforeRef = useRef<string[] | null>(null);
  if (openBeforeRef.current === null) openBeforeRef.current = loadOpenTickets();
  const hydratedRef = useRef(false);

  const hydrate = useCallback((kots: KDSKot[], cancelled: KDSKot[] | null) => {
    dispatch({
      type: "HYDRATE",
      kots: kots.map(withoutConfirmed).map(withPendingTicks),
      cancelled: cancelled?.map(withoutConfirmed).filter((k) => k.items.length > 0) ?? null,
      known: hydratedRef.current ? [] : openBeforeRef.current ?? [],
    });
    // Until the POS answered about cancelled tickets, keep the old list to ask with
    if (cancelled) hydratedRef.current = true;
  }, []);

  useEffect(() => {
    if (!hydratedRef.current) return;
    saveOpenTickets(state.kots.filter((k) => k.status !== "READY" && k.status !== "SERVED").map((k) => k.kotId));
  }, [state.kots]);

  const setTicks = useCallback((kotId: string, items: Record<string, number>) => {
    dispatch({ type: "SET_TICKS", kotId, items });
  }, []);

  /** The cook saw the cancellation: take those lines off this screen for good. */
  const dismissCancelled = useCallback((kotId: string, items: KDSKotItem[]) => {
    const keys = items.filter((i) => i.cancelled).map((i) => itemKey(kotId, i));
    confirmCancelled(keys);
    dispatch({ type: "DISMISS_CANCELLED", kotId, keys });
  }, []);

  const addKOT = useCallback((kot: KDSKot) => {
    dispatch({ type: "ADD_KOT", kot });
  }, []);

  const removeKOT = useCallback((kotId: string) => {
    dispatch({ type: "REMOVE_KOT", kotId });
  }, []);

  const cancelKOT = useCallback((kotId: string, reason?: string) => {
    dispatch({ type: "CANCEL_KOT", kotId, reason });
  }, []);

  const setOrderMode = useCallback((orderId: string, oldMode: OrderMode, newMode: OrderMode) => {
    dispatch({ type: "SET_ORDER_MODE", orderId, oldMode, newMode });
  }, []);

  const rushKOT = useCallback((kotId: string) => {
    dispatch({ type: "RUSH_KOT", kotId });
  }, []);

  const modifyKOT = useCallback(
    (kotId: string, modifications: KotModificationPayload["modifications"]) => {
      dispatch({ type: "MODIFY_KOT", kotId, modifications });
    },
    []
  );

  const updateStatus = useCallback(
    (kotId: string, status: KDSKot["status"]) => {
      dispatch({ type: "UPDATE_STATUS", kotId, status });
    },
    []
  );

  const completeKOT = useCallback((kotId: string) => {
    dispatch({ type: "COMPLETE_KOT", kotId });
  }, []);

  const recallKOT = useCallback((kotId: string, stationId?: string) => {
    dispatch({ type: "RECALL_KOT", kotId, stationId });
  }, []);

  const setReadyStations = useCallback((kotId: string, readyStations: string[]) => {
    dispatch({ type: "SET_READY_STATIONS", kotId, readyStations });
  }, []);

  const completeStation = useCallback((kotId: string, stationId: string) => {
    dispatch({ type: "STATION_COMPLETE", kotId, stationId });
  }, []);

  // Active KOTs = not READY or SERVED
  const activeKots = state.kots.filter(
    (k) => k.status !== "READY" && k.status !== "SERVED"
  );

  // Unique stations from all KOTs
  const stations = Array.from(
    new Set(state.kots.map((k) => k.station).filter(Boolean) as string[])
  );

  // Compute hold status map for all active KOTs
  const holdStatusMap = useMemo(
    () => computeHoldStatusMap(state.kots, state.completedKots),
    [state.kots, state.completedKots]
  );

  return {
    kots: state.kots,
    activeKots,
    completedKots: state.completedKots,
    stations,
    holdStatusMap,
    hydrate,
    addKOT,
    removeKOT,
    cancelKOT,
    dismissCancelled,
    setTicks,
    rushKOT,
    setOrderMode,
    modifyKOT,
    updateStatus,
    completeKOT,
    recallKOT,
    setReadyStations,
    completeStation,
  };
}
