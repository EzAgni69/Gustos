/**
 * Gusto Cloud API Gateway — CRM Routes
 *
 * Feedback, Coupons, and Loyalty points management.
 *
 * ─── Feedback ───
 * GET  /api/v1/crm/feedbacks     — List feedbacks
 * POST /api/v1/crm/feedbacks     — Create feedback
 *
 * ─── Coupons ───
 * GET    /api/v1/crm/coupons           — List coupons
 * POST   /api/v1/crm/coupons           — Create coupon
 * PUT    /api/v1/crm/coupons/:id       — Update coupon
 * DELETE /api/v1/crm/coupons/:id       — Delete coupon
 * POST   /api/v1/crm/coupons/validate  — Validate coupon for an order
 *
 * ─── Loyalty ───
 * GET  /api/v1/crm/loyalty/:customerId          — Get loyalty balance
 * GET  /api/v1/crm/loyalty/:customerId/history  — Transaction history
 * POST /api/v1/crm/loyalty/earn                  — Earn points
 * POST /api/v1/crm/loyalty/redeem                — Redeem points
 * POST /api/v1/crm/loyalty/adjust                — Manual adjust (admin)
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { eq, and, count, gte, ilike, inArray } from "drizzle-orm";
import {
  createFeedbackSchema,
  listFeedbacksQuerySchema,
  createCouponSchema,
  updateCouponSchema,
  validateCouponSchema,
  listCouponsQuerySchema,
  earnLoyaltySchema,
  redeemLoyaltySchema,
  adjustLoyaltySchema,
  listLoyaltyTransactionsQuerySchema,
} from "@gusto/api-contracts";
import * as schema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import { getOrganizationId, requireMinRole } from "../middleware/auth.js";
import { inBranch, requireAllBranches } from "../utils/branch-scope.js";
import { requireOutlet } from "../utils/outlets.js";
import { HttpError } from "../utils/http-error.js";
import { lockFor, type Tx } from "../utils/locks.js";
import { contains } from "../utils/search.js";
import { success, paginated, error } from "../utils/response.js";

// ─── Loyalty Config ───
// Earn 1 point per ₹10 spent. Configurable per org in a future phase.
const LOYALTY_EARN_RATE = 10; // ₹ spent per point earned

/** Branches a coupon is limited to; null = valid at every branch. */
function parseOutletIds(json: string | null): string[] | null {
  try {
    const ids = JSON.parse(json ?? "null");
    return Array.isArray(ids) && ids.length > 0 ? ids : null;
  } catch {
    return null;
  }
}

/** What to store for `outletIds`, after checking that they are this organization's branches. */
async function couponOutlets(orgId: string, outletIds: string[] | undefined): Promise<string | null> {
  const ids = [...new Set(outletIds ?? [])];
  if (ids.length === 0) return null;
  const mine = await db.$count(schema.outlets, and(eq(schema.outlets.organizationId, orgId), inArray(schema.outlets.id, ids)));
  if (mine !== ids.length) throw new HttpError(400, "Outlet not found in your organization");
  return JSON.stringify(ids);
}

function checkCoupon(c: { type: string; value: number; validFrom: Date; validUntil: Date }): void {
  if (c.type === "PERCENTAGE" && c.value > 100) throw new HttpError(400, "A percentage discount cannot be more than 100%");
  if (c.validUntil < c.validFrom) throw new HttpError(400, "The coupon would end before it starts");
}

/** A bill of this organization (and, for a branch user, of their branch). */
async function findBill(executor: Pick<Tx, "query">, request: FastifyRequest, orderId: string) {
  const order = await executor.query.orders.findFirst({
    where: and(
      eq(schema.orders.id, orderId),
      eq(schema.orders.organizationId, getOrganizationId(request)),
      inBranch(request, schema.orders.outletId)
    ),
    columns: { id: true, outletId: true, status: true, totalAmount: true },
  });
  if (!order) throw new HttpError(404, "Order not found");
  return order;
}

/** Hold the customer's balance until the transaction ends, so points are counted one bill at a time. */
async function lockCustomer(tx: Tx, orgId: string, customerId: string) {
  const [customer] = await tx
    .select()
    .from(schema.customers)
    .where(and(eq(schema.customers.id, customerId), eq(schema.customers.organizationId, orgId)))
    .for("update");
  if (!customer) throw new HttpError(404, "Customer not found");
  return customer;
}

