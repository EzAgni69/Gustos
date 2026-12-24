import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api-client", () => ({ apiFetch: vi.fn() }));
vi.mock("../api-client", () => ({ apiFetch: vi.fn() }));
import { apiFetch } from "../api-client";
import { fetchAll } from "../fetch-all";

const api = vi.mocked(apiFetch);
const page = (rows: number[], totalPages: number) => ({ success: true, data: rows, pagination: { page: 1, limit: 500, total: 0, totalPages } });

describe("fetchAll", () => {
  beforeEach(() => api.mockReset());

  it("collects every page", async () => {
    api.mockResolvedValueOnce(page([1, 2], 3)).mockResolvedValueOnce(page([3, 4], 3)).mockResolvedValueOnce(page([5], 3));
    expect((await fetchAll<number>("/users?role=CHEF")).data).toEqual([1, 2, 3, 4, 5]);
    expect(api.mock.calls.map((c) => c[0])).toEqual([1, 2, 3].map((p) => `/users?role=CHEF&page=${p}&limit=500`));
  });

  it("does not pass half a list off as the whole", async () => {
    api.mockResolvedValueOnce(page([1, 2], 2)).mockResolvedValueOnce({ success: false, message: "down" });
    expect(await fetchAll("/users")).toEqual({ success: false, message: "down" });
  });
});
