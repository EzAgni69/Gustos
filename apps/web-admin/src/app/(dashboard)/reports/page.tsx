"use client";

import { FEATURES } from "@gusto/core-logic";
import { useEffect, useState, useMemo, useRef } from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  LineChart,
  BarChart3,
  Download,
  TrendingUp,
  IndianRupee,
  ShoppingCart,
  CreditCard,
  Loader2,
  CalendarDays,
  ArrowUpRight,
  FileDown,
} from "lucide-react";
import type { Outlet } from "@gusto/api-contracts";
import { useCurrentUser } from "@/lib/use-current-user";
import { localDay } from "@/lib/day";
import { downloadCsv } from "@/lib/csv";
import { placeOfSupply, singleGstRate } from "@/lib/gst";
import { apiFetch, getApiBaseUrl } from "@/lib/api-client";
import { useToast } from "@/lib/toast";

// ─── Date Range Helpers ───

type DateRange = "today" | "7d" | "30d" | "90d";

const DATE_RANGE_OPTIONS: { value: DateRange; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "7d", label: "Last 7 Days" },
  { value: "30d", label: "Last 30 Days" },
  { value: "90d", label: "Last 90 Days" },
];

function getDateRangeStart(range: DateRange): Date {
  const now = new Date();
  switch (range) {
    case "today":
      return new Date(now.getFullYear(), now.getMonth(), now.getDate());
    case "7d":
      return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6); // today counts
    case "30d":
      return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29); // today counts
    case "90d":
      return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 89); // today counts
  }
}

// ─── Report data types ───
type SalesReport = {
  summary: { totalOrders: number; totalRevenue: number; totalTax: number; totalDiscount: number; avgOrderValue: number; totalItemsSold: number };
  breakdown: { period: string; orderCount: number; totalRevenue: number; totalTax: number; totalDiscount: number; avgOrderValue: number; itemsSold: number }[];
  byOutlet?: { outletId: string; outletName: string; orderCount: number; totalRevenue: number; avgOrderValue: number; itemsSold: number }[];
  topSellingItems?: { name: string; quantity: number; revenue: number }[];
};

type ProfitReport = {
  revenue: { totalRevenue: number; totalTax: number; totalDiscounts: number; netRevenueBeforeTax: number; orderCount: number; avgOrderValue: number };
  costs: { labourCost: number; commissions: number };
  online: { orderCount: number; revenue: number; commissions: number };
  topSellingItems: { name: string; quantity: number; revenue: number }[];
};

type InventoryReport = {
  summary: { totalItems: number; lowStockItems: number; totalInventoryValue: number };
  items: { id: string; name: string; unit: string; currentStock: number; minimumStock: number; costPerUnit: number; totalValue: number; isLowStock: boolean; stockPercentage: number }[];
};

// ─── Component ───

