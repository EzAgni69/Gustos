import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { heavyReport } from "../src/utils/heavy.js";

/** Two reports run at once with the default pool of 10 connections. */
const report = () => {
  const raw = Object.assign(new EventEmitter(), { destroyed: false });
  let state = "waiting";
  void heavyReport({} as never, { raw, sent: false } as never).then(() => { state = "running"; }, (e) => { state = `refused ${e.statusCode}`; });
  return { state: () => state, close: () => { raw.destroyed = true; raw.emit("close"); } };
};
const settle = () => vi.advanceTimersByTimeAsync(0);
afterEach(() => vi.useRealTimers());

it("runs two reports at a time, in order, and forgets people who left the queue", async () => {
  vi.useFakeTimers();
  const [a, b, c, d, e] = Array.from({ length: 5 }, report) as ReturnType<typeof report>[];
  await settle();
  expect([a, b, c, d, e].map((r) => r!.state())).toEqual(["running", "running", "waiting", "waiting", "waiting"]);
  c!.close(); // closed the page while waiting
  a!.close();
  a!.close();
  await settle();
  expect([c, d, e].map((r) => r!.state())).toEqual(["refused 499", "running", "waiting"]);
  // b and d are stuck downloads: the next one waits at most until their time is up
  await vi.advanceTimersByTimeAsync(24_000);
  const f = report();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(e!.state()).toBe("refused 503");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(f.state()).toBe("running");
  for (const r of [b, d, f]) r!.close();
  await settle();
  const [g, h, i] = [report(), report(), report()];
  await settle();
  expect([g, h, i].map((r) => r.state())).toEqual(["running", "running", "waiting"]);
});
