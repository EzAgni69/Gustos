/**
 * Gusto API Gateway — Realtime (Socket.IO) hub
 *
 * Two kinds of clients connect:
 *
 *  - ERP users (web-admin) authenticate with their JWT and may only listen to
 *    their own organization's rooms.
 *  - Outlet POS servers authenticate with the POS API key and may only join
 *    and publish for their own outlet.
 *
 * A connection that presents neither is refused. Room membership is always
 * derived from the verified identity, never from what the client asks for.
 */

import type { Server, Socket } from "socket.io";
import { Redis } from "ioredis";
import { zomatoWebhookOrderSchema } from "@gusto/api-contracts";
import { eq, and, gte } from "drizzle-orm";
import { db } from "../db/index.js";
import * as cloudSchema from "@gusto/db-schema/cloud";
import { queued, webhookQueue } from "../config/queue.js";
import { checkPosApiKey, resolveOutletContext, isUuid } from "../utils/pos-auth.js";
import type { JWTPayload } from "../plugins/auth.js";

const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

type SocketIdentity =
  /** branchOutletId is set for a branch user: they only ever hear that branch */
  | { kind: "user"; organizationId: string; userId: string; outletId: string | null; branchOutletId: string | null }
  | { kind: "pos"; organizationId: string; outletId: string };

const TABLE_STATUSES = ["AVAILABLE", "OCCUPIED", "RESERVED", "CLEANING"] as const;
type TableStatus = (typeof TABLE_STATUSES)[number];

let subClient: Redis | null = null;
let server: Server | null = null;

/** Who this user is right now, or null when they may not listen (any more). */
async function loadIdentity(userId: string): Promise<Extract<SocketIdentity, { kind: "user" }> | null> {
  const user = await db.query.users.findFirst({
    where: eq(cloudSchema.users.id, userId),
    columns: { id: true, isActive: true, organizationId: true, outletId: true, role: true },
  });
  if (!user || !user.isActive) return null;
  return {
    kind: "user",
    organizationId: user.organizationId,
    userId: user.id,
    outletId: user.outletId,
    branchOutletId: user.role === "OWNER" || user.role === "SUPER_ADMIN" ? null : user.outletId,
  };
}

/** Owners / head office hear the whole organization; a POS or a branch user only their own branch. */
function homeRoom(identity: SocketIdentity): string {
  const outletId = identity.kind === "pos" ? identity.outletId : identity.branchOutletId;
  return outletId ? `store:${identity.organizationId}:${outletId}` : `org:${identity.organizationId}`;
}

/** After a user was moved, promoted or deactivated: put their open connections in the right room, or close them. */
export async function refreshUserSockets(userId: string): Promise<void> {
  const mine = [...(server?.sockets.sockets.values() ?? [])].filter(
    (s) => s.data.identity?.kind === "user" && s.data.identity.userId === userId
  );
  if (mine.length === 0) return;
  const identity = await loadIdentity(userId).catch(() => null);
  for (const socket of mine) {
    if (!identity) {
      socket.disconnect(true);
      continue;
    }
    socket.data.identity = identity;
    for (const room of socket.rooms) if (room !== socket.id) socket.leave(room);
    socket.join(homeRoom(identity));
  }
}

/** A till's key was issued or withdrawn: its open connections must show a valid key again. */
export function reconnectTills(outletId: string): void {
  for (const socket of server?.sockets.sockets.values() ?? []) {
    const identity = socket.data.identity as SocketIdentity | undefined;
    if (identity?.kind === "pos" && identity.outletId === outletId.toLowerCase()) socket.conn.close();
  }
}

/** Save a table's status as told by its till. Returns what to show in the ERP, or null when there is nothing to show. */
async function saveTableStatus(outletId: string, payload: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const { diningTables } = cloudSchema;
  const status = String(payload.status ?? "").toUpperCase() as TableStatus;
  if (!TABLE_STATUSES.includes(status)) return null;
  const { tableId, tableName } = payload;
  const columns = { id: true, name: true } as const;
  let table = isUuid(tableId)
    ? await db.query.diningTables.findFirst({ where: and(eq(diningTables.id, tableId), eq(diningTables.outletId, outletId)), columns })
    : undefined;
  if (!table && typeof tableName === "string" && tableName) {
    table = await db.query.diningTables.findFirst({
      where: and(eq(diningTables.outletId, outletId), eq(diningTables.name, tableName.replaceAll("\u0000", ""))),
      columns,
    });
  }
  if (!table) return null;
  await db.update(diningTables).set({ status }).where(eq(diningTables.id, table.id));
  return { tableId: table.id, tableName: table.name, status };
}