export default function ReportsPage() {
  const { toast } = useToast();
  const { user, isOwner } = useCurrentUser();
  const requestNo = useRef(0);
  const [loadError, setLoadError] = useState("");
  const [outlets, setOutlets] = useState<Outlet[]>([]);
  const [loading, setLoading] = useState(true);
  const [dateRange, setDateRange] = useState<DateRange>("30d");
  const [selectedOutletId, setSelectedOutletId] = useState<string>("all");

  const [salesReport, setSalesReport] = useState<SalesReport | null>(null);
  const [profitReport, setProfitReport] = useState<ProfitReport | null>(null);
  const [inventoryReport, setInventoryReport] = useState<InventoryReport | null>(null);
  const [tallyDate, setTallyDate] = useState<string>(() => localDay());
  const [tallyExporting, setTallyExporting] = useState(false);

  const loadReports = async (currentOutlets: Outlet[], outletId: string, range: DateRange) => {
    const rangeStart = getDateRangeStart(range);
    const startDate = localDay(rangeStart);
    const endDate = localDay();
    const mine = ++requestNo.current;

    const outletQuery = outletId && outletId !== "all" ? `outletId=${outletId}&` : "";

    const [salesRes, profitRes, inventoryRes] = await Promise.all([
      apiFetch<SalesReport>(`/reports/sales?${outletQuery}startDate=${startDate}&endDate=${endDate}&groupBy=day`),
      // Salaries and profit are for the owner only
      !isOwner ? null : apiFetch<ProfitReport>(`/reports/profitability?${outletQuery}startDate=${startDate}&endDate=${endDate}`),
      !FEATURES.inventory ? null : apiFetch<InventoryReport>(`/reports/inventory${outletId && outletId !== "all" ? `?outletId=${outletId}` : ""}`),
    ]);

    if (mine !== requestNo.current) return; // another branch or period was picked meanwhile
    // Never leave the previous branch's figures under the new branch's name
    setSalesReport(salesRes.success && salesRes.data ? salesRes.data : null);
    setProfitReport(profitRes?.success && profitRes.data ? profitRes.data : null);
    setInventoryReport(inventoryRes?.success && inventoryRes.data ? inventoryRes.data : null);
    const failed = [salesRes, inventoryRes, profitRes].find((r) => r && !r.success);
    setLoadError(failed ? failed.message || "Could not load the reports." : "");
  };

  const loadData = async () => {
    setLoading(true);
    const outletsRes = await apiFetch<Outlet[]>("/outlets");
    if (outletsRes.success && outletsRes.data) {
      setOutlets(outletsRes.data);
      await loadReports(outletsRes.data, selectedOutletId, dateRange);
    }
    setLoading(false);
  };

  // Waits until it is known whether the owner is looking
  useEffect(() => {
    if (user) loadData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  useEffect(() => {
    if (outlets.length > 0) {
      loadReports(outlets, selectedOutletId, dateRange);
    }
  }, [dateRange, selectedOutletId]);

  // ─── Derived values ───
  const totalRevenue = salesReport?.summary.totalRevenue ?? 0;
  const totalOrders = salesReport?.summary.totalOrders ?? 0;
  const avgOrderValue = salesReport?.summary.avgOrderValue ?? 0;
  const topItems = salesReport?.topSellingItems ?? [];
  const maxItemQty = Math.max(...topItems.map((i) => i.quantity), 1);

  const revenueByDay = useMemo(() => {
    const breakdown = salesReport?.breakdown ?? [];
    return breakdown.map(b => ({ day: b.period, value: b.totalRevenue }));
  }, [salesReport]);

  const maxDayRevenue = Math.max(...revenueByDay.map((d) => d.value), 1);

  // ─── Export functions ───
  const exportGSTR1CSV = async () => {
    const summary = salesReport?.summary;
    if (!summary) {
      toast({ title: "Nothing to export", description: "The sales of this period are not loaded.", variant: "error" });
      return;
    }
    const chosen = selectedOutletId === "all" ? outlets : outlets.filter((o) => o.id === selectedOutletId);
    const company = await apiFetch<{ gstNumber?: string | null }>("/organizations/me");
    const supply = placeOfSupply(chosen.map((o) => o.gstNumber), company.data?.gstNumber);
    if ("problem" in supply) {
      toast({ title: "GSTR-1 not exported", description: supply.problem, variant: "error" });
      return;
    }
    const totalTax = summary.totalTax;
    const totalTaxable = summary.totalRevenue - totalTax;
    const cgst = totalTax / 2;
    const sgst = totalTax / 2;
    const rate = singleGstRate(totalTaxable, totalTax);
    if (!rate) {
      toast({ title: "Different GST rates in this period", description: "The file holds the total only. Your accountant has to split it by rate.", variant: "warning" });
    }
    const rows: string[][] = [
      ["Summary For Table 7 (B2CS) - Gusto's ERP"],
      ["Type", "Place Of Supply", "Rate (%)", "Taxable Value (INR)", "CGST (INR)", "SGST (INR)", "Gross Value (INR)"],
      ["OE", supply.place, rate ?? "Mixed", totalTaxable.toFixed(2), cgst.toFixed(2), sgst.toFixed(2), summary.totalRevenue.toFixed(2)],
    ];
    downloadCsv(rows, `GSTR-1_B2CS_${dateRange}_${localDay()}.csv`);
  };

  const exportGeneralCSV = () => {
    const breakdown = salesReport?.breakdown ?? [];
    const rows: string[][] = [
      ["Period", "Order Count", "Total Revenue", "Total Tax", "Total Discount", "Avg Order Value"],
      ...breakdown.map(b => [b.period, String(b.orderCount), b.totalRevenue.toFixed(2), b.totalTax.toFixed(2), b.totalDiscount.toFixed(2), b.avgOrderValue.toFixed(2)]),
    ];
    downloadCsv(rows, `Sales_Report_${dateRange}_${localDay()}.csv`);
  };

  const exportToTally = async () => {
    if (selectedOutletId === "all") {
      toast({ title: "Select an outlet", description: "Tally export is generated per outlet.", variant: "error" });
      return;
    }
    setTallyExporting(true);
    try {
      const token = document.cookie.match(/(?:^|; )gusto_token=([^;]*)/)?.[1];
      const params = new URLSearchParams({ outletId: selectedOutletId, date: tallyDate });
      const res = await fetch(`${getApiBaseUrl()}/reports/tally-export?${params.toString()}`, {
        headers: token ? { Authorization: `Bearer ${decodeURIComponent(token)}` } : {},
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.message || "Failed to generate Tally export");
      }
      const voucherCount = Number(res.headers.get("X-Tally-Voucher-Count") ?? "0");
      const blob = await res.blob();
      const outletName = outlets.find((o) => o.id === selectedOutletId)?.name ?? "Outlet";
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `Tally_${outletName.replace(/[^A-Za-z0-9_-]+/g, "_")}_${tallyDate}.xml`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast({
        title: "Tally export downloaded",
        description: voucherCount > 0
          ? `${voucherCount} sales voucher(s) for ${tallyDate}.`
          : `No completed orders on ${tallyDate} — the file contains no vouchers.`,
        variant: "success",
      });
    } catch (err) {
      toast({ title: "Tally export failed", description: err instanceof Error ? err.message : undefined, variant: "error" });
    }
    setTallyExporting(false);
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-96">
        <div className="flex flex-col items-center gap-3">
          <Loader2 className="w-8 h-8 animate-spin text-blue-600" />
          <p className="text-gray-500 font-medium">Loading analytics...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-gray-900">Reports &amp; Analytics</h1>
          <p className="text-gray-500">{FEATURES.hr ? "Sales, profitability, and operational metrics." : "Sales and operational metrics."}</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <DropdownMenu>
            <DropdownMenuTrigger className="inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-semibold border border-gray-200 bg-white shadow-xs hover:bg-gray-100 h-9 px-4 py-2 cursor-pointer transition-colors">
              <Download className="w-4 h-4 text-blue-600" />
              Export Reports
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              <DropdownMenuItem onClick={exportGSTR1CSV} className="cursor-pointer font-medium text-emerald-700">
                🇮🇳 Download GSTR-1 Return (.csv)
              </DropdownMenuItem>
              <DropdownMenuItem onClick={exportGeneralCSV} className="cursor-pointer font-medium">
                📄 Export Sales Register (.csv)
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <div className="flex items-center gap-1 rounded-lg border border-gray-200 bg-white pl-2 h-9">
            <input
              type="date"
              aria-label="Tally export date"
              className="h-full bg-transparent text-sm font-medium text-gray-700 focus:outline-none"
              value={tallyDate}
              max={localDay()}
              onChange={(e) => setTallyDate(e.target.value)}
            />
            <Button
              size="sm"
              variant="ghost"
              className="h-full rounded-l-none border-l border-gray-200 font-semibold text-emerald-700"
              onClick={exportToTally}
              disabled={tallyExporting || !tallyDate || selectedOutletId === "all"}
              title={selectedOutletId === "all" ? "Select an outlet to export to Tally" : "Download Tally XML for this outlet and date"}
            >
              {tallyExporting ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileDown className="w-4 h-4" />}
              Export to Tally
            </Button>
          </div>

          <select
            className="h-9 rounded-lg border border-gray-200 bg-white px-3 text-sm font-medium text-gray-700 focus:outline-none focus:ring-2 focus:ring-blue-500"
            value={selectedOutletId}
            onChange={(e) => setSelectedOutletId(e.target.value)}
          >
            <option value="all">All Outlets</option>
            {outlets.map((o) => (
              <option key={o.id} value={o.id}>{o.name}</option>
            ))}
          </select>

          <div className="flex bg-gray-100 p-0.5 rounded-lg">
            {DATE_RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                onClick={() => setDateRange(opt.value)}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-all ${
                  dateRange === opt.value ? "bg-white shadow-sm text-gray-900" : "text-gray-500 hover:text-gray-700"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {loadError && (
        <div role="alert" className="p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm font-medium">
          {loadError} The figures below are not complete.
        </div>
      )}

      {/* KPI Cards */}
      <div className="grid gap-4 grid-cols-2 lg:grid-cols-4">
        <Card className="shadow-xs border-gray-100 overflow-hidden">
          <CardContent className="pt-5">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs font-medium text-gray-500 uppercase tracking-wider">Total Revenue</p>
                <p className="text-lg font-bold break-all text-gray-900 mt-1 sm:text-2xl">
                  ₹{totalRevenue.toLocaleString("en-IN", { maximumFractionDigits: 0 })}
                </p>
              </div>
              <div className="p-2.5 rounded-xl bg-emerald-50">
                <IndianRupee className="w-5 h-5 text-emerald-600" />
              </div>
            </div>
            <div className="flex items-center gap-1 mt-2">
              <TrendingUp className="w-3 h-3 text-emerald-600" />
              <span className="text-xs font-semibold text-emerald-600">{totalOrders} orders</span>
            </div>
          </CardContent>
        </Card>

        <Card className="shadow-xs border-gray-100 overflow-hidden">
          <CardContent className="pt-5">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs font-medium text-gray-500 uppercase tracking-wider">Total Orders</p>
                <p className="text-2xl font-bold text-gray-900 mt-1">{totalOrders}</p>
              </div>
              <div className="p-2.5 rounded-xl bg-blue-50">
                <ShoppingCart className="w-5 h-5 text-blue-600" />
              </div>
            </div>
            <div className="flex items-center gap-1 mt-2">
              <span className="text-xs font-medium text-gray-500">Completed orders</span>
            </div>
          </CardContent>
        </Card>

        <Card className="shadow-xs border-gray-100 overflow-hidden">
          <CardContent className="pt-5">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs font-medium text-gray-500 uppercase tracking-wider">Avg. Order Value</p>
                <p className="text-2xl font-bold text-gray-900 mt-1">
                  ₹{avgOrderValue.toLocaleString("en-IN", { maximumFractionDigits: 0 })}
                </p>
              </div>
              <div className="p-2.5 rounded-xl bg-indigo-50">
                <BarChart3 className="w-5 h-5 text-indigo-600" />
              </div>
            </div>
            <div className="flex items-center gap-1 mt-2">
              <ArrowUpRight className="w-3 h-3 text-gray-400" />
              <span className="text-xs font-medium text-gray-500">Per completed order</span>
            </div>
          </CardContent>
        </Card>

        <Card className="shadow-xs border-gray-100 overflow-hidden">
          <CardContent className="pt-5">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs font-medium text-gray-500 uppercase tracking-wider">Items Sold</p>
                <p className="text-2xl font-bold text-gray-900 mt-1">
                  {salesReport?.summary.totalItemsSold ?? 0}
                </p>
              </div>
              <div className="p-2.5 rounded-xl bg-purple-50">
                <CreditCard className="w-5 h-5 text-purple-600" />
              </div>
            </div>
            <div className="flex items-center gap-1 mt-2">
              <span className="text-xs font-medium text-gray-500">Total items in period</span>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Branch Comparison (owner / head office, all branches) */}
      {selectedOutletId === "all" && (salesReport?.byOutlet?.length ?? 0) > 1 && (
        <Card className="shadow-xs border-gray-100">
          <CardHeader className="bg-gray-50/50 border-b border-gray-100">
            <CardTitle className="text-base">Branch Comparison</CardTitle>
            <CardDescription>Completed orders per branch in this period · pick a branch above to see its own reports</CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow className="bg-gray-50 hover:bg-gray-50">
                  <TableHead>Branch</TableHead>
                  <TableHead className="text-right">Orders</TableHead>
                  <TableHead className="text-right">Revenue</TableHead>
                  <TableHead className="text-right">Avg Order</TableHead>
                  <TableHead className="text-right">Items Sold</TableHead>
                  <TableHead className="text-right">Share</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {salesReport!.byOutlet!.map((b) => (
                  <TableRow
                    key={b.outletId}
                    className="cursor-pointer"
                    onClick={() => setSelectedOutletId(b.outletId)}
                    title={`Show reports for ${b.outletName}`}
                  >
                    <TableCell className="font-medium text-gray-900">{b.outletName}</TableCell>
                    <TableCell className="text-right font-mono">{b.orderCount}</TableCell>
                    <TableCell className="text-right font-mono">₹{b.totalRevenue.toLocaleString("en-IN", { maximumFractionDigits: 0 })}</TableCell>
                    <TableCell className="text-right font-mono">₹{b.avgOrderValue.toLocaleString("en-IN", { maximumFractionDigits: 0 })}</TableCell>
                    <TableCell className="text-right font-mono">{b.itemsSold}</TableCell>
                    <TableCell className="text-right font-mono text-gray-500">
                      {totalRevenue > 0 ? `${Math.round((b.totalRevenue / totalRevenue) * 100)}%` : "—"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {/* Revenue Trend + Top Items */}
      <div className="grid gap-4 lg:grid-cols-7">
        <Card className="lg:col-span-4 shadow-xs border-gray-100">
          <CardHeader>
            <div className="flex items-center gap-2">
              <div className="p-1.5 bg-blue-50 rounded-lg">
                <LineChart className="w-4 h-4 text-blue-600" />
              </div>
              <div>
                <CardTitle className="text-base">Revenue Trend</CardTitle>
                <CardDescription>Daily revenue from completed orders</CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent>
            {revenueByDay.length === 0 ? (
              <div className="h-[220px] flex items-center justify-center text-gray-400 text-sm">
                No data available for this period
              </div>
            ) : (
              <div className="h-[220px] flex items-end justify-between gap-1.5 px-1 mt-2">
                {revenueByDay.map((data, idx) => {
                  const heightPct = (data.value / maxDayRevenue) * 100;
                  return (
                    <div key={idx} className="flex flex-col items-center gap-1.5 flex-1 group">
                      <div className="w-full flex justify-center relative">
                        <div className="opacity-0 group-hover:opacity-100 absolute -top-9 bg-gray-900 text-white text-[10px] font-semibold py-1 px-2 rounded-md transition-opacity whitespace-nowrap z-10 pointer-events-none shadow-lg">
                          ₹{data.value.toLocaleString("en-IN")}
                        </div>
                        <div
                          className="w-full max-w-[32px] rounded-t-md transition-all duration-500 ease-out"
                          style={{
                            height: `${Math.max(heightPct, 2)}%`,
                            background: data.value > 0 ? "linear-gradient(to top, #3b82f6, #60a5fa)" : "#e5e7eb",
                          }}
                        />
                      </div>
                      <span className="text-[10px] font-medium text-gray-400 whitespace-nowrap">{data.day}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="lg:col-span-3 shadow-xs border-gray-100">
          <CardHeader>
            <div className="flex items-center gap-2">
              <div className="p-1.5 bg-amber-50 rounded-lg">
                <BarChart3 className="w-4 h-4 text-amber-600" />
              </div>
              <div>
                <CardTitle className="text-base">Top Selling Items</CardTitle>
                <CardDescription>By revenue</CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent>
            {topItems.length === 0 ? (
              <div className="h-[220px] flex items-center justify-center text-gray-400 text-sm">
                No items sold in this period
              </div>
            ) : (
              <div className="space-y-3">
                {topItems.slice(0, 8).map((item, i) => {
                  const pct = (item.quantity / maxItemQty) * 100;
                  return (
                    <div key={item.name} className="space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-gray-700 truncate max-w-[180px]">{item.name}</span>
                        <span className="text-xs font-bold text-gray-900 tabular-nums">×{item.quantity}</span>
                      </div>
                      <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
                        <div
                          className="h-full rounded-full transition-all duration-700 ease-out"
                          style={{ width: `${pct}%`, background: `hsl(${30 + i * 20}, 80%, 55%)` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Profitability */}
      {profitReport && (
        <div className={`grid gap-4 ${FEATURES.hr ? "lg:grid-cols-3" : "lg:grid-cols-2"}`}>
          <Card className="shadow-xs border-gray-100">
            <CardHeader><CardTitle className="text-base">Revenue Summary</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              <div className="flex justify-between text-sm">
                <span className="text-gray-500">Gross Revenue</span>
                <span className="font-semibold">₹{profitReport.revenue.totalRevenue.toLocaleString("en-IN", { maximumFractionDigits: 0 })}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-gray-500">Total Tax</span>
                <span className="font-semibold">₹{profitReport.revenue.totalTax.toLocaleString("en-IN", { maximumFractionDigits: 0 })}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-gray-500">Total Discounts</span>
                <span className="font-semibold text-red-600">-₹{profitReport.revenue.totalDiscounts.toLocaleString("en-IN", { maximumFractionDigits: 0 })}</span>
              </div>
              <div className="border-t pt-2 flex justify-between text-sm font-bold">
                <span className="text-gray-900">Net Revenue (pre-tax)</span>
                <span>₹{profitReport.revenue.netRevenueBeforeTax.toLocaleString("en-IN", { maximumFractionDigits: 0 })}</span>
              </div>
            </CardContent>
          </Card>

          {/* Without payroll there is no labour cost, and the margin would look far too good */}
          {FEATURES.hr && <Card className="shadow-xs border-gray-100">
            <CardHeader><CardTitle className="text-base">Cost Analysis</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              <div className="flex justify-between text-sm">
                <span className="text-gray-500">Labour Cost</span>
                <span className="font-semibold">₹{profitReport.costs.labourCost.toLocaleString("en-IN", { maximumFractionDigits: 0 })}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-gray-500">Commissions</span>
                <span className="font-semibold">₹{profitReport.costs.commissions.toLocaleString("en-IN", { maximumFractionDigits: 0 })}</span>
              </div>
              <div className="border-t pt-2 flex justify-between text-sm font-bold">
                <span className="text-gray-900">Est. Margin</span>
                <span className="text-emerald-600">
                  {profitReport.revenue.totalRevenue > 0
                    ? (((profitReport.revenue.totalRevenue - profitReport.costs.labourCost - profitReport.costs.commissions) / profitReport.revenue.totalRevenue) * 100).toFixed(1)
                    : "0"}%
                </span>
              </div>
            </CardContent>
          </Card>}

          <Card className="shadow-xs border-gray-100">
            <CardHeader><CardTitle className="text-base">Online Orders</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              <div className="flex justify-between text-sm">
                <span className="text-gray-500">Order Count</span>
                <span className="font-semibold">{profitReport.online.orderCount}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-gray-500">Revenue</span>
                <span className="font-semibold">₹{profitReport.online.revenue.toLocaleString("en-IN", { maximumFractionDigits: 0 })}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-gray-500">Commissions Paid</span>
                <span className="font-semibold text-red-600">₹{profitReport.online.commissions.toLocaleString("en-IN", { maximumFractionDigits: 0 })}</span>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Inventory Low-Stock Table */}
      {inventoryReport && (
        <Card className="shadow-xs border-gray-100">
          <CardHeader className="bg-gray-50/50 border-b border-gray-100">
            <div className="flex items-center gap-2">
              <CalendarDays className="w-5 h-5 text-blue-600" />
              <div>
                <CardTitle className="text-base">Inventory Status</CardTitle>
                <CardDescription>
                  {inventoryReport.summary.lowStockItems} low-stock items · Total value ₹{inventoryReport.summary.totalInventoryValue.toLocaleString("en-IN", { maximumFractionDigits: 0 })}
                </CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow className="bg-gray-50 hover:bg-gray-50">
                  <TableHead>Item</TableHead>
                  <TableHead>Unit</TableHead>
                  <TableHead>Current Stock</TableHead>
                  <TableHead>Min Stock</TableHead>
                  <TableHead>Total Value</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {inventoryReport.items.filter(i => i.isLowStock).slice(0, 10).map(item => (
                  <TableRow key={item.id}>
                    <TableCell className="font-medium text-gray-900">{item.name}</TableCell>
                    <TableCell className="text-gray-500">{item.unit}</TableCell>
                    <TableCell className="font-mono text-gray-700">{item.currentStock}</TableCell>
                    <TableCell className="font-mono text-gray-500">{item.minimumStock}</TableCell>
                    <TableCell className="text-gray-900">₹{item.totalValue.toLocaleString("en-IN", { maximumFractionDigits: 0 })}</TableCell>
                    <TableCell>
                      <Badge variant="destructive" className="text-[10px]">Low Stock</Badge>
                    </TableCell>
                  </TableRow>
                ))}
                {inventoryReport.items.filter(i => i.isLowStock).length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="text-center text-gray-400 py-8">
                      All inventory items are at healthy levels.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
