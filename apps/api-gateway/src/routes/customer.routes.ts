/**
 * Gusto API Gateway — Customer Routes
 *
 * GET  /api/v1/customers     — List customers (tenant-scoped, search)
 * POST /api/v1/customers     — Create customer
 * GET  /api/v1/customers/:id — Get customer
 * PUT  /api/v1/customers/:id — Update customer
 * DELETE /api/v1/customers/:id — Delete customer (owner / head office)
 *
 * Customers are shared by every branch, so a guest is recognised at all of them.
 */

import type { FastifyInstance } from "fastify";
import { eq, and, count, ne, or, ilike, sql } from "drizzle-orm";
import {
  createCustomerSchema,
  updateCustomerSchema,
  listCustomersQuerySchema,
} from "@gusto/api-contracts";
import * as cloudSchema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import { getOrganizationId, requireMinRole } from "../middleware/auth.js";
import { success, paginated, error } from "../utils/response.js";
import { requireAllBranches } from "../utils/branch-scope.js";
import { HttpError } from "../utils/http-error.js";
import { lockFor, type Tx } from "../utils/locks.js";
import { contains } from "../utils/search.js";

/** One customer per phone number, also when the same number is saved twice at once. */
async function reservePhone(tx: Tx, orgId: string, phone: string, exceptId?: string): Promise<void> {
  await lockFor(tx, "customer", orgId, phone);
  const existing = await tx.query.customers.findFirst({
    where: and(
      eq(cloudSchema.customers.organizationId, orgId),
      eq(cloudSchema.customers.phone, phone),
      exceptId ? ne(cloudSchema.customers.id, exceptId) : undefined
    ),
    columns: { id: true },
  });
  if (existing) throw new HttpError(409, "Customer with this phone number already exists");
}

export async function customerRoutes(fastify: FastifyInstance) {
  fastify.addHook("preHandler", fastify.authenticate);

  // ─── List Customers ───
  fastify.get("/api/v1/customers", { preHandler: [requireMinRole("WAITER")] }, async (request, reply) => {
    const orgId = getOrganizationId(request);
    const query = listCustomersQuerySchema.parse(request.query);

    const conditions = [eq(cloudSchema.customers.organizationId, orgId)];

    if (query.search) {
      const searchCondition = or(
        ilike(cloudSchema.customers.name, contains(query.search)),
        ilike(cloudSchema.customers.phone, contains(query.search))
      );
      if (searchCondition) {
        conditions.push(searchCondition);
      }
    }

    const where = and(...conditions);

    const [customers, totalResult] = await Promise.all([
      db.query.customers.findMany({
        where,
        limit: query.limit,
        offset: (query.page - 1) * query.limit,
        orderBy: (c, { desc }) => [desc(c.createdAt), desc(c.id)],
      }),
      db.select({ count: count() }).from(cloudSchema.customers).where(where),
    ]);

    const total = totalResult[0]?.count ?? 0;
    return reply.send(paginated(customers, total, query.page, query.limit));
  });

  // ─── Create Customer ───
  fastify.post("/api/v1/customers", { preHandler: [requireMinRole("WAITER")] }, async (request, reply) => {
    const orgId = getOrganizationId(request);
    const body = createCustomerSchema.parse(request.body);

    const customer = await db.transaction(async (tx) => {
      await reservePhone(tx, orgId, body.phone);
      const [created] = await tx
        .insert(cloudSchema.customers)
        .values({
          organizationId: orgId,
          name: body.name,
          phone: body.phone,
          email: body.email,
          notes: body.notes,
        })
        .returning();
      return created!;
    });

    return reply.status(201).send(success(customer, "Customer created"));
  });

  // ─── Totals over every customer (the list only holds one page) ───
  fastify.get("/api/v1/customers/summary", { preHandler: [requireMinRole("WAITER")] }, async (request, reply) => {
    const { customers } = cloudSchema;
    const [row] = await db
      .select({
        customers: count(),
        loyaltyPoints: sql<string>`coalesce(sum(${customers.loyaltyPoints}), 0)`,
        averageSpend: sql<string>`coalesce(avg(${customers.totalSpend}), 0)`,
      })
      .from(customers)
      .where(eq(customers.organizationId, getOrganizationId(request)));
    return reply.send(
      success({
        customers: row?.customers ?? 0,
        loyaltyPoints: Number(row?.loyaltyPoints ?? 0),
        averageSpend: Math.round(Number(row?.averageSpend ?? 0) * 100) / 100,
      })
    );
  });

  // ─── Get Customer ───
  fastify.get("/api/v1/customers/:id", { preHandler: [requireMinRole("WAITER")] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const orgId = getOrganizationId(request);

    const customer = await db.query.customers.findFirst({
      where: and(
        eq(cloudSchema.customers.id, id),
        eq(cloudSchema.customers.organizationId, orgId)
      ),
    });

    if (!customer) {
      return reply.status(404).send(error("Customer not found"));
    }

    return reply.send(success(customer));
  });

  // ─── Update Customer ───
  fastify.put("/api/v1/customers/:id", { preHandler: [requireMinRole("CASHIER")] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const orgId = getOrganizationId(request);
    const body = updateCustomerSchema.parse(request.body);

    const updated = await db.transaction(async (tx) => {
      const mine = and(eq(cloudSchema.customers.id, id), eq(cloudSchema.customers.organizationId, orgId));
      if (body.phone !== undefined) {
        const current = await tx.query.customers.findFirst({ where: mine, columns: { phone: true } });
        // Only when it changes, so old duplicates can still be edited
        if (current && current.phone !== body.phone) await reservePhone(tx, orgId, body.phone, id);
      }
      const [row] = await tx
        .update(cloudSchema.customers)
        .set({ ...body, updatedAt: new Date() })
        .where(mine)
        .returning();
      return row;
    });
    if (!updated) {
      return reply.status(404).send(error("Customer not found"));
    }

    return reply.send(success(updated, "Customer updated"));
  });

  // ─── Delete Customer ───
  fastify.delete("/api/v1/customers/:id", { preHandler: [requireMinRole("MANAGER")] }, async (request, reply) => {
    // Their points and history go for every branch
    if (requireAllBranches(request, reply)) return;
    const { id } = request.params as { id: string };
    const orgId = getOrganizationId(request);

    const results = await db
      .delete(cloudSchema.customers)
      .where(
        and(
          eq(cloudSchema.customers.id, id),
          eq(cloudSchema.customers.organizationId, orgId)
        )
      )
      .returning();

    if (results.length === 0) {
      return reply.status(404).send(error("Customer not found"));
    }

    return reply.send(success(null, "Customer deleted"));
  });
}
