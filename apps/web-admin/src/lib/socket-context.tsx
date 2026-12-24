"use client";

import React, { createContext, useContext, useEffect, useState, useRef, useCallback } from "react";
import { io, Socket } from "socket.io-client";
import { useToast } from "@/lib/toast";
import { apiFetch } from "@/lib/api-client";
import { getPersistedOutletId } from "@/lib/outlet-context";
import { useThrottled } from "@/lib/use-latest";

export interface SyncUpdateData {
  eventType: string;
  organizationId?: string;
  outletId?: string;
  payload: any;
  timestamp?: string;
}

interface SocketContextType {
  socket: Socket | null;
  isConnected: boolean;
  lastSyncEvent: SyncUpdateData | null;
  currentOutletId: string | null;
  setOutletId: (outletId: string | null) => void;
  subscribe: (eventType: string, callback: (data: SyncUpdateData) => void) => () => void;
}

const SocketContext = createContext<SocketContextType>({
  socket: null,
  isConnected: false,
  lastSyncEvent: null,
  currentOutletId: null,
  setOutletId: () => {},
  subscribe: () => () => {},
});

function getSocketServerUrl(): string {
  if (typeof window === "undefined") {
    return process.env.API_GATEWAY_URL || "http://localhost:3001";
  }

  // 1. Explicit socket URL
  const explicitSocketUrl = process.env.NEXT_PUBLIC_SOCKET_URL;
  if (explicitSocketUrl && explicitSocketUrl.trim() !== "") {
    return explicitSocketUrl.trim().replace(/\/+$/, "");
  }

  // 2. Derive from NEXT_PUBLIC_API_URL
  const envApiUrl = process.env.NEXT_PUBLIC_API_URL;
  if (envApiUrl && envApiUrl.trim() !== "") {
    return envApiUrl.trim().replace(/\/+$/, "").replace(/\/api\/v1\/?$/, "");
  }

  // 3. Fallback to localhost:3001
  return "http://localhost:3001";
}

/** Sent to listeners when the live connection is back: load again, updates were missed. */
export const RECONNECTED = "RECONNECTED";

interface OrderNews {
  kind: "ORDER_COMPLETED" | "ORDER_CREATED" | "ORDER_CANCELLED";
  number: string;
}

function orderToast({ kind, number }: OrderNews) {
  if (kind === "ORDER_COMPLETED")
    return { title: `Order #${number} Completed`, description: "Sync from POS received and processed successfully.", variant: "success" as const };
  if (kind === "ORDER_CREATED")
    return { title: `New Order Placed (#${number})`, description: "A new order was placed at the POS.", variant: "default" as const };
  return { title: `Order #${number} Cancelled`, description: "Order was cancelled at the POS.", variant: "error" as const };
}

