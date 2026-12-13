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
import { eq, and, sql, lt, gte } from "drizzle-orm";
import { z } from "zod";
import { getOrgTimeZone, localDayRange, localDateKey, localToday, localWeekStartKey } from "../utils/business-time.js";
import {
  salesReportQuerySchema,
  inventoryReportQuerySchema,
  profitabilityReportQuerySchema,
} from "@gusto/api-contracts";
import * as schema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import { getOrganizationId, requireMinRole } from "../middleware/auth.js";
import { success, error } from "../utils/response.js";
import { buildTallyDailySummary, renderTallyXml, TallyExportError } from "../services/tally-export.js";

const tallyExportQuerySchema = z.object({
  outletId: z.string().uuid(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD"),
  company: z.string().trim().min(1).max(200).optional(),
});

export async function reportingRoutes(fastify: FastifyInstance) {
  fastify.addHook("preHandler", fastify.authenticate);

  // ─── Sales Report ───
  fastify.get(
    "/api/v1/reports/sales",
    { preHandler: [requireMinRole("MANAGER")] },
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

      const orders = await db.query.orders.findMany({
        where: and(...conditions),
        with: { items: true },
      });

      // Aggregate by date grouping
      const grouped = new Map<
        string,
        {
          period: string;
          orderCount: number;
          totalRevenue: number;
          totalTax: number;
          totalDiscount: number;
          avgOrderValue: number;
          itemsSold: number;
        }
      >();

      for (const order of orders) {
        let periodKey: string;

        if (query.groupBy === "day") {
          periodKey = localDateKey(order.createdAt, tz);
        } else if (query.groupBy === "week") {
          periodKey = `W-${localWeekStartKey(order.createdAt, tz)}`;
        } else {
          // month
          periodKey = localDateKey(order.createdAt, tz).slice(0, 7);
        }

        const existing = grouped.get(periodKey) || {
          period: periodKey,
          orderCount: 0,
          totalRevenue: 0,
          totalTax: 0,
          totalDiscount: 0,
          avgOrderValue: 0,
          itemsSold: 0,
        };

        existing.orderCount += 1;
        existing.totalRevenue += Number(order.totalAmount);
        existing.totalTax += Number(order.taxAmount);
        existing.totalDiscount += Number(order.discountAmount);
        existing.itemsSold += order.items.reduce(
          (sum, item) => sum + item.quantity,
          0
        );

        grouped.set(periodKey, existing);
      }

      // Calculate averages
      const report = Array.from(grouped.values())
        .map((g) => ({
          ...g,
          totalRevenue: Math.round(g.totalRevenue * 100) / 100,
          totalTax: Math.round(g.totalTax * 100) / 100,
          totalDiscount: Math.round(g.totalDiscount * 100) / 100,
          avgOrderValue:
            g.orderCount > 0
              ? Math.round((g.totalRevenue / g.orderCount) * 100) / 100
              : 0,
        }))
        .sort((a, b) => a.period.localeCompare(b.period));

      // Summary totals
      const summary = {
        totalOrders: orders.length,
        totalRevenue:
          Math.round(
            orders.reduce((s, o) => s + Number(o.totalAmount), 0) * 100
          ) / 100,
        totalTax:
          Math.round(
            orders.reduce((s, o) => s + Number(o.taxAmount), 0) * 100
          ) / 100,
        totalDiscount:
          Math.round(
            orders.reduce((s, o) => s + Number(o.discountAmount), 0) * 100
          ) / 100,
        avgOrderValue: 0 as number,
        totalItemsSold: orders.reduce(
          (s, o) => s + o.items.reduce((is, i) => is + i.quantity, 0),
          0
        ),
      };
      summary.avgOrderValue =
        summary.totalOrders > 0
          ? Math.round(
              (summary.totalRevenue / summary.totalOrders) * 100
            ) / 100
          : 0;

      // Branch-by-branch totals, so the owner can compare branches side by side
      const outletRows = await db
        .select({ id: schema.outlets.id, name: schema.outlets.name })
        .from(schema.outlets)
        .where(
          query.outletId && query.outletId !== "all"
            ? and(eq(schema.outlets.organizationId, orgId), eq(schema.outlets.id, query.outletId))
            : eq(schema.outlets.organizationId, orgId)
        );
      const byOutlet = outletRows
        .map((o) => {
          const branchOrders = orders.filter((ord) => ord.outletId === o.id);
          const revenue = branchOrders.reduce((s, ord) => s + Number(ord.totalAmount), 0);
          return {
            outletId: o.id,
            outletName: o.name,
            orderCount: branchOrders.length,
            totalRevenue: Math.round(revenue * 100) / 100,
            avgOrderValue: branchOrders.length > 0 ? Math.round((revenue / branchOrders.length) * 100) / 100 : 0,
            itemsSold: branchOrders.reduce((s, ord) => s + ord.items.reduce((is, i) => is + i.quantity, 0), 0),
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

      const all = items.map((item) => {
        const rows = stockRows.filter((r) => r.inventoryItemId === item.id);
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
    { preHandler: [requireMinRole("OWNER")] },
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

      const orders = await db.query.orders.findMany({
        where: and(...orderConditions),
        with: { items: true },
      });

      const totalRevenue = orders.reduce(
        (s, o) => s + Number(o.totalAmount),
        0
      );
      const totalTax = orders.reduce(
        (s, o) => s + Number(o.taxAmount),
        0
      );
      const totalDiscounts = orders.reduce(
        (s, o) => s + Number(o.discountAmount),
        0
      );

      // Estimated food cost based on recipes
      // For now, calculate using item-level cost estimates
      // In a future phase, this should deduct from recipe ingredient costs
      const itemsSold: { name: string; quantity: number; revenue: number }[] =
        [];
      const itemMap = new Map<
        string,
        { name: string; quantity: number; revenue: number }
      >();

      for (const order of orders) {
        for (const item of order.items) {
          const key = item.menuItemId;
          const existing = itemMap.get(key) || {
            name: item.menuItemName,
            quantity: 0,
            revenue: 0,
          };
          existing.quantity += item.quantity;
          existing.revenue += Number(item.unitPrice) * item.quantity;
          itemMap.set(key, existing);
        }
      }

      const topItems = Array.from(itemMap.values())
        .sort((a, b) => b.revenue - a.revenue)
        .slice(0, 10)
        .map((i) => ({
          ...i,
          revenue: Math.round(i.revenue * 100) / 100,
        }));

      // Payroll costs for the period
      const payrollConditions = [
        eq(schema.payrolls.organizationId, orgId),
      ];

      if (query.outletId && query.outletId !== "all") {
        payrollConditions.push(eq(schema.payrolls.outletId, query.outletId));
      }

      const payrollCosts = await db.query.payrolls.findMany({
        where: and(...payrollConditions),
      });

      const totalLabourCost = payrollCosts.reduce(
        (s, p) => s + Number(p.netSalary),
        0
      );

      // Online order commissions
      const onlineConditions = [
        eq(schema.onlineOrders.organizationId, orgId),
        gte(schema.onlineOrders.createdAt, startTs),
        lt(schema.onlineOrders.createdAt, endTs),
      ];

      if (query.outletId && query.outletId !== "all") {
        onlineConditions.push(eq(schema.onlineOrders.outletId, query.outletId));
      }

      const onlineOrders = await db.query.onlineOrders.findMany({
        where: and(...onlineConditions),
      });

      const totalCommissions = onlineOrders.reduce(
        (s, o) => s + Number(o.commissionAmount),
        0
      );
      const onlineRevenue = onlineOrders.reduce(
        (s, o) => s + Number(o.totalAmount),
        0
      );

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
            orderCount: orders.length,
            avgOrderValue:
              orders.length > 0
                ? Math.round(
                    (totalRevenue / orders.length) * 100
                  ) / 100
                : 0,
          },
          online: {
            orderCount: onlineOrders.length,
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

      const todayOrders = await db.query.orders.findMany({
        where: and(...orderConditions),
      });

      const todayRevenue = todayOrders
        .filter((o) => o.status === "COMPLETED")
        .reduce((s, o) => s + Number(o.totalAmount), 0);

      const activeOrders = todayOrders.filter(
        (o) =>
          o.status !== "COMPLETED" &&
          o.status !== "CANCELLED"
      ).length;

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

      const todayAttendance = await db.query.attendances.findMany({
        where: and(...attendanceConditions),
      });

      // Pending online orders
      const onlineConditions = [
        eq(schema.onlineOrders.organizationId, orgId),
        eq(schema.onlineOrders.status, "RECEIVED"),
      ];

      if (outletId && outletId !== "all") {
        onlineConditions.push(eq(schema.onlineOrders.outletId, outletId));
      }

      const pendingOnline = await db.query.onlineOrders.findMany({
        where: and(...onlineConditions),
      });

      return reply.send(
        success({
          today: {
            totalOrders: todayOrders.length,
            activeOrders,
            revenue: Math.round(todayRevenue * 100) / 100,
            completedOrders: todayOrders.filter(
              (o) => o.status === "COMPLETED"
            ).length,
          },
          alerts: {
            lowStockItems: lowStockItems.length,
            pendingOnlineOrders: pendingOnline.length,
          },
          staff: {
            presentToday: todayAttendance.filter(
              (a) => a.status === "PRESENT"
            ).length,
            totalCheckedIn: todayAttendance.length,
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
