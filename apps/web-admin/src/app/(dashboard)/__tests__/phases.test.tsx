/** Phase 1 hides some features; phase 2 brings each back by its switch in FEATURES alone. */
import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

let path = "/";
let calls: string[] = [];
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }));
vi.mock("next/navigation", () => ({ usePathname: () => path, useRouter: () => ({ push: () => {} }) }));
vi.mock("@/lib/socket-context", () => ({ RECONNECTED: "RECONNECTED", useRealtimeEvent: () => {}, SocketProvider: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/components/shared/UplinkIndicator", () => ({ UplinkIndicator: () => null }));
vi.mock("@/components/shared/ServerStatusBanner", () => ({ ServerStatusBanner: () => null }));
vi.mock("@/lib/api-client", () => ({
  apiFetch: async (url: string) => {
    calls.push(url);
    if (url === "/auth/me") return { success: true, data: { name: "Asha", role: "OWNER" } };
    const lowStock = [{ id: "i", name: "Cheese", unit: "kg", currentStock: 1, minimumStock: 5 }];
    return { success: true, data: url.startsWith("/inventory") ? lowStock : [], pagination: { page: 1, limit: 500, total: 1, totalPages: 1 } };
  },
}));

/** Loads the pages anew with every hidden feature on or off. */
async function phase(released: boolean) {
  vi.resetModules();
  vi.doMock("@gusto/core-logic", async (original) => {
    const real = await original<typeof import("@gusto/core-logic")>();
    return { ...real, FEATURES: Object.fromEntries(Object.keys(real.FEATURES).map((k) => [k, released])) };
  });
  return { Layout: (await import("../layout")).default, Dashboard: (await import("../page")).default };
}
const menu = () => [...document.querySelectorAll("aside nav a")].map((a) => a.textContent);

afterEach(() => {
  cleanup();
  calls = [];
  path = "/";
});

describe("phase 1", () => {
  it("offers only what is released, and keeps Staff", async () => {
    const { Layout, Dashboard } = await phase(false);
    render(<Layout><Dashboard /></Layout>);
    await screen.findByText("Asha");
    expect(menu()).toEqual(["Overview", "Organizations", "Outlets", "Menu Management", "Orders", "Approvals", "Tables", "Staff", "Reports", "Settings"]);
    await waitFor(() => expect(calls.length).toBeGreaterThan(4));
    expect(calls.some((c) => c.startsWith("/inventory"))).toBe(false);
    expect(document.querySelector('a[href="/inventory"]')).toBeNull();
  });

  it.each(["/inventory", "/customers", "/crm/coupons", "/hr/payroll"])("does not open %s from a bookmark", async (page) => {
    path = page;
    const { Layout } = await phase(false);
    render(<Layout><p>the page itself</p></Layout>);
    expect(await screen.findByText("This page is not available")).toBeInTheDocument();
    expect(screen.queryByText("the page itself")).toBeNull();
  });

  it("opens Staff", async () => {
    path = "/staff";
    const { Layout } = await phase(false);
    render(<Layout><p>the page itself</p></Layout>);
    expect(await screen.findByText("the page itself")).toBeInTheDocument();
  });
});

describe("phase 2", () => {
  it("brings everything back by the switches alone", async () => {
    const { Layout, Dashboard } = await phase(true);
    render(<Layout><Dashboard /></Layout>);
    expect(await screen.findByText(/Low Stock Alert: 1 ingredient/)).toBeInTheDocument();
    for (const title of ["Inventory", "Customers", "CRM", "HR", "Staff"]) expect(menu()).toContain(title);
    cleanup();
    path = "/hr/payroll";
    render(<Layout><p>the page itself</p></Layout>);
    expect(await screen.findByText("the page itself")).toBeInTheDocument();
  });
});
