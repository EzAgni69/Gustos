/**
 * Gusto Cloud API Gateway — HR Routes
 *
 * Shift management, attendance tracking, and payroll.
 *
 * ─── Shifts ───
 * GET    /api/v1/hr/shifts       — List shifts for an outlet
 * POST   /api/v1/hr/shifts       — Create shift
 * PUT    /api/v1/hr/shifts/:id   — Update shift
 * DELETE /api/v1/hr/shifts/:id   — Delete shift
 *
 * ─── Attendance ───
 * GET   /api/v1/hr/attendance           — List attendance records
 * POST  /api/v1/hr/attendance           — Create attendance record
 * PUT   /api/v1/hr/attendance/:id       — Update attendance record
 * POST  /api/v1/hr/attendance/clock-in  — Clock in
 * POST  /api/v1/hr/attendance/clock-out — Clock out
 *
 * ─── Payroll ───
 * GET   /api/v1/hr/payrolls           — List payrolls
 * POST  /api/v1/hr/payrolls/generate  — Generate payroll for month
 * GET   /api/v1/hr/payrolls/:id       — Get payroll details
 * PUT   /api/v1/hr/payrolls/:id       — Update payroll
 * PATCH /api/v1/hr/payrolls/:id/status — Approve / Mark paid
 */

import type { FastifyInstance } from "fastify";
import { eq, and, count, between, inArray } from "drizzle-orm";
import {
  createShiftSchema,
  updateShiftSchema,
  listShiftsQuerySchema,
  createAttendanceSchema,
  updateAttendanceSchema,
  clockInSchema,
  clockOutSchema,
  listAttendanceQuerySchema,
  generatePayrollSchema,
  updatePayrollSchema,
  listPayrollsQuerySchema,
} from "@gusto/api-contracts";
import * as schema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import { getOrganizationId, requireMinRole } from "../middleware/auth.js";
import { inBranch } from "../utils/branch-scope.js";
import { success, paginated, error } from "../utils/response.js";
import { getOrgTimeZone, localToday } from "../utils/business-time.js";
import { workedHours } from "../utils/attendance.js";
import { STAFF_COLUMNS } from "../utils/columns.js";
import { HttpError } from "../utils/http-error.js";
import { lockFor, type Tx } from "../utils/locks.js";
import { requireOutlet } from "../utils/outlets.js";

/** The staff member and shift must belong to the branch the attendance is for. */
async function checkAttendance(orgId: string, body: { userId: string; outletId: string; shiftId?: string | null }): Promise<void> {
  const [, user, shift] = await Promise.all([
    requireOutlet(orgId, body.outletId),
    db.query.users.findFirst({
      where: and(eq(schema.users.id, body.userId), eq(schema.users.organizationId, orgId)),
      columns: { outletId: true },
    }),
    body.shiftId
      ? db.query.shifts.findFirst({
          where: and(eq(schema.shifts.id, body.shiftId), eq(schema.shifts.outletId, body.outletId)),
          columns: { id: true },
        })
      : null,
  ]);
  // Head-office staff have no branch and may work at any of them
  if (!user || (user.outletId && user.outletId !== body.outletId)) throw new HttpError(400, "Staff member not found in this outlet");
  if (body.shiftId && !shift) throw new HttpError(400, "Shift not found in this outlet");
}

