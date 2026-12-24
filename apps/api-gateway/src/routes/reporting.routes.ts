/**
 * Gusto Cloud API Gateway — Reporting Routes
 *
 * Aggregated analytics and reports for the ERP dashboard.
 *
 * GET /api/v1/reports/sales          — Sales report (daily/weekly/monthly)
 * GET /api/v1/reports/inventory      — Inventory stock levels & low-stock alerts
 * GET /api/v1/reports/profitability  — Revenue vs. cost analysis
 * GET /api/v1/reports/dashboard      — Quick summary for dashboard widgets
 * GET /api/v1/reports/tally-export   — Tally XML daily sales summary (outletId, date)
 */

import type { FastifyInstance } from "fastify";
import { eq, and, desc, sql, lt, gte, lte, notInArray, type SQL } from "drizzle-orm";
import { z } from "zod";
import { getOrgTimeZone, localDayRange, localToday, weekStartKey } from "../utils/business-time.js";
import {
  salesReportQuerySchema,
  inventoryReportQuerySchema,
  profitabilityReportQuerySchema,
} from "@gusto/api-contracts";
import * as schema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import { getOrganizationId, requireMinRole } from "../middleware/auth.js";
import { heavyReport } from "../utils/heavy.js";
import { success, error } from "../utils/response.js";
import { buildTallyDailySummary, renderTallyXml, TallyExportError } from "../services/tally-export.js";

const tallyExportQuerySchema = z.object({
  outletId: z.string().uuid(),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD")
    .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), "This date does not exist"),
  company: z.string().trim().min(1).max(200).optional(),
});

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

interface SalesFigures {
  orderCount: number;
  totalRevenue: number;
  totalTax: number;
  totalDiscount: number;
  itemsSold: number;
}
const noSales = (): SalesFigures => ({ orderCount: 0, totalRevenue: 0, totalTax: 0, totalDiscount: 0, itemsSold: 0 });

function add(to: SalesFigures, from: SalesFigures): void {
  to.orderCount += from.orderCount;
  to.totalRevenue += from.totalRevenue;
  to.totalTax += from.totalTax;
  to.totalDiscount += from.totalDiscount;
  to.itemsSold += from.itemsSold;
}

const average = (s: SalesFigures) => (s.orderCount > 0 ? round2(s.totalRevenue / s.orderCount) : 0);

/**
 * Sales per branch and business-local day. The database adds them up: loading
 * a busy year's orders into this process would take gigabytes and stall
 * everybody else.
 */
async function salesPerDay(where: SQL | undefined, tz: string): Promise<(SalesFigures & { outletId: string; day: string })[]> {
  const { orders, orderItems } = schema;
  const day = sql<string>`to_char(${orders.createdAt} at time zone 'UTC' at time zone ${tz}, 'YYYY-MM-DD')`;
  const [money, items] = await Promise.all([
    db
      .select({
        outletId: orders.outletId,
        day,
        orderCount: sql<string>`count(*)`,
        totalRevenue: sql<string>`coalesce(sum(${orders.totalAmount}), 0)`,
        totalTax: sql<string>`coalesce(sum(${orders.taxAmount}), 0)`,
        totalDiscount: sql<string>`coalesce(sum(${orders.discountAmount}), 0)`,
      })
      .from(orders)
      .where(where)
      .groupBy(sql`1`, sql`2`),
    db
      .select({ outletId: orders.outletId, day, itemsSold: sql<string>`sum(${orderItems.quantity})` })
      .from(orders)
      .innerJoin(orderItems, eq(orderItems.orderId, orders.id))
      .where(where)
      .groupBy(sql`1`, sql`2`),
  ]);
  const sold = new Map(items.map((i) => [`${i.outletId} ${i.day}`, Number(i.itemsSold)]));
  return money.map((m) => ({
    outletId: m.outletId,
    day: m.day,
    orderCount: Number(m.orderCount),
    totalRevenue: Number(m.totalRevenue),
    totalTax: Number(m.totalTax),
    totalDiscount: Number(m.totalDiscount),
    itemsSold: sold.get(`${m.outletId} ${m.day}`) ?? 0,
  }));
}