function ordersToast(news: OrderNews[]) {
  const count = (kind: OrderNews["kind"]) => news.filter((n) => n.kind === kind).length;
  const parts = [
    [count("ORDER_CREATED"), "new"],
    [count("ORDER_COMPLETED"), "completed"],
    [count("ORDER_CANCELLED"), "cancelled"],
  ] as const;
  return {
    title: `${news.length} order updates`,
    description: parts.filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}`).join(", "),
    variant: count("ORDER_CANCELLED") > 0 ? ("warning" as const) : ("default" as const),
  };
}

export function SocketProvider({ children }: { children: React.ReactNode }) {
  const { toast } = useToast();
  // One pop-up for a rush of orders, not one per order
  const waitingOrders = useRef<OrderNews[]>([]);
  const announce = useThrottled(() => {
    const news = waitingOrders.current;
    waitingOrders.current = [];
    if (news.length === 1) return toast(orderToast(news[0]!));
    if (news.length > 1) toast(ordersToast(news));
  }, 4_000);
  const [socket, setSocket] = useState<Socket | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [lastSyncEvent, setLastSyncEvent] = useState<SyncUpdateData | null>(null);
  const [currentOutletId, setCurrentOutletId] = useState<string | null>(null);
  const organizationIdRef = useRef<string | null>(null);
  const listenersRef = useRef<Map<string, Set<(data: SyncUpdateData) => void>>>(new Map());

  // Initialize outlet and organization
  useEffect(() => {
    const savedOutlet = getPersistedOutletId();
    if (savedOutlet && savedOutlet !== "all") {
      setCurrentOutletId(savedOutlet);
    }

    const fetchUserProfile = async () => {
      try {
        const res = await apiFetch<{ organizationId: string; outletId?: string }>("/auth/me");
        if (res.success && res.data) {
          organizationIdRef.current = res.data.organizationId;
          if (!currentOutletId && res.data.outletId) {
            setCurrentOutletId(res.data.outletId);
          }
        }
      } catch (err) {
        console.warn("[Realtime Socket] Could not load user profile for socket room:", err);
      }
    };
    fetchUserProfile();
  }, []);

  // Initialize socket connection
  useEffect(() => {
    const serverUrl = getSocketServerUrl();
    console.log(`[Realtime Socket] Connecting to Cloud ERP Socket at ${serverUrl}`);

    const token = () => {
      const match = document.cookie.match(/(?:^|; )gusto_token=([^;]*)/);
      return match?.[1] ? decodeURIComponent(match[1]) : undefined;
    };
    const newSocket = io(serverUrl, {
      // The gateway only admits authenticated users to their own organization's rooms
      auth: (send) => send({ token: token() }),
      transports: ["websocket", "polling"],
      reconnection: true,
      reconnectionDelay: 2000,
      reconnectionDelayMax: 10000,
    });

    const notify = (eventType: string, data: SyncUpdateData) =>
      listenersRef.current.get(eventType)?.forEach((cb) => {
        try {
          cb(data);
        } catch (e) {
          console.error(`[Realtime Socket] Listener error for ${eventType}:`, e);
        }
      });

    let connectedBefore = false;
    newSocket.on("connect", () => {
      setIsConnected(true);
      // Whatever happened while the line was down was never announced
      if (connectedBefore) notify(RECONNECTED, { eventType: RECONNECTED, payload: {} });
      connectedBefore = true;

      // Join room for this organization / outlet
      const orgId = organizationIdRef.current || "00000000-0000-0000-0000-000000000001";
      const outletId = currentOutletId || undefined;
      newSocket.emit("join:store", {
        organizationId: orgId,
        outletId,
      });
    });

    let retry: ReturnType<typeof setTimeout> | undefined;
    newSocket.on("disconnect", (reason) => {
      // The server closed it (a restart or a new version): socket.io only
      // reconnects by itself after a network problem
      if (reason === "io server disconnect") retry = setTimeout(() => newSocket.connect(), 2000 + Math.random() * 3000);
      console.log(`[Realtime Socket] ⚠️ Disconnected: ${reason}`);
      setIsConnected(false);
    });

    newSocket.on("cloud:sync_update", (data: SyncUpdateData) => {
      setLastSyncEvent(data);

      const eventType = data?.eventType;
      if (eventType) notify(eventType, data);
      notify("*", data);

      if (eventType === "ORDER_COMPLETED" || eventType === "ORDER_CREATED" || eventType === "ORDER_CANCELLED") {
        const number = String(data.payload?.orderNumber || data.payload?.orderId?.slice(0, 8) || "");
        waitingOrders.current.push({ kind: eventType, number });
        announce();
      }
    });

    setSocket(newSocket);

    return () => {
      clearTimeout(retry);
      newSocket.disconnect();
    };
  }, []);

  // When currentOutletId changes, rejoin room
  useEffect(() => {
    if (socket?.connected && currentOutletId) {
      const orgId = organizationIdRef.current || "00000000-0000-0000-0000-000000000001";
      console.log(`[Realtime Socket] Re-joining store room: ${currentOutletId}`);
      socket.emit("join:store", {
        organizationId: orgId,
        outletId: currentOutletId,
      });
    }
  }, [currentOutletId, socket]);

  const setOutletId = useCallback((outletId: string | null) => {
    setCurrentOutletId(outletId);
  }, []);

  const subscribe = useCallback((eventType: string, callback: (data: SyncUpdateData) => void) => {
    if (!listenersRef.current.has(eventType)) {
      listenersRef.current.set(eventType, new Set());
    }
    listenersRef.current.get(eventType)?.add(callback);

    return () => {
      listenersRef.current.get(eventType)?.delete(callback);
    };
  }, []);

  return (
    <SocketContext.Provider
      value={{
        socket,
        isConnected,
        lastSyncEvent,
        currentOutletId,
        setOutletId,
        subscribe,
      }}
    >
      {children}
    </SocketContext.Provider>
  );
}

export function useRealtimeSocket() {
  return useContext(SocketContext);
}

/**
 * Hook to run a callback whenever specific real-time sync events arrive from POS / Cloud ERP
 */
export function useRealtimeEvent(
  events: string | string[],
  callback: (data: SyncUpdateData) => void
) {
  const { subscribe } = useRealtimeSocket();
  const callbackRef = useRef(callback);
  callbackRef.current = callback;

  // Callers pass inline array literals; key on the contents so we don't
  // unsubscribe/resubscribe on every render.
  const eventsKey = Array.isArray(events) ? events.join("|") : events;

  useEffect(() => {
    const eventList = eventsKey.split("|");
    const unsubscribes = eventList.map((ev) =>
      subscribe(ev, (data) => {
        callbackRef.current(data);
      })
    );

    return () => {
      unsubscribes.forEach((unsub) => unsub());
    };
  }, [eventsKey, subscribe]);
}
