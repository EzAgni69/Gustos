/**
 * Gusto POS Local Server — Cloud Commands (ERP → POS)
 *
 * Applies edits made in the Cloud ERP to orders this POS owns. The ERP queues
 * them (GET /api/v1/sync/commands); we apply each locally, then acknowledge.
 * The resulting order snapshot is force-sent so the ERP always ends up showing
 * what the POS actually has — including when a command could not be applied
 * (e.g. the order was already paid).
 *
 * Supported:
 *   ORDER_COMMAND { action: "UPDATE", orderId, status?, notes? }
 *   ORDER_COMMAND { action: "DELETE", orderId }
 *   DELETION_DECISION { requestId, orderId, decision: "APPROVED" | "REJECTED", note?, decidedByName? }
 *     — the main branch's answer to a deletion request (deletion-approval.service.ts)
 */

import { eq } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import * as schema from "@gusto/db-schema/local";
import { db } from "../db/index.js";
import { atomicFn } from "../db/tx.js";
import { cancelOrder } from "./order.service.js";
import { queueOrderSnapshot, suppressOrderSnapshot } from "./order-sync.service.js";
import { emitOrderUpdated } from "../socket/events.js";
import { applyDeletionDecision, type DeletionDecision } from "./deletion-approval.service.js";

const OUTLET_ID = process.env.OUTLET_ID || "";
const API_GATEWAY_URL = process.env.API_GATEWAY_URL || "http://localhost:3001";
const POS_API_KEY = process.env.POS_API_KEY || "";
const CLOUD_SYNC_ENABLED = process.env.CLOUD_SYNC_ENABLED !== "false" && !!API_GATEWAY_URL;

const TERMINAL = ["COMPLETED", "CANCELLED", "MERGED"];
// Statuses the POS understands; SERVED has no POS equivalent and maps to READY.
const SETTABLE: Record<string, string> = {
  DRAFT: "DRAFT",
  PLACED: "PLACED",
  IN_PROGRESS: "IN_PROGRESS",
  READY: "READY",
  SERVED: "READY",
};

interface CloudCommand {
  id: string;
  eventType: string;
  payload: {
    action?: "UPDATE" | "DELETE";
    orderId?: string;
    orderNumber?: string;
    status?: string;
    notes?: string | null;
  } | null;
}

let isPulling = false;
/** A command was announced while we were already fetching: that fetch may have missed it */
let pullAgain = false;

function headers(): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (POS_API_KEY) h["X-POS-API-Key"] = POS_API_KEY;
  return h;
}

function logEvent(orderId: string, eventType: string, payload: Record<string, unknown>) {
  db.insert(schema.eventLog)
    .values({
      id: uuid(),
      orderId,
      eventType,
      payload: JSON.stringify(payload),
      userId: "cloud-erp",
      createdAt: new Date().toISOString(),
    })
    .run();
}

/**
 * Cancel an open order on behalf of the ERP. Uses the normal cancel flow
 * (stops the kitchen, releases the table, syncs) but skips the edit window.
 */
function cancelOpenOrder(orderId: string): void {
  cancelOrder(orderId, "cloud-erp", { reason: "Cancelled from the ERP", force: true });
}