/**
 * The ten best-selling dishes. By name: every branch has its own copy of the
 * menu, and the same dish at three branches is one best seller, not three.
 */
async function topSellers(where: SQL | undefined): Promise<{ name: string; quantity: number; revenue: number }[]> {
  const { orders, orderItems } = schema;
  const rows = await db
    .select({
      name: orderItems.menuItemName,
      quantity: sql<string>`sum(${orderItems.quantity})`,
      revenue: sql<string>`sum(${orderItems.unitPrice} * ${orderItems.quantity})`,
    })
    .from(orders)
    .innerJoin(orderItems, eq(orderItems.orderId, orders.id))
    .where(where)
    .groupBy(orderItems.menuItemName)
    .orderBy(desc(sql`3`))
    .limit(10);
  return rows.map((r) => ({ name: r.name, quantity: Number(r.quantity), revenue: round2(Number(r.revenue)) }));
}

/** How much of a month (YYYY-MM) lies between two days, 0…1. */
function shareOfMonth(month: string, startDate: string, endDate: string): number {
  const [year, m] = month.split("-").map(Number) as [number, number];
  const days = new Date(Date.UTC(year, m, 0)).getUTCDate();
  const first = startDate.slice(0, 7) < month ? 1 : Number(startDate.slice(8));
  const last = endDate.slice(0, 7) > month ? days : Number(endDate.slice(8));
  return Math.max(0, last - first + 1) / days;
}