/** The worker rejects an online order nobody answered within two minutes. */
const ANSWER_WITHIN_MS = 2 * 60_000;

/**
 * Online orders reach a till only over this connection. One that came in while
 * the till was away is sent again as soon as it is back; the till knows the
 * ones it already has.
 */
async function resendOnlineOrders(outletId: string, connection: string): Promise<void> {
  const { onlineOrders } = cloudSchema;
  const missed = await db.query.onlineOrders.findMany({
    where: and(
      eq(onlineOrders.outletId, outletId),
      eq(onlineOrders.provider, "ZOMATO"),
      eq(onlineOrders.status, "RECEIVED"),
      gte(onlineOrders.receivedAt, new Date(Date.now() - ANSWER_WITHIN_MS))
    ),
    columns: { id: true, organizationId: true, rawWebhookPayload: true },
    limit: 100,
  });
  for (const order of missed) {
    const parsed = zomatoWebhookOrderSchema.safeParse(JSON.parse(order.rawWebhookPayload ?? "null"));
    if (!parsed.success) continue;
    await queued(
      webhookQueue.add(
        "process-zomato-webhook",
        { onlineOrderId: order.id, organizationId: order.organizationId, outletId, payload: parsed.data },
        { jobId: `zomato-${order.id}-${connection}` }
      )
    );
  }
}