/** Apply one command. Returns a human-readable outcome; throws on failure. */
export const applyCloudCommand = atomicFn(function applyCloudCommand(cmd: CloudCommand): string {
  if (cmd.eventType !== "ORDER_COMMAND" || typeof cmd.payload?.orderId !== "string" || !cmd.payload.orderId || !cmd.payload.action) {
    return "ignored: unsupported command";
  }
  const { action, orderId, status, notes } = cmd.payload;

  const order = db.select().from(schema.orders).where(eq(schema.orders.id, orderId)).get();
  if (!order) return "ignored: order not on this POS";
  const isOpen = !TERMINAL.includes(order.status);

  if (action === "DELETE") {
    if (isOpen) cancelOpenOrder(orderId);
    logEvent(orderId, "ERP_DELETED", { wasStatus: order.status });
    suppressOrderSnapshot(orderId);
    // (Any snapshot this triggers is a no-op: the current state is marked as pushed.)
    emitOrderUpdated({ type: "ERP_DELETED", orderId, orderNumber: order.orderNumber });
    return isOpen ? "cancelled and removed" : "removed from cloud sync";
  }

  // UPDATE
  const applied: string[] = [];
  if (notes !== undefined && (notes === null || typeof notes === "string")) {
    // Online orders keep their aggregator marker — it is how accept/ready are acknowledged
    const marker = order.orderMode === "ONLINE" ? order.notes?.match(/^onlineOrderId:[^|]+\|[^|\n]+/)?.[0] : undefined;
    const cleaned = notes?.slice(0, 1000) ?? null;
    const nextNotes = marker && !cleaned?.includes("onlineOrderId:") ? [marker.trim(), cleaned].filter(Boolean).join(" | ") : cleaned;
    db.update(schema.orders)
      .set({ notes: nextNotes, updatedAt: new Date().toISOString() })
      .where(eq(schema.orders.id, orderId))
      .run();
    applied.push("notes");
  }

  if (status && status !== order.status) {
    if (!isOpen) {
      applied.push(`status ignored (order is ${order.status} on the POS)`);
    } else if (status === "CANCELLED") {
      cancelOpenOrder(orderId);
      applied.push("cancelled");
    } else if (SETTABLE[status]) {
      db.update(schema.orders)
        .set({ status: SETTABLE[status], updatedAt: new Date().toISOString() })
        .where(eq(schema.orders.id, orderId))
        .run();
      applied.push(`status ${SETTABLE[status]}`);
    } else {
      applied.push(`status ${status} not applicable on the POS`);
    }
  }

  logEvent(orderId, "ERP_UPDATED", { status, notes, applied });
  emitOrderUpdated({ type: "ERP_UPDATED", orderId, orderNumber: order.orderNumber });
  // Always re-send, so the ERP reflects the POS even when nothing changed locally
  queueOrderSnapshot(orderId, true);
  return applied.join(", ") || "no changes";
});

/**
 * Fetch pending ERP commands for this outlet, apply them and acknowledge.
 */
export async function pullCloudCommands(): Promise<number> {
  if (!CLOUD_SYNC_ENABLED || !OUTLET_ID) return 0;
  if (isPulling) {
    pullAgain = true;
    return 0;
  }
  isPulling = true;
  try {
    const res = await fetch(
      `${API_GATEWAY_URL}/api/v1/sync/commands?outletId=${encodeURIComponent(OUTLET_ID)}`,
      { headers: headers(), signal: AbortSignal.timeout(10_000) }
    );
    if (!res.ok) return 0;
    const body = (await res.json()) as { success: boolean; data?: CloudCommand[] };
    const commands = body.success && Array.isArray(body.data) ? body.data.filter((c) => c && typeof c.id === "string") : [];
    if (commands.length === 0) return 0;

    const results = commands.map((cmd) => {
      try {
        const outcome =
          cmd.eventType === "DELETION_DECISION"
            ? applyDeletionDecision((cmd.payload ?? {}) as DeletionDecision)
            : applyCloudCommand(cmd);
        console.log(`[CloudCommands] ${cmd.payload?.action ?? cmd.eventType} ${cmd.payload?.orderNumber ?? cmd.payload?.orderId ?? ""}: ${outcome}`);
        return { id: cmd.id, ok: true, message: outcome };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[CloudCommands] Failed to apply ${cmd.id}:`, message);
        return { id: cmd.id, ok: false, message };
      }
    });

    await fetch(`${API_GATEWAY_URL}/api/v1/sync/commands/ack`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ outletId: OUTLET_ID, results }),
      signal: AbortSignal.timeout(10_000),
    });

    // Push the resulting snapshots right away
    import("./realtime-uplink.service.js").then(({ flushOutbox }) => flushOutbox()).catch(() => {});
    return commands.length;
  } catch {
    return 0; // cloud unreachable — retried on the next poll
  } finally {
    isPulling = false;
    if (pullAgain) {
      pullAgain = false;
      void pullCloudCommands();
    }
  }
}
