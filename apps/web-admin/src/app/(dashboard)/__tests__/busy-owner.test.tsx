/** An owner in a hurry: switches branch before the last one answered, double-clicks, corrects staff. */
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const listeners = new Map<string, (event: unknown) => void>();
vi.mock("@/lib/socket-context", () => ({
  RECONNECTED: "RECONNECTED",
  useRealtimeEvent: (events: string | string[], cb: (event: unknown) => void) => {
    for (const e of [events].flat()) listeners.set(e, cb);
  },
}));
const toast = vi.fn();
vi.mock("@/lib/toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/lib/api-client", () => ({ apiFetch: vi.fn(), getApiBaseUrl: () => "" }));

import { apiFetch } from "@/lib/api-client";
import OrdersPage from "../orders/page";
import StaffPage from "../staff/page";
import TablesPage from "../tables/page";

const A = { id: "aaa", name: "Andheri", isActive: true };
const B = { id: "bbb", name: "Bandra", isActive: true };
const ok = (data: unknown) => ({ success: true, data, pagination: { page: 1, limit: 25, total: 1, totalPages: 1 } });
const order = (n: string) => ({ id: n, orderNumber: n, status: "PLACED", items: [], subtotal: 1, taxAmount: 0, discountAmount: 0, totalAmount: 1, createdAt: new Date() });
let calls: string[] = [];
const serve = (reply: (url: string, options?: RequestInit) => unknown) =>
  vi.mocked(apiFetch).mockImplementation(async (url: string, options?: RequestInit) => {
    calls.push(`${options?.method ?? "GET"} ${url}`);
    return (await reply(url, options)) as never;
  });

beforeEach(() => {
  calls = [];
  toast.mockClear();
  localStorage.clear();
});

describe("orders", () => {
  it("shows the branch picked last, also when the one before answers later", async () => {
    let late: (v: unknown) => void = () => {};
    serve((url) => {
      if (url === "/outlets") return ok([A, B]);
      if (url.startsWith("/orders/summary")) return ok({ total: 750, revenue: 9, byStatus: { CANCELLED: 750 } });
      if (url.includes("outletId=aaa")) return new Promise((r) => (late = r));
      return ok([order(url.includes("outletId=bbb") ? "BANDRA-1" : "ALL-1")]);
    });
    render(<OrdersPage />);
    await screen.findByText("ALL-1");
    expect(screen.getByRole("tab", { name: "Cancelled (750)" })).toBeInTheDocument(); // every order, not this page
    const branch = screen.getByDisplayValue("All Outlets");
    fireEvent.change(branch, { target: { value: "aaa" } });
    fireEvent.change(branch, { target: { value: "bbb" } });
    await screen.findByText("BANDRA-1");
    await act(async () => late(ok([order("ANDHERI-1")])));
    expect(screen.getByText("BANDRA-1")).toBeInTheDocument();
    expect(screen.queryByText("ANDHERI-1")).toBeNull();
  });

  it("says that loading failed instead of showing an empty shop", async () => {
    serve((url) => (url === "/outlets" ? ok([A]) : { success: false, message: "Too busy" }));
    render(<OrdersPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Too busy");
    expect(screen.queryByText("No orders found")).toBeNull();
  });
});

describe("tables", () => {
  it("another branch's T1 changes nothing here", async () => {
    serve((url) => (url === "/outlets" ? ok([A, B]) : ok([{ id: "t-a", outletId: "aaa", name: "T1", capacity: 4, status: "AVAILABLE", sortOrder: 0 }])));
    render(<TablesPage />);
    await screen.findByText("T1");
    const occupied = () => screen.getByText("Occupied").parentElement!.textContent;
    act(() => listeners.get("TABLE_STATUS_CHANGED")!({ outletId: "bbb", payload: { tableId: "t-b", tableName: "T1", status: "OCCUPIED" } }));
    expect(occupied()).toContain("0");
    act(() => listeners.get("TABLE_STATUS_CHANGED")!({ outletId: "aaa", payload: { tableId: "t-a", tableName: "T1", status: "OCCUPIED" } }));
    expect(occupied()).toContain("1");
  });
});

describe("staff", () => {
  it("adds a cashier who has no e-mail address", async () => {
    const asha = { id: "u1", name: "Asha", role: "CASHIER", outletId: "aaa", isActive: true };
    const uuid = "11111111-1111-4111-8111-111111111111";
    serve((url, options) => {
      if (options?.method === "POST") return ok(asha);
      if (url === "/outlets") return ok([{ ...A, id: uuid }]);
      if (url === "/auth/me") return ok({ name: "Owner", role: "OWNER", organizationId: "o", outletId: null });
      return ok([]);
    });
    render(<StaffPage />);
    await waitFor(() => expect(calls).toContain("GET /outlets"));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: /Add Employee/ }));
    fireEvent.change(await screen.findByLabelText("Full Name"), { target: { value: "Asha" } });
    fireEvent.click(screen.getByRole("button", { name: /Save Employee/ }));
    await waitFor(() => expect(calls).toContain("POST /users"));
  });
});