export function initCloudSocket(io: Server, verifyJwt: (token: string) => JWTPayload) {
  server = io;
  // ─── Authentication ───
  io.use(async (socket, next) => {
    try {
      const auth = (socket.handshake.auth ?? {}) as {
        token?: unknown;
        posApiKey?: unknown;
        outletId?: unknown;
      };

      // ERP user
      if (typeof auth.token === "string" && auth.token) {
        let payload: JWTPayload;
        try {
          payload = verifyJwt(auth.token);
        } catch {
          return next(new Error("Unauthorized: invalid or expired token"));
        }
        const identity = await loadIdentity(payload.id);
        if (!identity) return next(new Error("Unauthorized: account is not active"));
        socket.data.identity = identity;
        return next();
      }

      // Outlet POS
      const outletId = typeof auth.outletId === "string" ? auth.outletId : undefined;
      const check = await checkPosApiKey(typeof auth.posApiKey === "string" ? auth.posApiKey : undefined, outletId);
      if (!check.ok) return next(new Error(`Unauthorized: ${check.message}`));

      const ctx = await resolveOutletContext(check.boundOutletId ?? outletId);
      if (!ctx) return next(new Error("Unauthorized: unknown outlet"));
      socket.data.identity = { kind: "pos", organizationId: ctx.organizationId, outletId: ctx.outletId } satisfies SocketIdentity;
      return next();
    } catch (err) {
      // Not the client's fault (the database is away). A refusal would make it give
      // up for good; a dropped line makes it try again.
      console.error("[Cloud Socket] Could not check who is connecting:", err);
      socket.conn.close();
    }
  });

  io.on("connection", (socket: Socket) => {
    socket.join(homeRoom(socket.data.identity));

    /**
     * Join an outlet room. The organization always comes from the verified
     * identity; an ERP user may pick any outlet of their own organization.
     */
    socket.on("join:store", async (data: { outletId?: unknown } | undefined) => {
      const identity = socket.data.identity as SocketIdentity;
      try {
        if (identity.kind === "pos") {
          socket.emit("store:joined", {
            success: true,
            organizationId: identity.organizationId,
            outletId: identity.outletId,
            room: `store:${identity.organizationId}:${identity.outletId}`,
          });
          return;
        }

        if (identity.branchOutletId) {
          // A branch user stays in their own branch whatever they ask for
          socket.emit("store:joined", {
            success: true,
            organizationId: identity.organizationId,
            outletId: identity.branchOutletId,
            room: `store:${identity.organizationId}:${identity.branchOutletId}`,
          });
          return;
        }

        const outletId = isUuid(data?.outletId) ? data.outletId : null;
        // Leave any outlet room joined earlier (outlet switcher)
        for (const room of socket.rooms) {
          if (room.startsWith("store:")) socket.leave(room);
        }
        if (outletId) {
          const ctx = await resolveOutletContext(outletId);
          if (!ctx || ctx.organizationId !== identity.organizationId) {
            socket.emit("store:joined", { success: false, message: "Outlet not found" });
            return;
          }
          // They may have been moved to one branch while we looked it up
          if (socket.data.identity !== identity) return;
          socket.join(`store:${identity.organizationId}:${ctx.outletId}`);
        }
        socket.emit("store:joined", {
          success: true,
          organizationId: identity.organizationId,
          outletId,
          room: outletId ? `store:${identity.organizationId}:${outletId}` : `org:${identity.organizationId}`,
        });
      } catch (err) {
        console.error("[Cloud Socket] join:store failed:", err);
        socket.emit("store:joined", { success: false, message: "Could not join outlet" });
      }
    });

    // Real-time pushes from the outlet POS (e.g. live table status). One at a time
    // per till: a burst of taps must not use up the database connections, nor may
    // an older status be saved after a newer one. Of one table only the latest counts.
    const waiting = new Map<string, Record<string, unknown>>();
    let working = false;
    socket.on("sync:push_realtime", async (data: any) => {
      const identity = socket.data.identity as SocketIdentity;
      if (identity.kind !== "pos" || !data || typeof data !== "object") return;

      // Fan out to ERP users watching this organization (store rooms are a subset of the org room)
      // and to branch users of this outlet (socket.to de-duplicates; the POS itself is the sender)
      const tell = (event: Record<string, unknown>) =>
        socket
          .to([`org:${identity.organizationId}`, `store:${identity.organizationId}:${identity.outletId}`])
          .emit("cloud:sync_update", { ...event, organizationId: identity.organizationId, outletId: identity.outletId });

      // "I have just uploaded": screens refresh
      if (data.eventType === undefined) {
        tell({ count: Number(data.count) || 0, timestamp: new Date().toISOString() });
        return;
      }
      if (data.eventType !== "TABLE_STATUS_CHANGED" || !data.payload || typeof data.payload !== "object") return;

      const { tableId, tableName } = data.payload as { tableId?: unknown; tableName?: unknown };
      const key = isUuid(tableId) ? tableId : typeof tableName === "string" ? tableName.slice(0, 100) : "";
      if (!key || (waiting.size >= 1_000 && !waiting.has(key))) return;
      waiting.set(key, data.payload);
      if (working) return;
      working = true;
      try {
        for (const [next, payload] of waiting) {
          waiting.delete(next);
          const saved = await saveTableStatus(identity.outletId, payload).catch((err) => {
            console.error("[Cloud Socket] Failed to update table status:", err);
            return null;
          });
          if (saved) tell({ eventType: "TABLE_STATUS_CHANGED", payload: saved });
        }
      } finally {
        working = false;
      }
    });

    if (socket.data.identity.kind === "pos") {
      resendOnlineOrders(socket.data.identity.outletId, socket.id).catch((err) =>
        console.error("[Cloud Socket] Could not resend waiting online orders:", err instanceof Error ? err.message : err)
      );
    }
  });

  // ─── Relay events published by the sync-worker / ERP routes ───
  subClient = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
  subClient.on("error", (err) => console.error("[Cloud Socket] Redis subscriber error:", err.message));

  subClient.subscribe("sync-events", (err) => {
    if (err) console.error("[Cloud Socket] Failed to subscribe to Redis sync-events channel", err);
  });

  subClient.on("message", (channel, message) => {
    if (channel !== "sync-events") return;
    try {
      const data = JSON.parse(message);
      if (!isUuid(data?.organizationId)) return;
      // Outlet room first (its POS + users viewing it), then the rest of the
      // organization, excluding that room so nobody receives the event twice.
      if (isUuid(data.outletId)) {
        const store = `store:${data.organizationId}:${data.outletId}`;
        io.to(store).emit("cloud:sync_update", data);
        io.to(`org:${data.organizationId}`).except(store).emit("cloud:sync_update", data);
      } else {
        io.to(`org:${data.organizationId}`).emit("cloud:sync_update", data);
      }
    } catch (err) {
      console.error("[Cloud Socket] Error parsing Redis message", err);
    }
  });
}

/** Close the Redis subscriber (graceful shutdown). */
export async function closeCloudSocket(): Promise<void> {
  const client = subClient;
  subClient = null;
  if (client) await client.quit().catch(() => client.disconnect());
}
