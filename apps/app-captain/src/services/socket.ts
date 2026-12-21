/**
 * Gusto Captain — Socket.IO Client
 *
 * Connects to the pos-local-server Socket.IO hub on the LAN.
 * Joins the "captains" room and relays real-time events to stores.
 */

import { io, Socket } from "socket.io-client";
import { SOCKET_EVENTS } from "../config/constants";
import { drainOfflineQueue } from "../lib/offlineQueue";
import { getAuthToken } from "./api";

let socket: Socket | null = null;
let drainTimer: ReturnType<typeof setInterval> | null = null;

/**
 * A request can time out while the socket stays connected, so a reconnect alone
 * is not enough to get the queue moving. Costs nothing while it is empty.
 */
const DRAIN_INTERVAL_MS = 5_000;

/** Payload of the app-local KOT_READY_FOR_PICKUP event. */
export interface KotReadyForPickup {
  kotId: string;
  orderId: string;
  orderNumber: string;
  kotNumber: string | null;
  tableName: string | null;
  waiterId: string | null;
  waiterName: string | null;
  orderMode: string | null;
}

type EventCallback = (data: unknown) => void;
const listeners = new Map<string, Set<EventCallback>>();

/**
 * Connect to the POS server.
 */
export function connectSocket(serverUrl: string, userId?: string | null): void {
  // Also when not connected: the old one would keep trying in the background
  disconnectSocket();

  const url = serverUrl.startsWith("http")
    ? serverUrl
    : `http://${serverUrl}`;

  const drain = () => {
    drainOfflineQueue(url, { userId, token: getAuthToken() }).catch(err => {
      console.error("[Socket.IO] Error draining offline queue:", err);
    });
  };
  drainTimer = setInterval(drain, DRAIN_INTERVAL_MS);

  socket = io(url, {
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
    timeout: 10000,
  });

  socket.on("connect", () => {
    console.log("[Socket.IO] Connected to POS server");
    // Join captains channel
    socket?.emit(SOCKET_EVENTS.JOIN_CAPTAIN);
    
    // Drain offline queue on connect/reconnect
    drain();
  });

  socket.on("disconnect", (reason) => {
    console.log(`[Socket.IO] Disconnected: ${reason}`);
  });

  socket.on("connect_error", (error) => {
    console.log(`[Socket.IO] Connection error: ${error.message}`);
  });

  // ─── Relay server events to registered listeners ───

  socket.on(SOCKET_EVENTS.TABLE_STATUS_CHANGED, (data) => {
    emit(SOCKET_EVENTS.TABLE_STATUS_CHANGED, data);
  });

  socket.on(SOCKET_EVENTS.ORDER_UPDATED, (data) => {
    emit(SOCKET_EVENTS.ORDER_UPDATED, data);
  });

  socket.on(SOCKET_EVENTS.KOT_STATUS_UPDATE, (data) => {
    emit(SOCKET_EVENTS.KOT_STATUS_UPDATE, data);

    // Kitchen bumped a ticket to READY → food is waiting at the pass.
    // Re-emitted as its own event so the pickup alert doesn't have to know
    // about every other KOT status transition.
    const update = data as (Partial<KotReadyForPickup> & { status?: string }) | null;
    if (update?.status === "READY" && update.kotId && update.orderId) {
      emit(SOCKET_EVENTS.KOT_READY_FOR_PICKUP, {
        kotId: update.kotId,
        orderId: update.orderId,
        orderNumber: update.orderNumber ?? "",
        kotNumber: update.kotNumber ?? null,
        tableName: update.tableName ?? null,
        waiterId: update.waiterId ?? null,
        waiterName: update.waiterName ?? null,
        orderMode: update.orderMode ?? null,
      } satisfies KotReadyForPickup);
    }
  });

  socket.on(SOCKET_EVENTS.KOT_RUSH, (data) => {
    emit(SOCKET_EVENTS.KOT_RUSH, data);
  });

  socket.on(SOCKET_EVENTS.KOT_NEW, (data) => {
    emit(SOCKET_EVENTS.KOT_NEW, data);
  });

  socket.on(SOCKET_EVENTS.SYNC_USERS_UPDATED, (data) => {
    emit(SOCKET_EVENTS.SYNC_USERS_UPDATED, data);
  });

  socket.on(SOCKET_EVENTS.SYNC_MENU_UPDATED, (data) => {
    emit(SOCKET_EVENTS.SYNC_MENU_UPDATED, data);
  });

  socket.on(SOCKET_EVENTS.SYNC_TABLES_UPDATED, (data) => {
    emit(SOCKET_EVENTS.SYNC_TABLES_UPDATED, data);
  });

  socket.on(SOCKET_EVENTS.EXPO_ORDER_READY, (data) => {
    emit(SOCKET_EVENTS.EXPO_ORDER_READY, data);
  });
}

/**
 * Disconnect from the POS server.
 */
export function disconnectSocket(): void {
  if (drainTimer) clearInterval(drainTimer);
  drainTimer = null;
  socket?.disconnect();
  socket = null;
}

/**
 * Check if socket is connected.
 */
export function isSocketConnected(): boolean {
  return socket?.connected ?? false;
}

/**
 * Get the raw socket instance (for advanced use).
 */
export function getSocket(): Socket | null {
  return socket;
}

// ─── Simple Event Bus for Store Subscriptions ───

function emit(event: string, data: unknown): void {
  const callbacks = listeners.get(event);
  if (callbacks) {
    for (const cb of callbacks) {
      try {
        cb(data);
      } catch (err) {
        console.error(`[Socket] Error in listener for ${event}:`, err);
      }
    }
  }
}

/**
 * Subscribe to a socket event. Returns an unsubscribe function.
 */
export function onSocketEvent(
  event: string,
  callback: EventCallback
): () => void {
  if (!listeners.has(event)) {
    listeners.set(event, new Set());
  }
  listeners.get(event)!.add(callback);

  return () => {
    listeners.get(event)?.delete(callback);
  };
}
