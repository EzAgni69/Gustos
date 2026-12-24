/**
 * The periodic order sweep (reconcileOrderSnapshots) — every order is compared
 * with what the cloud last received and re-queued only when it differs. It runs
 * over every order the POS ever took, so it must queue each order at most once
 * and must not hold the POS for the whole sweep.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import * as schema from "@gusto/db-schema/local";
import { createTestDb } from "./test-db.js";

const holder = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("../../db/index.js", () => ({
  get db() {
    return holder.db;
  },
}));
vi.mock("../realtime-uplink.service.js", () => ({ flushOutbox: vi.fn().mockResolvedValue(undefined) }));

const { queueOrderSnapshot, reconcileOrderSnapshots, markOrderSnapshotPushed, ORDER_SNAPSHOT_EVENT } = await import(
  "../order-sync.service.js"
);

let db: ReturnType<typeof createTestDb>;

function addOrders(count: number, prefix = "o") {
  const now = new Date().toISOString();
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `${prefix}${i}`,
    outletId: "outlet",
    organizationId: "org",
    orderNumber: `${prefix}-${i}`,
    orderMode: "TAKEAWAY",
    status: "COMPLETED",
    createdAt: now,
    updatedAt: now,
  }));
  for (let i = 0; i < rows.length; i += 200) db.insert(schema.orders).values(rows.slice(i, i + 200)).run();
}

const pendingSnapshots = () =>
  db
    .select()
    .from(schema.syncOutbox)
    .where(eq(schema.syncOutbox.eventType, ORDER_SNAPSHOT_EVENT))
    .all()
    .filter((e) => e.status === "PENDING" || e.status === "FAILED");

/** Pretend the cloud received everything queued so far. */
function deliverAll() {
  for (const e of pendingSnapshots()) {
    markOrderSnapshotPushed(e.payload);
    db.update(schema.syncOutbox).set({ status: "SYNCED" }).where(eq(schema.syncOutbox.id, e.id)).run();
  }
}

beforeEach(() => {
  db = createTestDb();
  holder.db = db;
});

describe("order sweep", () => {
  it("backfills orders the cloud never received, once each", async () => {
    addOrders(3);
    expect(await reconcileOrderSnapshots()).toBe(3);
    expect(pendingSnapshots()).toHaveLength(3);

    // Still unsent and unchanged: nothing new to queue
    expect(await reconcileOrderSnapshots()).toBe(0);
    expect(pendingSnapshots()).toHaveLength(3);
  });

  it("skips orders the cloud already has, and re-queues one that changed", async () => {
    addOrders(3);
    await reconcileOrderSnapshots();
    deliverAll();

    expect(await reconcileOrderSnapshots()).toBe(0);

    db.update(schema.orders).set({ notes: "No onion" }).where(eq(schema.orders.id, "o1")).run();
    expect(await reconcileOrderSnapshots()).toBe(1);
    const [event] = pendingSnapshots();
    expect(JSON.parse(event!.payload)).toMatchObject({ orderId: "o1", notes: "No onion" });
  });

  it("replaces an outdated unsent snapshot instead of adding a second one", async () => {
    addOrders(1);
    queueOrderSnapshot("o0");
    db.update(schema.orders).set({ status: "CANCELLED" }).where(eq(schema.orders.id, "o0")).run();

    expect(await reconcileOrderSnapshots()).toBe(1);
    const pending = pendingSnapshots();
    expect(pending).toHaveLength(1);
    expect(JSON.parse(pending[0]!.payload).status).toBe("CANCELLED");
  });

  it("covers every order across batches", async () => {
    addOrders(450);
    expect(await reconcileOrderSnapshots(200)).toBe(450);
    expect(new Set(pendingSnapshots().map((e) => JSON.parse(e.payload).orderId)).size).toBe(450);
  });

  it("lets other work run between batches", async () => {
    addOrders(450);
    let ranDuringSweep = false;
    const sweep = reconcileOrderSnapshots(100);
    setImmediate(() => {
      ranDuringSweep = true;
    });
    await sweep;
    expect(ranDuringSweep).toBe(true);
  });

  it("recent sweep: checks recent orders and anything the cloud never confirmed, not old synced ones", async () => {
    addOrders(2);
    const monthAgo = new Date(Date.now() - 30 * 86_400_000).toISOString();
    // o0: old and already in the cloud; o1: old but never confirmed
    db.update(schema.orders).set({ createdAt: monthAgo }).run();
    await reconcileOrderSnapshots(50, { full: true });
    const o0 = pendingSnapshots().find((e) => JSON.parse(e.payload).orderId === "o0")!;
    markOrderSnapshotPushed(o0.payload);
    db.delete(schema.syncOutbox).run();

    // o0 changes without its own snapshot (the safety-net case)
    db.update(schema.orders).set({ notes: "late change" }).where(eq(schema.orders.id, "o0")).run();
    addOrders(1, "new");

    expect(await reconcileOrderSnapshots(50, { full: false })).toBe(2); // o1 (unconfirmed) + new0 (recent)
    const queuedIds = pendingSnapshots().map((e) => JSON.parse(e.payload).orderId).sort();
    expect(queuedIds).toEqual(["new0", "o1"]);

    // The daily full sweep catches the old one
    expect(await reconcileOrderSnapshots(50, { full: true })).toBe(1);
  });

  it("does not run twice at once (a slow sweep and the next timer)", async () => {
    addOrders(450);
    const [first, second] = await Promise.all([reconcileOrderSnapshots(100), reconcileOrderSnapshots(100)]);
    expect(first + second).toBe(450);
    expect(pendingSnapshots()).toHaveLength(450);
  });
});

