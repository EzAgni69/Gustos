/** Owner decisions made in quick succession must all reach the POS at once. */

import { describe, it, expect, vi, afterEach } from "vitest";

process.env.OUTLET_ID = "00000000-0000-0000-0000-000000000003";
process.env.API_GATEWAY_URL = "http://cloud.test";
process.env.CLOUD_SYNC_ENABLED = "true";

const applied = vi.hoisted(() => [] as string[]);
vi.mock("../../db/index.js", () => ({ db: {} }));
vi.mock("../../socket/events.js", () => ({ emitOrderUpdated: () => {} }));
vi.mock("../order.service.js", () => ({ cancelOrder: () => {} }));
vi.mock("../order-sync.service.js", () => ({ queueOrderSnapshot: () => {}, suppressOrderSnapshot: () => {} }));
vi.mock("../realtime-uplink.service.js", () => ({ flushOutbox: async () => {} }));
vi.mock("../deletion-approval.service.js", () => ({
  applyDeletionDecision: (d: { requestId: string }) => {
    applied.push(d.requestId);
    return "done";
  },
}));

const { pullCloudCommands } = await import("../cloud-commands.service.js");
const command = (id: string) => ({ id, eventType: "DELETION_DECISION", payload: { requestId: id } });
const json = (data: unknown) => new Response(JSON.stringify({ success: true, data }));

afterEach(() => vi.unstubAllGlobals());

describe("pullCloudCommands", () => {
  it("fetches again when a command is announced during a fetch", async () => {
    const lists = [[command("first")], [command("second")], []];
    let fetches = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).endsWith("/ack")) return json(null);
      return json(lists[fetches++] ?? []);
    });

    const running = pullCloudCommands();
    await pullCloudCommands(); // announced while the first fetch is under way
    await running;
    await vi.waitFor(() => expect(applied).toEqual(["first", "second"]));
    expect(fetches).toBe(2);
  });
});
