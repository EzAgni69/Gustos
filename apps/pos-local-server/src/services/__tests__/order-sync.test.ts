/**
 * Order snapshots on their way to the cloud — an order that changes while an
 * earlier version is being sent must still arrive in its final state.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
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

const { queueOrderSnapshot } = await import("../order-sync.service.js");
const { pushToCloud } = await import("../sync.service.js");

let db: ReturnType<typeof createTestDb>;
/** What the cloud holds. Like the real gateway, it ignores an event id it has seen. */
let cloud: { seen: Set<string>; status: string | null };

function deliver(init: RequestInit) {
  const [event] = JSON.parse(init.body as string).events;
  if (cloud.seen.has(event.id)) return;
  cloud.seen.add(event.id);
  cloud.status = event.payload.status;
}

const setStatus = (status: "PLACED" | "COMPLETED") =>
  db.update(schema.orders).set({ status }).where(eq(schema.orders.id, "o1")).run();

beforeEach(() => {
  db = createTestDb();
  holder.db = db;
  cloud = { seen: new Set(), status: null };
  vi.stubEnv("CLOUD_SYNC_ENABLED", "true");
  const now = new Date().toISOString();
  db.insert(schema.orders)
    .values({ id: "o1", outletId: "outlet", organizationId: "org", orderNumber: "1", orderMode: "TAKEAWAY", status: "PLACED", createdAt: now, updatedAt: now })
    .run();
  queueOrderSnapshot("o1");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("an order that changes while its snapshot is being sent", () => {
  it("is sent again when the first send succeeds", async () => {
    let first = true;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      deliver(init);
      if (first) {
        first = false;
        setStatus("COMPLETED");
        queueOrderSnapshot("o1");
      }
      return new Response("{}", { status: 200 });
    });
    await pushToCloud();
    await pushToCloud();
    expect(cloud.status).toBe("COMPLETED");
  });

  it("is sent again when the first send arrived but its answer was lost", async () => {
    let first = true;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      deliver(init);
      if (first) {
        first = false;
        throw new TypeError("fetch failed");
      }
      return new Response("{}", { status: 200 });
    });
    await pushToCloud();
    setStatus("COMPLETED");
    queueOrderSnapshot("o1");
    await pushToCloud();
    expect(cloud.status).toBe("COMPLETED");
  });
});