export async function reportingRoutes(fastify: FastifyInstance) {
  fastify.addHook("preHandler", fastify.authenticate);

  // ─── Sales Report ───
  fastify.get(
    "/api/v1/reports/sales",
    { preHandler: [requireMinRole("MANAGER"), heavyReport] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const query = salesReportQuerySchema.parse(request.query);

      // Business-local calendar days (not the server's time zone)
      const tz = await getOrgTimeZone(orgId);
      const { start: startTs, endExclusive: endTs } = localDayRange(query.startDate, query.endDate, tz);

      // Get all completed orders in the date range
      const conditions = [
        eq(schema.orders.organizationId, orgId),
        eq(schema.orders.status, "COMPLETED"),
        gte(schema.orders.createdAt, startTs),
        lt(schema.orders.createdAt, endTs),
      ];

      if (query.outletId && query.outletId !== "all") {
        conditions.push(eq(schema.orders.outletId, query.outletId));
      }

      const [days, topSellingItems, outletRows] = await Promise.all([
        salesPerDay(and(...conditions), tz),
        topSellers(and(...conditions)),
        db
          .select({ id: schema.outlets.id, name: schema.outlets.name })
          .from(schema.outlets)
          .where(
            and(
              eq(schema.outlets.organizationId, orgId),
              query.outletId && query.outletId !== "all" ? eq(schema.outlets.id, query.outletId) : undefined
            )
          ),
      ]);

      const all = noSales();
      const byPeriod = new Map<string, SalesFigures>();
      // Branch-by-branch totals, so the owner can compare branches side by side
      const byBranch = new Map<string, SalesFigures>(outletRows.map((o) => [o.id, noSales()]));
      for (const d of days) {
        const period = query.groupBy === "day" ? d.day : query.groupBy === "week" ? `W-${weekStartKey(d.day)}` : d.day.slice(0, 7);
        if (!byPeriod.has(period)) byPeriod.set(period, noSales());
        add(all, d);
        add(byPeriod.get(period)!, d);
        const branch = byBranch.get(d.outletId);
        if (branch) add(branch, d);
      }

      const report = [...byPeriod.entries()]
        .map(([period, s]) => ({
          period,
          orderCount: s.orderCount,
          totalRevenue: round2(s.totalRevenue),
          totalTax: round2(s.totalTax),
          totalDiscount: round2(s.totalDiscount),
          avgOrderValue: average(s),
          itemsSold: s.itemsSold,
        }))
        .sort((a, b) => a.period.localeCompare(b.period));

      const summary = {
        totalOrders: all.orderCount,
        totalRevenue: round2(all.totalRevenue),
        totalTax: round2(all.totalTax),
        totalDiscount: round2(all.totalDiscount),
        avgOrderValue: average(all),
        totalItemsSold: all.itemsSold,
      };

      const byOutlet = outletRows
        .map((o) => {
          const s = byBranch.get(o.id)!;
          return {
            outletId: o.id,
            outletName: o.name,
            orderCount: s.orderCount,
            totalRevenue: round2(s.totalRevenue),
            avgOrderValue: average(s),
            itemsSold: s.itemsSold,
          };
        })
        .sort((a, b) => b.totalRevenue - a.totalRevenue);

      return reply.send(
        success({
          startDate: query.startDate,
          endDate: query.endDate,
          groupBy: query.groupBy,
          summary,
          breakdown: report,
          byOutlet,
          topSellingItems,
        })
      );
    }
  );

  // ─── Inventory Report ───
  fastify.get(
    "/api/v1/reports/inventory",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const query = inventoryReportQuerySchema.parse(request.query);

      const outletId = query.outletId && query.outletId !== "all" ? query.outletId : null;

      // Each branch holds its own stock; "all branches" adds them up and an
      // item counts as low when it is low at any branch.
      const [items, stockRows] = await Promise.all([
        db.query.inventoryItems.findMany({
          where: eq(schema.inventoryItems.organizationId, orgId),
          orderBy: (i, { asc }) => [asc(i.name)],
        }),
        db
          .select({
            inventoryItemId: schema.outletStock.inventoryItemId,
            outletId: schema.outletStock.outletId,
            outletName: schema.outlets.name,
            currentStock: schema.outletStock.currentStock,
            minimumStock: schema.outletStock.minimumStock,
          })
          .from(schema.outletStock)
          .innerJoin(schema.outlets, eq(schema.outlets.id, schema.outletStock.outletId))
          .where(
            and(
              eq(schema.outletStock.organizationId, orgId),
              outletId ? eq(schema.outletStock.outletId, outletId) : undefined
            )
          ),
      ]);

      const byItem = new Map<string, typeof stockRows>();
      for (const r of stockRows) {
        const known = byItem.get(r.inventoryItemId);
        if (known) known.push(r);
        else byItem.set(r.inventoryItemId, [r]);
      }

      const all = items.map((item) => {
        const rows = byItem.get(item.id) ?? [];
        const current = rows.reduce((sum, r) => sum + Number(r.currentStock), 0);
        const minimum = outletId
          ? Number(rows[0]?.minimumStock ?? item.minimumStock)
          : rows.reduce((sum, r) => sum + Number(r.minimumStock), 0);
        const lowAt = rows
          .filter((r) => Number(r.currentStock) <= Number(r.minimumStock))
          .map((r) => r.outletName);
        const isLowStock = outletId ? current <= minimum : lowAt.length > 0;
        const stockPercentage = minimum > 0 ? Math.round((current / minimum) * 100) : 100;
        return {
          id: item.id,
          organizationId: item.organizationId,
          name: item.name,
          unit: item.unit,
          expiryDate: item.expiryDate,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          currentStock: current,
          minimumStock: minimum,
          costPerUnit: Number(item.costPerUnit),
          totalValue: Math.round(current * Number(item.costPerUnit) * 100) / 100,
          isLowStock,
          lowAt,
          stockPercentage,
          byOutlet: outletId
            ? undefined
            : rows.map((r) => ({
                outletId: r.outletId,
                outletName: r.outletName,
                currentStock: Number(r.currentStock),
                minimumStock: Number(r.minimumStock),
              })),
        };
      });
      const formatted = query.lowStockOnly ? all.filter((i) => i.isLowStock) : all;

      const summary = {
        totalItems: formatted.length,
        lowStockItems: formatted.filter((i) => i.isLowStock).length,
        totalInventoryValue: Math.round(
          formatted.reduce((s, i) => s + i.totalValue, 0) * 100
        ) / 100,
      };

      return reply.send(
        success({
          summary,
          items: formatted,
        })
      );
    }
  );

  // ─── Profitability Report ───
  fastify.get(
    "/api/v1/reports/profitability",
    { preHandler: [requireMinRole("OWNER"), heavyReport] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const query = profitabilityReportQuerySchema.parse(request.query);

      // Business-local calendar days (not the server's time zone)
      const tz = await getOrgTimeZone(orgId);
      const { start: startTs, endExclusive: endTs } = localDayRange(query.startDate, query.endDate, tz);

      // Revenue from completed orders
      const orderConditions = [
        eq(schema.orders.organizationId, orgId),
        eq(schema.orders.status, "COMPLETED"),
        gte(schema.orders.createdAt, startTs),
        lt(schema.orders.createdAt, endTs),
      ];

      if (query.outletId && query.outletId !== "all") {
        orderConditions.push(eq(schema.orders.outletId, query.outletId));
      }

      const { orders } = schema;
      const [[money], topItems] = await Promise.all([
        db
          .select({
            orderCount: sql<string>`count(*)`,
            totalRevenue: sql<string>`coalesce(sum(${orders.totalAmount}), 0)`,
            totalTax: sql<string>`coalesce(sum(${orders.taxAmount}), 0)`,
            totalDiscounts: sql<string>`coalesce(sum(${orders.discountAmount}), 0)`,
          })
          .from(orders)
          .where(and(...orderConditions)),
        topSellers(and(...orderConditions)),
      ]);
      const orderCount = Number(money!.orderCount);
      const totalRevenue = Number(money!.totalRevenue);
      const totalTax = Number(money!.totalTax);
      const totalDiscounts = Number(money!.totalDiscounts);

      // Payroll costs for the period
      const payrollConditions = [
        eq(schema.payrolls.organizationId, orgId),
        gte(schema.payrolls.month, query.startDate.slice(0, 7)),
        lte(schema.payrolls.month, query.endDate.slice(0, 7)),
      ];

      if (query.outletId && query.outletId !== "all") {
        payrollConditions.push(eq(schema.payrolls.outletId, query.outletId));
      }

      const payrollCosts = await db
        .select({ month: schema.payrolls.month, total: sql<string>`sum(${schema.payrolls.netSalary})` })
        .from(schema.payrolls)
        .where(and(...payrollConditions))
        .groupBy(schema.payrolls.month);

      // Half a month's report carries half of that month's salaries
      const totalLabourCost = payrollCosts.reduce(
        (s, p) => s + Number(p.total) * shareOfMonth(p.month, query.startDate, query.endDate),
        0
      );

      // Online order commissions
      const onlineConditions = [
        eq(schema.onlineOrders.organizationId, orgId),
        gte(schema.onlineOrders.createdAt, startTs),
        lt(schema.onlineOrders.createdAt, endTs),
        // Refused and cancelled orders bring in nothing and cost no commission
        notInArray(schema.onlineOrders.status, ["REJECTED", "CANCELLED"]),
      ];

      if (query.outletId && query.outletId !== "all") {
        onlineConditions.push(eq(schema.onlineOrders.outletId, query.outletId));
      }

      const [online] = await db
        .select({
          orderCount: sql<string>`count(*)`,
          revenue: sql<string>`coalesce(sum(${schema.onlineOrders.totalAmount}), 0)`,
          commissions: sql<string>`coalesce(sum(${schema.onlineOrders.commissionAmount}), 0)`,
        })
        .from(schema.onlineOrders)
        .where(and(...onlineConditions));
      const totalCommissions = Number(online!.commissions);
      const onlineRevenue = Number(online!.revenue);

      const netRevenueBeforeTax = totalRevenue - totalTax;

      return reply.send(
        success({
          period: {
            startDate: query.startDate,
            endDate: query.endDate,
          },
          revenue: {
            totalRevenue: Math.round(totalRevenue * 100) / 100,
            totalTax: Math.round(totalTax * 100) / 100,
            totalDiscounts: Math.round(totalDiscounts * 100) / 100,
            netRevenueBeforeTax:
              Math.round(netRevenueBeforeTax * 100) / 100,
            orderCount,
            avgOrderValue: orderCount > 0 ? round2(totalRevenue / orderCount) : 0,
          },
          online: {
            orderCount: Number(online!.orderCount),
            revenue: Math.round(onlineRevenue * 100) / 100,
            commissions: Math.round(totalCommissions * 100) / 100,
          },
          costs: {
            labourCost: Math.round(totalLabourCost * 100) / 100,
            commissions: Math.round(totalCommissions * 100) / 100,
          },
          topSellingItems: topItems,
        })
      );
    }
  );

  // ─── Dashboard Quick Summary ───
  fastify.get(
    "/api/v1/reports/dashboard",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const { outletId } = request.query as { outletId?: string };

      // "Today" in the restaurant's time zone
      const tz = await getOrgTimeZone(orgId);
      const { start: todayStart, endExclusive: todayEnd } = localDayRange(localToday(tz), localToday(tz), tz);

      // Today's orders
      const orderConditions = [
        eq(schema.orders.organizationId, orgId),
        gte(schema.orders.createdAt, todayStart),
        lt(schema.orders.createdAt, todayEnd),
      ];

      if (outletId && outletId !== "all") {
        orderConditions.push(eq(schema.orders.outletId, outletId));
      }

      const { orders, attendances } = schema;
      const [today] = await db
        .select({
          totalOrders: sql<string>`count(*)`,
          completed: sql<string>`count(*) filter (where ${orders.status} = 'COMPLETED')`,
          active: sql<string>`count(*) filter (where ${orders.status} not in ('COMPLETED', 'CANCELLED'))`,
          revenue: sql<string>`coalesce(sum(${orders.totalAmount}) filter (where ${orders.status} = 'COMPLETED'), 0)`,
        })
        .from(orders)
        .where(and(...orderConditions));

      // Low stock count
      // Items running low (at the chosen branch, or at any branch)
      const lowStockItems = await db
        .selectDistinct({ id: schema.outletStock.inventoryItemId })
        .from(schema.outletStock)
        .where(
          and(
            eq(schema.outletStock.organizationId, orgId),
            outletId && outletId !== "all" ? eq(schema.outletStock.outletId, outletId) : undefined,
            sql`${schema.outletStock.currentStock} <= ${schema.outletStock.minimumStock}`
          )
        );

      // Today's attendance
      const todayDate = localToday(tz);
      const attendanceConditions = [
        eq(schema.attendances.organizationId, orgId),
        eq(schema.attendances.date, todayDate),
      ];

      if (outletId && outletId !== "all") {
        attendanceConditions.push(eq(schema.attendances.outletId, outletId));
      }

      const [staff] = await db
        .select({
          checkedIn: sql<string>`count(*)`,
          present: sql<string>`count(*) filter (where ${attendances.status} = 'PRESENT')`,
        })
        .from(attendances)
        .where(and(...attendanceConditions));

      // Pending online orders
      const onlineConditions = [
        eq(schema.onlineOrders.organizationId, orgId),
        eq(schema.onlineOrders.status, "RECEIVED"),
      ];

      if (outletId && outletId !== "all") {
        onlineConditions.push(eq(schema.onlineOrders.outletId, outletId));
      }

      const pendingOnlineOrders = await db.$count(schema.onlineOrders, and(...onlineConditions));

      return reply.send(
        success({
          today: {
            totalOrders: Number(today!.totalOrders),
            activeOrders: Number(today!.active),
            revenue: round2(Number(today!.revenue)),
            completedOrders: Number(today!.completed),
          },
          alerts: {
            lowStockItems: lowStockItems.length,
            pendingOnlineOrders,
          },
          staff: {
            presentToday: Number(staff!.present),
            totalCheckedIn: Number(staff!.checkedIn),
          },
        })
      );
    }
  );

  // ─── Tally Accounting Export (XML) ───
  fastify.get(
    "/api/v1/reports/tally-export",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const parsed = tallyExportQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.status(400).send(error(parsed.error.issues[0]?.message ?? "Invalid query"));
      }
      const { outletId, date, company } = parsed.data;

      try {
        const summary = await buildTallyDailySummary(orgId, outletId, date);
        const xml = renderTallyXml(summary, { companyName: company });
        const safeName = summary.outlet.name.replace(/[^A-Za-z0-9_-]+/g, "_");
        return reply
          .header("Content-Type", "application/xml; charset=utf-8")
          .header("Content-Disposition", `attachment; filename="Tally_${safeName}_${date}.xml"`)
          .header("X-Tally-Voucher-Count", String(summary.vouchers.length))
          .send(xml);
      } catch (err) {
        if (err instanceof TallyExportError) {
          return reply.status(err.statusCode).send(error(err.message));
        }
        throw err;
      }
    }
  );
}