export async function crmRoutes(fastify: FastifyInstance) {
  fastify.addHook("preHandler", fastify.authenticate);

  // ═══════════════════════════════════
  // ─── Feedback ───
  // ═══════════════════════════════════

  // List feedbacks
  fastify.get(
    "/api/v1/crm/feedbacks",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const query = listFeedbacksQuerySchema.parse(request.query);

      const conditions = [eq(schema.feedbacks.organizationId, orgId), inBranch(request, schema.feedbacks.outletId)];

      if (query.outletId) {
        conditions.push(eq(schema.feedbacks.outletId, query.outletId));
      }
      if (query.customerId) {
        conditions.push(eq(schema.feedbacks.customerId, query.customerId));
      }
      if (query.minRating) {
        conditions.push(gte(schema.feedbacks.rating, query.minRating));
      }

      const where = and(...conditions);

      const [feedbacks, totalResult] = await Promise.all([
        db.query.feedbacks.findMany({
          where,
          limit: query.limit,
          offset: (query.page - 1) * query.limit,
          orderBy: (f, { desc }) => [desc(f.createdAt), desc(f.id)],
          with: { customer: true, order: true },
        }),
        db.select({ count: count() }).from(schema.feedbacks).where(where),
      ]);

      const total = totalResult[0]?.count ?? 0;
      return reply.send(paginated(feedbacks, total, query.page, query.limit));
    }
  );

  // Create feedback
  fastify.post(
    "/api/v1/crm/feedbacks",
    { preHandler: [requireMinRole("WAITER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const body = createFeedbackSchema.parse(request.body);

      // Everything it points at must be this organization's own
      if (body.outletId) await requireOutlet(orgId, body.outletId);
      if (body.orderId) {
        const order = await findBill(db, request, body.orderId);
        if (body.outletId && order.outletId !== body.outletId) {
          return reply.status(400).send(error("This order belongs to a different outlet"));
        }
      }
      if (body.customerId) {
        const customer = await db.query.customers.findFirst({
          where: and(eq(schema.customers.id, body.customerId), eq(schema.customers.organizationId, orgId)),
          columns: { id: true },
        });
        if (!customer) return reply.status(404).send(error("Customer not found"));
      }

      const results = await db
        .insert(schema.feedbacks)
        .values({
          organizationId: orgId,
          ...body,
        })
        .returning();
      const feedback = results[0]!;

      return reply.status(201).send(success(feedback, "Feedback recorded"));
    }
  );

  // ═══════════════════════════════════
  // ─── Coupons ───
  // ═══════════════════════════════════

  // List coupons
  fastify.get(
    "/api/v1/crm/coupons",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const query = listCouponsQuerySchema.parse(request.query);

      const conditions = [eq(schema.coupons.organizationId, orgId)];

      if (query.isActive !== undefined) {
        conditions.push(eq(schema.coupons.isActive, query.isActive));
      }
      if (query.search) {
        conditions.push(ilike(schema.coupons.code, contains(query.search)));
      }

      const where = and(...conditions);

      const [coupons, totalResult] = await Promise.all([
        db.query.coupons.findMany({
          where,
          limit: query.limit,
          offset: (query.page - 1) * query.limit,
          orderBy: (c, { desc }) => [desc(c.createdAt), desc(c.id)],
        }),
        db.select({ count: count() }).from(schema.coupons).where(where),
      ]);

      const total = totalResult[0]?.count ?? 0;
      const formatted = coupons.map((c) => ({
        ...c,
        value: Number(c.value),
        minOrderAmount: c.minOrderAmount ? Number(c.minOrderAmount) : null,
        maxDiscountAmount: c.maxDiscountAmount
          ? Number(c.maxDiscountAmount)
          : null,
        outletIds: parseOutletIds(c.outletIds),
      }));

      return reply.send(paginated(formatted, total, query.page, query.limit));
    }
  );

  // Create coupon
  fastify.post(
    "/api/v1/crm/coupons",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      // Coupons apply to every branch: owner / head office only
      if (requireAllBranches(request, reply)) return;
      const orgId = getOrganizationId(request);
      const body = createCouponSchema.parse(request.body);

      checkCoupon(body);
      const outletIds = await couponOutlets(orgId, body.outletIds);

      const results = await db.transaction(async (tx) => {
        // One coupon per code, also when "save" is pressed twice
        await lockFor(tx, "coupon", orgId, body.code);
        const existing = await tx.query.coupons.findFirst({
          where: and(eq(schema.coupons.organizationId, orgId), eq(schema.coupons.code, body.code)),
          columns: { id: true },
        });
        if (existing) throw new HttpError(409, "Coupon code already exists");
        return tx
        .insert(schema.coupons)
        .values({
          organizationId: orgId,
          code: body.code,
          description: body.description,
          type: body.type,
          value: String(body.value),
          minOrderAmount: body.minOrderAmount
            ? String(body.minOrderAmount)
            : null,
          maxDiscountAmount: body.maxDiscountAmount
            ? String(body.maxDiscountAmount)
            : null,
          usageLimit: body.usageLimit || null,
          outletIds,
          validFrom: body.validFrom,
          validUntil: body.validUntil,
          isActive: body.isActive,
        })
        .returning();
      });
      const coupon = results[0]!;

      return reply.status(201).send(success(coupon, "Coupon created"));
    }
  );

  // Update coupon
  fastify.put(
    "/api/v1/crm/coupons/:id",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      // Coupons apply to every branch: owner / head office only
      if (requireAllBranches(request, reply)) return;
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);
      const body = updateCouponSchema.parse(request.body);

      const current = await db.query.coupons.findFirst({
        where: and(eq(schema.coupons.id, id), eq(schema.coupons.organizationId, orgId)),
      });
      if (!current) return reply.status(404).send(error("Coupon not found"));
      checkCoupon({
        type: current.type,
        value: body.value ?? Number(current.value),
        validFrom: body.validFrom ?? current.validFrom,
        validUntil: body.validUntil ?? current.validUntil,
      });

      const updateData: Record<string, unknown> = { updatedAt: new Date() };

      if (body.value !== undefined) updateData.value = String(body.value);
      if (body.description !== undefined) updateData.description = body.description;
      if (body.minOrderAmount !== undefined)
        updateData.minOrderAmount = body.minOrderAmount !== null ? String(body.minOrderAmount) : null;
      if (body.maxDiscountAmount !== undefined)
        updateData.maxDiscountAmount = body.maxDiscountAmount !== null ? String(body.maxDiscountAmount) : null;
      if (body.usageLimit !== undefined) updateData.usageLimit = body.usageLimit;
      if (body.outletIds !== undefined)
        updateData.outletIds = await couponOutlets(orgId, body.outletIds);
      if (body.validFrom !== undefined) updateData.validFrom = body.validFrom;
      if (body.validUntil !== undefined) updateData.validUntil = body.validUntil;
      if (body.isActive !== undefined) updateData.isActive = body.isActive;

      const results = await db
        .update(schema.coupons)
        .set(updateData)
        .where(
          and(
            eq(schema.coupons.id, id),
            eq(schema.coupons.organizationId, orgId)
          )
        )
        .returning();

      if (results.length === 0) {
        return reply.status(404).send(error("Coupon not found"));
      }

      return reply.send(success(results[0], "Coupon updated"));
    }
  );

  // Delete coupon
  fastify.delete(
    "/api/v1/crm/coupons/:id",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      // Coupons apply to every branch: owner / head office only
      if (requireAllBranches(request, reply)) return;
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);

      const results = await db
        .delete(schema.coupons)
        .where(
          and(
            eq(schema.coupons.id, id),
            eq(schema.coupons.organizationId, orgId)
          )
        )
        .returning();

      if (results.length === 0) {
        return reply.status(404).send(error("Coupon not found"));
      }

      return reply.send(success(null, "Coupon deleted"));
    }
  );

  // Validate coupon
  fastify.post(
    "/api/v1/crm/coupons/validate",
    { preHandler: [requireMinRole("WAITER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const body = validateCouponSchema.parse(request.body);

      const coupon = await db.query.coupons.findFirst({
        where: and(
          eq(schema.coupons.organizationId, orgId),
          eq(schema.coupons.code, body.code),
          eq(schema.coupons.isActive, true)
        ),
      });

      if (!coupon) {
        return reply.status(404).send(error("Coupon not found or inactive"));
      }

      const now = new Date();
      if (now < coupon.validFrom || now > coupon.validUntil) {
        return reply.status(400).send(error("Coupon has expired or is not yet valid"));
      }

      if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) {
        return reply.status(400).send(error("Coupon usage limit reached"));
      }

      if (
        coupon.minOrderAmount &&
        body.orderAmount < Number(coupon.minOrderAmount)
      ) {
        return reply
          .status(400)
          .send(
            error(
              `Minimum order amount is ₹${Number(coupon.minOrderAmount)}`
            )
          );
      }

      // Check outlet restriction
      const allowedOutlets = parseOutletIds(coupon.outletIds);
      if (allowedOutlets) {
        if (!allowedOutlets.includes(body.outletId)) {
          return reply
            .status(400)
            .send(error("Coupon is not valid for this outlet"));
        }
      }

      // Calculate discount
      let discountAmount: number;
      if (coupon.type === "PERCENTAGE") {
        discountAmount = (body.orderAmount * Number(coupon.value)) / 100;
        if (coupon.maxDiscountAmount) {
          discountAmount = Math.min(
            discountAmount,
            Number(coupon.maxDiscountAmount)
          );
        }
      } else {
        discountAmount = Number(coupon.value);
      }

      discountAmount = Math.min(discountAmount, body.orderAmount);

      return reply.send(
        success({
          valid: true,
          couponId: coupon.id,
          code: coupon.code,
          type: coupon.type,
          value: Number(coupon.value),
          discountAmount: Math.round(discountAmount * 100) / 100,
          finalAmount:
            Math.round((body.orderAmount - discountAmount) * 100) / 100,
        })
      );
    }
  );

  // ═══════════════════════════════════
  // ─── Loyalty ───
  // ═══════════════════════════════════

  // Get loyalty balance for a customer
  fastify.get(
    "/api/v1/crm/loyalty/:customerId",
    { preHandler: [requireMinRole("WAITER")] },
    async (request, reply) => {
      const { customerId } = request.params as { customerId: string };
      const orgId = getOrganizationId(request);

      const customer = await db.query.customers.findFirst({
        where: and(
          eq(schema.customers.id, customerId),
          eq(schema.customers.organizationId, orgId)
        ),
      });

      if (!customer) {
        return reply.status(404).send(error("Customer not found"));
      }

      return reply.send(
        success({
          customerId: customer.id,
          customerName: customer.name,
          loyaltyPoints: customer.loyaltyPoints,
          totalVisits: customer.totalVisits,
          totalSpend: Number(customer.totalSpend),
        })
      );
    }
  );

  // Get loyalty transaction history
  fastify.get(
    "/api/v1/crm/loyalty/:customerId/history",
    { preHandler: [requireMinRole("CASHIER")] },
    async (request, reply) => {
      const { customerId } = request.params as { customerId: string };
      const orgId = getOrganizationId(request);
      const query = listLoyaltyTransactionsQuerySchema.parse({
        ...request.query as Record<string, unknown>,
        customerId,
      });

      const conditions = [
        eq(schema.loyaltyTransactions.organizationId, orgId),
        eq(schema.loyaltyTransactions.customerId, customerId),
      ];

      if (query.type) {
        conditions.push(eq(schema.loyaltyTransactions.type, query.type));
      }

      const where = and(...conditions);

      const [transactions, totalResult] = await Promise.all([
        db.query.loyaltyTransactions.findMany({
          where,
          limit: query.limit,
          offset: (query.page - 1) * query.limit,
          orderBy: (t, { desc }) => [desc(t.createdAt), desc(t.id)],
        }),
        db
          .select({ count: count() })
          .from(schema.loyaltyTransactions)
          .where(where),
      ]);

      const total = totalResult[0]?.count ?? 0;
      return reply.send(paginated(transactions, total, query.page, query.limit));
    }
  );

  // Earn loyalty points
  fastify.post(
    "/api/v1/crm/loyalty/earn",
    { preHandler: [requireMinRole("CASHIER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const body = earnLoyaltySchema.parse(request.body);

      const result = await db.transaction(async (tx) => {
        const order = await findBill(tx, request, body.orderId);
        if (order.status === "CANCELLED") throw new HttpError(400, "A cancelled order earns no points");
        const customer = await lockCustomer(tx, orgId, body.customerId);

        // Points are for what the bill says, and once per bill
        const amount = Math.min(body.orderAmount, Number(order.totalAmount));
        const pointsEarned = Math.floor(amount / LOYALTY_EARN_RATE);
        await lockFor(tx, "loyalty", order.id);
        const earlier = await tx.query.loyaltyTransactions.findFirst({
          where: and(eq(schema.loyaltyTransactions.orderId, order.id), eq(schema.loyaltyTransactions.type, "EARN")),
          columns: { id: true },
        });
        if (earlier || pointsEarned <= 0) return { pointsEarned: 0, balance: customer.loyaltyPoints };

        const balance = customer.loyaltyPoints + pointsEarned;
        await tx
          .update(schema.customers)
          .set({
            loyaltyPoints: balance,
            totalVisits: customer.totalVisits + 1,
            totalSpend: String(Math.round((Number(customer.totalSpend) + amount) * 100) / 100),
            updatedAt: new Date(),
          })
          .where(eq(schema.customers.id, customer.id));
        const [transaction] = await tx
          .insert(schema.loyaltyTransactions)
          .values({
            organizationId: orgId,
            customerId: customer.id,
            orderId: order.id,
            type: "EARN",
            points: pointsEarned,
            balanceAfter: balance,
            description: `Earned ${pointsEarned} points on order ₹${amount}`,
          })
          .returning();
        return { pointsEarned, balance, transaction };
      });

      return reply.send(
        result.pointsEarned > 0 ? success(result, `${result.pointsEarned} loyalty points earned`) : success(result)
      );
    }
  );

  // Redeem loyalty points
  fastify.post(
    "/api/v1/crm/loyalty/redeem",
    { preHandler: [requireMinRole("CASHIER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const body = redeemLoyaltySchema.parse(request.body);

      const result = await db.transaction(async (tx) => {
        if (body.orderId) await findBill(tx, request, body.orderId);
        const customer = await lockCustomer(tx, orgId, body.customerId);
        if (customer.loyaltyPoints < body.points) {
          throw new HttpError(400, `Insufficient points. Balance: ${customer.loyaltyPoints}, Requested: ${body.points}`);
        }
        const balance = customer.loyaltyPoints - body.points;
        await tx
          .update(schema.customers)
          .set({ loyaltyPoints: balance, updatedAt: new Date() })
          .where(eq(schema.customers.id, customer.id));
        const [transaction] = await tx
          .insert(schema.loyaltyTransactions)
          .values({
            organizationId: orgId,
            customerId: customer.id,
            orderId: body.orderId || null,
            type: "REDEEM",
            points: -body.points,
            balanceAfter: balance,
            description: `Redeemed ${body.points} points`,
          })
          .returning();
        return { pointsRedeemed: body.points, balance, transaction };
      });

      return reply.send(success(result, `${body.points} loyalty points redeemed`));
    }
  );

  // Manual adjustment (admin only)
  fastify.post(
    "/api/v1/crm/loyalty/adjust",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const body = adjustLoyaltySchema.parse(request.body);

      const result = await db.transaction(async (tx) => {
        const customer = await lockCustomer(tx, orgId, body.customerId);
        const balance = customer.loyaltyPoints + body.points;
        if (balance < 0) throw new HttpError(400, "Adjustment would result in negative balance");
        await tx
          .update(schema.customers)
          .set({ loyaltyPoints: balance, updatedAt: new Date() })
          .where(eq(schema.customers.id, customer.id));
        const [transaction] = await tx
          .insert(schema.loyaltyTransactions)
          .values({
            organizationId: orgId,
            customerId: customer.id,
            type: "ADJUST",
            points: body.points,
            balanceAfter: balance,
            description: body.description,
          })
          .returning();
        return { adjustment: body.points, balance, transaction };
      });

      return reply.send(success(result, "Loyalty points adjusted"));
    }
  );
}