/** One attendance record per person per day, also when the button is pressed twice. */
async function reserveDay(tx: Tx, orgId: string, userId: string, date: string, message: string): Promise<void> {
  await lockFor(tx, "attendance", userId, date);
  const existing = await tx.query.attendances.findFirst({
    where: and(eq(schema.attendances.organizationId, orgId), eq(schema.attendances.userId, userId), eq(schema.attendances.date, date)),
    columns: { id: true },
  });
  if (existing) throw new HttpError(409, message);
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** What is taken off a monthly salary for the days not worked. */
const absenceDeduction = (baseSalary: number, daysWorked: number, totalDays: number) =>
  totalDays > 0 ? round2(baseSalary * (1 - Math.min(daysWorked, totalDays) / totalDays)) : 0;

export async function hrRoutes(fastify: FastifyInstance) {
  fastify.addHook("preHandler", fastify.authenticate);

  // ═══════════════════════════════════
  // ─── Shifts ───
  // ═══════════════════════════════════

  // List shifts
  fastify.get(
    "/api/v1/hr/shifts",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const query = listShiftsQuerySchema.parse(request.query);

      const shifts = await db.query.shifts.findMany({
        where: and(
          eq(schema.shifts.organizationId, orgId), inBranch(request, schema.shifts.outletId),
          eq(schema.shifts.outletId, query.outletId)
        ),
        orderBy: (s, { asc }) => [asc(s.startTime)],
      });

      return reply.send(success(shifts));
    }
  );

  // Create shift
  fastify.post(
    "/api/v1/hr/shifts",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const body = createShiftSchema.parse(request.body);
      await requireOutlet(orgId, body.outletId);

      const results = await db
        .insert(schema.shifts)
        .values({
          organizationId: orgId,
          ...body,
        })
        .returning();
      const shift = results[0]!;

      return reply.status(201).send(success(shift, "Shift created"));
    }
  );

  // Update shift
  fastify.put(
    "/api/v1/hr/shifts/:id",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);
      const body = updateShiftSchema.parse(request.body);

      const results = await db
        .update(schema.shifts)
        .set({ ...body, updatedAt: new Date() })
        .where(
          and(
            eq(schema.shifts.id, id),
            eq(schema.shifts.organizationId, orgId), inBranch(request, schema.shifts.outletId)
          )
        )
        .returning();

      if (results.length === 0) {
        return reply.status(404).send(error("Shift not found"));
      }

      return reply.send(success(results[0], "Shift updated"));
    }
  );

  // Delete shift
  fastify.delete(
    "/api/v1/hr/shifts/:id",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);

      const results = await db
        .delete(schema.shifts)
        .where(
          and(
            eq(schema.shifts.id, id),
            eq(schema.shifts.organizationId, orgId), inBranch(request, schema.shifts.outletId)
          )
        )
        .returning();

      if (results.length === 0) {
        return reply.status(404).send(error("Shift not found"));
      }

      return reply.send(success(null, "Shift deleted"));
    }
  );

  // ═══════════════════════════════════
  // ─── Attendance ───
  // ═══════════════════════════════════

  // List attendance
  fastify.get(
    "/api/v1/hr/attendance",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const query = listAttendanceQuerySchema.parse(request.query);

      const conditions = [
        eq(schema.attendances.organizationId, orgId), inBranch(request, schema.attendances.outletId),
        eq(schema.attendances.outletId, query.outletId),
      ];

      if (query.userId) {
        conditions.push(eq(schema.attendances.userId, query.userId));
      }
      if (query.date) {
        conditions.push(eq(schema.attendances.date, query.date));
      }
      if (query.month) {
        // Filter by month prefix — e.g. "2026-07" matches "2026-07-01" thru "2026-07-31"
        const startDate = `${query.month}-01`;
        const endDate = `${query.month}-31`;
        conditions.push(between(schema.attendances.date, startDate, endDate));
      }
      if (query.status) {
        conditions.push(eq(schema.attendances.status, query.status));
      }

      const where = and(...conditions);

      const [records, totalResult] = await Promise.all([
        db.query.attendances.findMany({
          where,
          limit: query.limit,
          offset: (query.page - 1) * query.limit,
          orderBy: (a, { desc }) => [desc(a.date), desc(a.id)],
          with: { user: { columns: STAFF_COLUMNS }, shift: true },
        }),
        db.select({ count: count() }).from(schema.attendances).where(where),
      ]);

      const total = totalResult[0]?.count ?? 0;
      const formatted = records.map((r) => ({
        ...r,
        hoursWorked: r.hoursWorked ? Number(r.hoursWorked) : null,
        overtimeHours: Number(r.overtimeHours),
      }));

      return reply.send(paginated(formatted, total, query.page, query.limit));
    }
  );

  // Create attendance record
  fastify.post(
    "/api/v1/hr/attendance",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const body = createAttendanceSchema.parse(request.body);

      await checkAttendance(orgId, body);

      const hours = workedHours(body.clockIn, body.clockOut);
      const results = await db.transaction(async (tx) => {
        await reserveDay(tx, orgId, body.userId, body.date, "Attendance record already exists for this date");
        return tx
          .insert(schema.attendances)
          .values({ organizationId: orgId, ...body, ...hours })
          .returning();
      });

      return reply
        .status(201)
        .send(success(results[0], "Attendance recorded"));
    }
  );

  // Update attendance
  fastify.put(
    "/api/v1/hr/attendance/:id",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);
      const body = updateAttendanceSchema.parse(request.body);

      const existing = await db.query.attendances.findFirst({
        where: and(eq(schema.attendances.id, id), eq(schema.attendances.organizationId, orgId), inBranch(request, schema.attendances.outletId)),
      });
      if (!existing) return reply.status(404).send(error("Attendance record not found"));

      const updateData: Record<string, unknown> = {
        ...body,
        updatedAt: new Date(),
      };

      // Also when only one of the two times was corrected
      if (body.clockIn !== undefined || body.clockOut !== undefined) {
        Object.assign(
          updateData,
          workedHours(
            body.clockIn === undefined ? existing.clockIn : body.clockIn,
            body.clockOut === undefined ? existing.clockOut : body.clockOut
          )
        );
      }

      const results = await db
        .update(schema.attendances)
        .set(updateData)
        .where(
          and(
            eq(schema.attendances.id, id),
            eq(schema.attendances.organizationId, orgId), inBranch(request, schema.attendances.outletId)
          )
        )
        .returning();

      if (results.length === 0) {
        return reply.status(404).send(error("Attendance record not found"));
      }

      return reply.send(success(results[0], "Attendance updated"));
    }
  );

  // Clock In
  fastify.post(
    "/api/v1/hr/attendance/clock-in",
    { preHandler: [requireMinRole("WAITER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const body = clockInSchema.parse(request.body);
      // Attendance day in the restaurant's time zone (a 1am IST clock-in is "today", not yesterday)
      const today = localToday(await getOrgTimeZone(orgId));

      await checkAttendance(orgId, body);

      const results = await db.transaction(async (tx) => {
        await reserveDay(tx, orgId, body.userId, today, "Already clocked in for today");
        return tx
          .insert(schema.attendances)
          .values({
            organizationId: orgId,
            userId: body.userId,
            outletId: body.outletId,
            shiftId: body.shiftId || null,
            date: today,
            status: "PRESENT",
            clockIn: new Date(),
          })
          .returning();
      });

      return reply
        .status(201)
        .send(success(results[0], "Clocked in successfully"));
    }
  );

  // Clock Out
  fastify.post(
    "/api/v1/hr/attendance/clock-out",
    { preHandler: [requireMinRole("WAITER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const body = clockOutSchema.parse(request.body);

      const attendance = await db.query.attendances.findFirst({
        where: and(
          eq(schema.attendances.id, body.attendanceId),
          eq(schema.attendances.organizationId, orgId), inBranch(request, schema.attendances.outletId)
        ),
      });

      if (!attendance) {
        return reply.status(404).send(error("Attendance record not found"));
      }

      if (attendance.clockOut) {
        return reply.status(400).send(error("Already clocked out"));
      }

      const clockOut = new Date();
      const results = await db
        .update(schema.attendances)
        .set({
          clockOut,
          ...workedHours(attendance.clockIn, clockOut),
          updatedAt: new Date(),
        })
        .where(eq(schema.attendances.id, body.attendanceId))
        .returning();

      return reply.send(success(results[0], "Clocked out successfully"));
    }
  );

  // ═══════════════════════════════════
  // ─── Payroll ───
  // ═══════════════════════════════════

  // List payrolls
  fastify.get(
    "/api/v1/hr/payrolls",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const query = listPayrollsQuerySchema.parse(request.query);

      const conditions = [eq(schema.payrolls.organizationId, orgId), inBranch(request, schema.payrolls.outletId)];

      if (query.outletId) {
        conditions.push(eq(schema.payrolls.outletId, query.outletId));
      }
      if (query.userId) {
        conditions.push(eq(schema.payrolls.userId, query.userId));
      }
      if (query.month) {
        conditions.push(eq(schema.payrolls.month, query.month));
      }
      if (query.status) {
        conditions.push(eq(schema.payrolls.status, query.status));
      }

      const where = and(...conditions);

      const [payrolls, totalResult] = await Promise.all([
        db.query.payrolls.findMany({
          where,
          limit: query.limit,
          offset: (query.page - 1) * query.limit,
          orderBy: (p, { desc }) => [desc(p.createdAt), desc(p.id)],
          with: { user: { columns: STAFF_COLUMNS } },
        }),
        db.select({ count: count() }).from(schema.payrolls).where(where),
      ]);

      const total = totalResult[0]?.count ?? 0;
      const formatted = payrolls.map((p) => ({
        ...p,
        baseSalary: Number(p.baseSalary),
        overtimeHours: Number(p.overtimeHours),
        overtimeRate: Number(p.overtimeRate),
        deductions: Number(p.deductions),
        bonus: Number(p.bonus),
        netSalary: Number(p.netSalary),
      }));

      return reply.send(paginated(formatted, total, query.page, query.limit));
    }
  );

  // Generate payroll for a month
  fastify.post(
    "/api/v1/hr/payrolls/generate",
    { preHandler: [requireMinRole("OWNER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const body = generatePayrollSchema.parse(request.body);

      // Get employees for the outlet
      const userConditions = [
        eq(schema.users.organizationId, orgId), inBranch(request, schema.users.outletId),
        eq(schema.users.outletId, body.outletId),
        eq(schema.users.isActive, true),
      ];

      if (body.userId) {
        userConditions.push(eq(schema.users.id, body.userId));
      }

      const employees = await db.query.users.findMany({
        where: and(...userConditions),
      });

      if (employees.length === 0) {
        return reply
          .status(404)
          .send(error("No active employees found for this outlet"));
      }

      // Calculate working days in the month
      const [year, month] = body.month.split("-").map(Number) as [number, number];
      const daysInMonth = new Date(year, month, 0).getDate();
      // Rough estimate: exclude Sundays
      const totalWorkingDays = Math.round(daysInMonth * (6 / 7));

      const ids = employees.map((e) => e.id);
      const startDate = `${body.month}-01`;
      const endDate = `${body.month}-${String(daysInMonth).padStart(2, "0")}`;

      const generated = await db.transaction(async (tx) => {
        // One run at a time, so nobody gets the same month's salary twice
        await lockFor(tx, "payroll", orgId, body.month);
        const [done, attendance] = await Promise.all([
          tx
            .select({ userId: schema.payrolls.userId })
            .from(schema.payrolls)
            .where(and(eq(schema.payrolls.organizationId, orgId), inArray(schema.payrolls.userId, ids), eq(schema.payrolls.month, body.month))),
          tx
            .select({ userId: schema.attendances.userId, status: schema.attendances.status, overtimeHours: schema.attendances.overtimeHours })
            .from(schema.attendances)
            .where(
              and(
                inArray(schema.attendances.userId, ids),
                eq(schema.attendances.outletId, body.outletId),
                between(schema.attendances.date, startDate, endDate)
              )
            ),
        ]);
        const alreadyPaid = new Set(done.map((d) => d.userId));

        const rows = employees
          .filter((e) => !alreadyPaid.has(e.id))
          .map((employee) => {
            const records = attendance.filter((a) => a.userId === employee.id);
            const daysWorked = records.filter((a) => a.status === "PRESENT" || a.status === "HALF_DAY").length;
            const overtimeHours = records.reduce((sum, a) => sum + Number(a.overtimeHours || 0), 0);

            // Default base salary placeholder — should come from employee profile
            // in a future iteration
            const baseSalary = 25000;
            const deductions = absenceDeduction(baseSalary, daysWorked, totalWorkingDays);
            return {
              organizationId: orgId,
              userId: employee.id,
              outletId: body.outletId,
              month: body.month,
              baseSalary: String(baseSalary),
              daysWorked,
              totalDays: totalWorkingDays,
              overtimeHours: String(round2(overtimeHours)),
              overtimeRate: "0",
              deductions: String(deductions),
              bonus: "0",
              netSalary: String(round2(baseSalary - deductions)),
              status: "CALCULATED" as const,
            };
          });
        return rows.length > 0 ? tx.insert(schema.payrolls).values(rows).returning() : [];
      });

      return reply.send(
        success(
          { generated: generated.length, payrolls: generated },
          `Payroll generated for ${generated.length} employees`
        )
      );
    }
  );

  // Get payroll details
  fastify.get(
    "/api/v1/hr/payrolls/:id",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);

      const payroll = await db.query.payrolls.findFirst({
        where: and(
          eq(schema.payrolls.id, id),
          eq(schema.payrolls.organizationId, orgId), inBranch(request, schema.payrolls.outletId)
        ),
        with: { user: { columns: STAFF_COLUMNS } },
      });

      if (!payroll) {
        return reply.status(404).send(error("Payroll not found"));
      }

      return reply.send(
        success({
          ...payroll,
          baseSalary: Number(payroll.baseSalary),
          overtimeHours: Number(payroll.overtimeHours),
          overtimeRate: Number(payroll.overtimeRate),
          deductions: Number(payroll.deductions),
          bonus: Number(payroll.bonus),
          netSalary: Number(payroll.netSalary),
        })
      );
    }
  );

  // Update payroll
  fastify.put(
    "/api/v1/hr/payrolls/:id",
    { preHandler: [requireMinRole("OWNER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);
      const body = updatePayrollSchema.parse(request.body);

      const results = await db.transaction(async (tx) => {
        const [existing] = await tx
          .select()
          .from(schema.payrolls)
          .where(and(eq(schema.payrolls.id, id), eq(schema.payrolls.organizationId, orgId), inBranch(request, schema.payrolls.outletId)))
          .for("update");
        if (!existing) throw new HttpError(404, "Payroll not found");
        if (existing.status === "PAID") throw new HttpError(400, "Cannot modify a paid payroll");

        const baseSalary = body.baseSalary ?? Number(existing.baseSalary);
        // The stored deductions already contain the days not worked. A new base
        // salary changes that part; anything else that was deducted stays.
        const deductions =
          body.deductions ??
          round2(
            Number(existing.deductions) -
              absenceDeduction(Number(existing.baseSalary), existing.daysWorked, existing.totalDays) +
              absenceDeduction(baseSalary, existing.daysWorked, existing.totalDays)
          );
        const bonus = body.bonus ?? Number(existing.bonus);
        const overtimeRate = body.overtimeRate ?? Number(existing.overtimeRate);
        const netSalary = round2(baseSalary - deductions + bonus + overtimeRate * Number(existing.overtimeHours));
        if (netSalary < 0) throw new HttpError(400, "The deductions are more than the salary");

        return tx
          .update(schema.payrolls)
          .set({
            baseSalary: String(baseSalary),
            deductions: String(deductions),
            bonus: String(bonus),
            overtimeRate: String(overtimeRate),
            netSalary: String(netSalary),
            ...(body.notes !== undefined ? { notes: body.notes } : {}),
            ...(body.status !== undefined ? { status: body.status } : {}),
            ...(body.status === "PAID" ? { paidAt: new Date() } : {}),
            updatedAt: new Date(),
          })
          .where(eq(schema.payrolls.id, id))
          .returning();
      });

      return reply.send(success(results[0], "Payroll updated"));
    }
  );
}
