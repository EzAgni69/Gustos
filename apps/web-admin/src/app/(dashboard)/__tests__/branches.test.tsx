/** What an owner with several busy branches sees: whole figures, and the branch they picked. */
import React from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }));
let onEvent: () => void = () => {};
vi.mock("@/lib/socket-context", () => ({ RECONNECTED: "RECONNECTED", useRealtimeEvent: (_: unknown, cb: () => void) => { onEvent = cb; } }));
const toast = vi.fn();
vi.mock("@/lib/toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/lib/api-client", () => ({ apiFetch: vi.fn() }));

import { apiFetch } from "@/lib/api-client";
import DashboardPage from "../page";
import PayrollPage from "../hr/payroll/page";
import AttendancePage from "../hr/attendance/page";
import OutletsPage from "../outlets/page";

const A = { id: "aaa", name: "Andheri", franchiseId: "f", isActive: true, address: "x" };
const B = { id: "bbb", name: "Bandra", franchiseId: "f", isActive: true, address: "y" };
const ok = (data: unknown) => ({ success: true, data, pagination: { page: 1, limit: 500, total: 0, totalPages: 1 } });
let calls: string[] = [];
const answer = (routes: Record<string, unknown>) =>
  vi.mocked(apiFetch).mockImplementation(async (url: string, options?: RequestInit) => {
    calls.push(`${options?.method ?? "GET"} ${url}`);
    const key = Object.keys(routes).find((k) => url.startsWith(k));
    const value = key ? routes[key] : [];
    return (value && typeof value === "object" && "success" in value ? value : ok(value)) as never;
  });

const day = (ago: number) => {
  const d = new Date();
  d.setDate(d.getDate() - ago);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

beforeEach(() => {
  calls = [];
  toast.mockClear();
  localStorage.clear();
});

describe("dashboard", () => {
  it("shows the whole day's sales, however many orders there were", async () => {
    answer({
      "/outlets": [A, B],
      "/reports/sales": { breakdown: [{ period: day(0), orderCount: 1250, totalRevenue: 500000 }, { period: day(1), orderCount: 1000, totalRevenue: 400000 }] },
      "/reports/dashboard": { today: { activeOrders: 73 } },
    });
    render(<DashboardPage />);
    expect((await screen.findAllByText(/5,00,000/)).length).toBeGreaterThan(0);
    expect(screen.getByText("1250")).toBeInTheDocument();
    expect(screen.getAllByText(/\+25% vs yesterday/).length).toBeGreaterThan(0);
    expect(document.body.textContent).toContain("73");
  });

  it("does not flood the server when a hundred orders arrive at once", async () => {
    answer({ "/outlets": [A] });
    render(<DashboardPage />);
    await waitFor(() => expect(calls.length).toBeGreaterThan(5));
    calls = [];
    await act(async () => { for (let i = 0; i < 100; i++) onEvent(); });
    expect(calls.filter((c) => c.includes("/reports/sales")).length).toBe(1);
  });

  it("says so when the figures could not be loaded", async () => {
    answer({ "/outlets": [A], "/reports/sales": { success: false, message: "The database is not reachable." } });
    render(<DashboardPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("The database is not reachable.");
  });
});

describe("HR pages", () => {
  it("payroll follows the picked branch and month", async () => {
    answer({ "/outlets": [A, B], "/hr/payrolls": [] });
    render(<PayrollPage />);
    fireEvent.change(await screen.findByLabelText("Select outlet"), { target: { value: "bbb" } });
    await waitFor(() => expect(calls.at(-1)).toContain("outletId=bbb"));
    fireEvent.change(document.querySelector('input[type="month"]')!, { target: { value: "2026-03" } });
    await waitFor(() => expect(calls.at(-1)).toContain("outletId=bbb&month=2026-03"));
  });

  it("offers only this branch's staff and head office to clock in", async () => {
    localStorage.setItem("gusto_selected_outlet_id", "bbb");
    const person = (name: string, outletId: string | null, isActive = true) => ({ id: name, name, outletId, isActive });
    answer({ "/outlets": [A, B], "/users": [person("Asha", "aaa"), person("Bina", "bbb"), person("Hari", null), person("Gone", "bbb", false)] });
    render(<AttendancePage />);
    await waitFor(() => expect(calls.some((c) => c.includes("/hr/attendance?outletId=bbb"))).toBe(true));
    fireEvent.click(await screen.findByRole("button", { name: /Clock In/ }));
    const options = within(await screen.findByRole("dialog")).getAllByRole("option").map((o) => o.textContent);
    expect(options).toEqual(expect.arrayContaining(["Bina", "Hari"]));
    expect(options).not.toContain("Asha");
    expect(options).not.toContain("Gone");
  });
});

describe("branches page", () => {
  const show = (me: object) => {
    answer({ "/auth/me": me, "/franchises": [{ id: "f", name: "North" }], "/outlets": [A] });
    render(<OutletsPage />);
  };

  it("a branch manager gets no buttons for adding branches", async () => {
    show({ role: "MANAGER", outletId: "aaa" });
    await screen.findByText("Andheri");
    expect(screen.queryByRole("button", { name: "New Outlet" })?.parentElement?.className).toContain("hidden");
  });

  it("the owner can close a branch, and is asked first", async () => {
    const ask = vi.spyOn(window, "confirm").mockReturnValue(true);
    show({ role: "OWNER", outletId: null });
    const row = (await screen.findByText("Andheri")).closest("tr")!;
    fireEvent.click(within(row).getAllByRole("button").at(-1)!);
    fireEvent.click(await screen.findByText("Close branch"));
    await waitFor(() => expect(calls).toContain("PUT /outlets/aaa"));
    expect(ask.mock.calls[0]![0]).toContain("Its orders, stock and reports stay");
  });
});