describe("finding an order's unsent snapshot", () => {
  it("is an index lookup, not a scan of every unsent event", () => {
    const client = (db as unknown as { $client: { prepare: (q: string) => { all: (...a: unknown[]) => Array<{ detail: string }> } } }).$client;
    const key = `{"orderId":"${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}"`;
    expect(key).toHaveLength(49);
    const plan = client
      .prepare(
        `EXPLAIN QUERY PLAN SELECT id FROM sync_outbox WHERE event_type = ? AND status IN (?, ?) AND substr("payload", 1, 49) = ?`
      )
      .all(ORDER_SNAPSHOT_EVENT, "PENDING", "FAILED", key)
      .map((r) => r.detail)
      .join(" ");
    expect(plan).toContain("sync_outbox_payload_key_idx");
  });

  it("matches the exact order only (UUID ids and other ids)", () => {
    const uuidA = "11111111-1111-1111-1111-111111111111";
    const uuidB = "11111111-1111-1111-1111-11111111111a";
    for (const id of [uuidA, uuidB, "short", "short2"]) {
      const now = new Date().toISOString();
      db.insert(schema.orders)
        .values({ id, outletId: "outlet", organizationId: "org", orderNumber: id, orderMode: "TAKEAWAY", status: "PLACED", createdAt: now, updatedAt: now })
        .run();
      queueOrderSnapshot(id);
    }
    expect(pendingSnapshots()).toHaveLength(4);

    // Changing one order replaces only its own waiting snapshot
    for (const id of [uuidA, "short"]) {
      db.update(schema.orders).set({ notes: "changed" }).where(eq(schema.orders.id, id)).run();
      expect(queueOrderSnapshot(id)).toBe(true);
    }
    const byOrder = new Map(pendingSnapshots().map((e) => [JSON.parse(e.payload).orderId, JSON.parse(e.payload)]));
    expect(byOrder.size).toBe(4);
    expect(byOrder.get(uuidA).notes).toBe("changed");
    expect(byOrder.get(uuidB).notes).toBeNull();
    expect(byOrder.get("short").notes).toBe("changed");
    expect(byOrder.get("short2").notes).toBeNull();
  });
});
