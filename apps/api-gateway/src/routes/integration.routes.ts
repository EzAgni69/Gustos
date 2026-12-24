/**
 * Gusto Cloud API Gateway — Integration Routes (Zomato)
 *
 * Zomato webhook receiver and integration config management.
 *
 * POST /api/v1/integrations/webhooks/zomato — Receive Zomato order webhook
 * GET  /api/v1/integrations/configs         — List integration configs
 * POST /api/v1/integrations/configs         — Create integration config
 * PUT  /api/v1/integrations/configs/:id     — Update integration config
 * DEL  /api/v1/integrations/configs/:id     — Delete integration config
 *
 * GET  /api/v1/integrations/online-orders         — List online orders
 * GET  /api/v1/integrations/online-orders/:id     — Get online order
 * PATCH /api/v1/integrations/online-orders/:id/status — Update online order status
 */

import type { FastifyInstance } from "fastify";
import crypto from "crypto";
import { eq, and, count, inArray, ne } from "drizzle-orm";
import {
  zomatoWebhookOrderSchema,
  createIntegrationConfigSchema,
  updateIntegrationConfigSchema,
  listIntegrationConfigsQuerySchema,
  listOnlineOrdersQuerySchema,
  updateOnlineOrderStatusSchema,
} from "@gusto/api-contracts";
import * as schema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import { getOrganizationId, requireMinRole } from "../middleware/auth.js";
import { inBranch } from "../utils/branch-scope.js";
import { success, paginated, error } from "../utils/response.js";
import { queued, webhookQueue } from "../config/queue.js";
import { HttpError } from "../utils/http-error.js";
import { lockFor, type Tx } from "../utils/locks.js";
import { publishSyncUpdate } from "../utils/sync-publisher.js";
import { requireOutlet } from "../utils/outlets.js";
import { createRateLimiter } from "../utils/rate-limit.js";
import { isProduction } from "../utils/env.js";


/** A delivery repeated within this time is queued again (the worker ignores what it already has). */
const REQUEUE_WINDOW_MS = 30 * 60_000;

type OnlineStatus = typeof schema.onlineOrders.$inferSelect.status;
const CLOSED: OnlineStatus[] = ["DELIVERED", "CANCELLED", "REJECTED"];
const COURSE: OnlineStatus[] = ["RECEIVED", "ACCEPTED", "PREPARING", "READY_FOR_PICKUP", "PICKED_UP", "DELIVERED"];

/** An online order only moves forward. A rejected one may still be accepted, as on the till. */
function statusesBefore(next: OnlineStatus): OnlineStatus[] {
  if (next === "CANCELLED" || next === "REJECTED") return [...COURSE.slice(0, -1), next];
  return [...COURSE.slice(0, COURSE.indexOf(next) + 1), ...(next === "ACCEPTED" ? (["REJECTED"] as const) : [])];
}

function safeJson(text: string | null): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/** Orders are routed by restaurant id, so it can belong to one branch only — of any organization. */
async function reserveRestaurant(tx: Tx, provider: string, restaurantId: string | null | undefined, exceptId?: string): Promise<void> {
  if (!restaurantId) return;
  await lockFor(tx, "restaurant", provider, restaurantId);
  const taken = await tx.query.integrationConfigs.findFirst({
    where: and(
      eq(schema.integrationConfigs.provider, provider as "ZOMATO"),
      eq(schema.integrationConfigs.restaurantId, restaurantId),
      exceptId ? ne(schema.integrationConfigs.id, exceptId) : undefined
    ),
    columns: { id: true },
  });
  if (taken) throw new HttpError(409, "This restaurant ID is already connected to another branch");
}

/** Credentials are write-only: responses only ever carry a masked hint. */
function maskSecrets<T extends { apiKey?: string | null; apiSecret?: string | null; webhookSecret?: string | null }>(config: T): T {
  return {
    ...config,
    apiKey: config.apiKey ? "••••" + config.apiKey.slice(-4) : null,
    apiSecret: config.apiSecret ? "••••" : null,
    webhookSecret: config.webhookSecret ? "••••" : null,
  };
}

// Generous enough for a busy aggregator, tight enough to blunt a flood
const webhookLimiter = createRateLimiter({ name: "zomato-webhook", max: 600, windowMs: 60_000 });

export async function integrationRoutes(fastify: FastifyInstance) {
  // ─── Zomato Webhook (unauthenticated — verified by webhook secret) ───
  fastify.post("/api/v1/integrations/webhooks/zomato", { preHandler: [webhookLimiter.byIp] }, async (request, reply) => {
    const body = zomatoWebhookOrderSchema.parse(request.body);

    // Find the integration config by restaurant ID
    const config = await db.query.integrationConfigs.findFirst({
      where: and(
        eq(schema.integrationConfigs.provider, "ZOMATO"),
        eq(schema.integrationConfigs.restaurantId, body.restaurant_id),
        eq(schema.integrationConfigs.isActive, true)
      ),
    });

    if (!config) {
      return reply
        .status(404)
        .send(error("No active Zomato integration found for this restaurant"));
    }

    // HMAC verification over the exact bytes received. An integration without
    // a secret cannot be verified at all, so in production it is refused —
    // otherwise anyone who knows a restaurant id could inject orders.
    const signatureHeader = request.headers["x-zomato-signature"];
    const signature = (Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader)?.trim().replace(/^sha256=/i, "");
    if (config.webhookSecret) {
      if (!signature) {
        return reply.status(401).send(error("Missing webhook signature"));
      }
      const raw = (request as { rawBody?: string }).rawBody ?? JSON.stringify(request.body);
      const expected = crypto.createHmac("sha256", config.webhookSecret).update(raw).digest("hex");
      const given = Buffer.from(signature.toLowerCase(), "utf8");
      const wanted = Buffer.from(expected, "utf8");
      if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) {
        return reply.status(401).send(error("Invalid webhook signature"));
      }
    } else if (isProduction()) {
      request.log.error(
        { integrationId: config.id },
        "Zomato webhook rejected: integration has no webhook secret configured"
      );
      return reply.status(401).send(error("Webhook secret is not configured for this integration"));
    }

    const cancelled = /^(cancel|reject)/i.test(body.status.trim());
    if (body.items.length === 0 && !cancelled) return reply.status(400).send(error("The order has no items"));

    // Store the order once, however often it is delivered
    const { onlineOrder, isNew, justCancelled } = await db.transaction(async (tx) => {
      await lockFor(tx, "online-order", config.outletId, body.order_id);
      const [existing] = await tx.select().from(schema.onlineOrders).where(
        and(
          eq(schema.onlineOrders.provider, "ZOMATO"),
          eq(schema.onlineOrders.externalOrderId, body.order_id),
          eq(schema.onlineOrders.outletId, config.outletId)
        )
      ).for("update");
      if (existing) {
        if (!cancelled || CLOSED.includes(existing.status)) return { onlineOrder: existing, isNew: false };
        const [closed] = await tx
          .update(schema.onlineOrders)
          .set({ status: "CANCELLED", updatedAt: new Date() })
          .where(eq(schema.onlineOrders.id, existing.id))
          .returning();
        return { onlineOrder: closed!, isNew: false, justCancelled: true };
      }
      const [created] = await tx
        .insert(schema.onlineOrders)
        .values({
          organizationId: config.organizationId,
          outletId: config.outletId,
          provider: "ZOMATO",
          externalOrderId: body.order_id,
          status: cancelled ? "CANCELLED" : "RECEIVED",
          // Shortened rather than refused: the guest is waiting for food
          customerName: body.customer?.name?.slice(0, 255) || null,
          customerPhone: body.customer?.phone?.slice(0, 20) || null,
          deliveryAddress: body.customer?.address || null,
          itemsPayload: JSON.stringify(body.items),
          subtotal: String(body.subtotal),
          totalAmount: String(body.total),
          commissionAmount: String(body.commission || 0),
          rawWebhookPayload: JSON.stringify(request.body),
        })
        .returning();
      return { onlineOrder: created!, isNew: true };
    });
    if (justCancelled) {
      // The till closes the order if nobody has accepted it yet; the ERP shows it either way
      await publishSyncUpdate(config.organizationId, config.outletId, "ONLINE_ORDER_AUTO_REJECTED", { onlineOrderId: onlineOrder.id });
      return reply.status(200).send(success({ onlineOrderId: onlineOrder.id, status: onlineOrder.status }, "Order cancelled"));
    }

    // The worker maps the items, pushes the order to the outlet's POS and
    // starts the acknowledgement timeout. Keyed by order so a retry cannot
    // double-send. If the queue is unreachable the aggregator is told to
    // deliver again, and that delivery queues the order we already stored.
    if (onlineOrder.status === "RECEIVED" && (isNew || Date.now() - onlineOrder.receivedAt.getTime() < REQUEUE_WINDOW_MS)) {
      await queued(
        webhookQueue.add(
          "process-zomato-webhook",
          {
            onlineOrderId: onlineOrder.id,
            organizationId: config.organizationId,
            outletId: config.outletId,
            payload: body,
          },
          { jobId: `zomato-${onlineOrder.id}` }
        )
      );
    }
    if (!isNew) {
      request.log.info({ externalOrderId: body.order_id }, "Zomato order delivered again");
      return reply.status(200).send(
        success({ onlineOrderId: onlineOrder.id, status: onlineOrder.status }, "Order already processed")
      );
    }

    request.log.info(
      { onlineOrderId: onlineOrder.id, externalOrderId: body.order_id, outletId: config.outletId },
      "Zomato order received"
    );

    return reply.status(200).send(
      success(
        { onlineOrderId: onlineOrder.id, status: onlineOrder.status },
        "Zomato order received and queued"
      )
    );
  });

  // ─── Integration Config CRUD (authenticated) ───

  // List configs
  fastify.get(
    "/api/v1/integrations/configs",
    { preHandler: [fastify.authenticate, requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const query = listIntegrationConfigsQuerySchema.parse(request.query);

      const conditions = [eq(schema.integrationConfigs.organizationId, orgId), inBranch(request, schema.integrationConfigs.outletId)];
      if (query.outletId) {
        conditions.push(eq(schema.integrationConfigs.outletId, query.outletId));
      }
      if (query.provider) {
        conditions.push(eq(schema.integrationConfigs.provider, query.provider));
      }

      const configs = await db.query.integrationConfigs.findMany({
        where: and(...conditions),
        with: { outlet: { columns: { id: true, name: true, isActive: true } } },
        orderBy: (c, { desc }) => [desc(c.createdAt)],
      });

      return reply.send(success(configs.map(maskSecrets)));
    }
  );

  // Create config
  fastify.post(
    "/api/v1/integrations/configs",
    { preHandler: [fastify.authenticate, requireMinRole("OWNER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const body = createIntegrationConfigSchema.parse(request.body);

      await requireOutlet(orgId, body.outletId);

      const results = await db.transaction(async (tx) => {
        await lockFor(tx, "integration", body.outletId, body.provider);
        const existing = await tx.query.integrationConfigs.findFirst({
          where: and(eq(schema.integrationConfigs.outletId, body.outletId), eq(schema.integrationConfigs.provider, body.provider)),
          columns: { id: true },
        });
        if (existing) throw new HttpError(409, `${body.provider} integration already exists for this outlet`);
        await reserveRestaurant(tx, body.provider, body.restaurantId);
        return tx
          .insert(schema.integrationConfigs)
          .values({ organizationId: orgId, ...body })
          .returning();
      });
      const config = results[0]!;

      return reply.status(201).send(success(maskSecrets(config), "Integration config created"));
    }
  );

  // Update config
  fastify.put(
    "/api/v1/integrations/configs/:id",
    { preHandler: [fastify.authenticate, requireMinRole("OWNER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);
      const body = updateIntegrationConfigSchema.parse(request.body);

      const mine = and(
        eq(schema.integrationConfigs.id, id),
        eq(schema.integrationConfigs.organizationId, orgId),
        inBranch(request, schema.integrationConfigs.outletId)
      );
      const results = await db.transaction(async (tx) => {
        const current = await tx.query.integrationConfigs.findFirst({ where: mine, columns: { provider: true, restaurantId: true } });
        if (!current) throw new HttpError(404, "Integration config not found");
        if (body.restaurantId !== current.restaurantId) await reserveRestaurant(tx, current.provider, body.restaurantId, id);
        return tx
          .update(schema.integrationConfigs)
          .set({ ...body, updatedAt: new Date() })
          .where(mine)
          .returning();
      });

      return reply.send(success(maskSecrets(results[0]!), "Integration config updated"));
    }
  );

  // Delete config
  fastify.delete(
    "/api/v1/integrations/configs/:id",
    { preHandler: [fastify.authenticate, requireMinRole("OWNER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);

      const results = await db
        .delete(schema.integrationConfigs)
        .where(
          and(
            eq(schema.integrationConfigs.id, id),
            eq(schema.integrationConfigs.organizationId, orgId), inBranch(request, schema.integrationConfigs.outletId)
          )
        )
        .returning();

      if (results.length === 0) {
        return reply.status(404).send(error("Integration config not found"));
      }

      return reply.send(success(null, "Integration config deleted"));
    }
  );

  // ─── Online Orders ───

  // List online orders
  fastify.get(
    "/api/v1/integrations/online-orders",
    { preHandler: [fastify.authenticate, requireMinRole("CASHIER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const query = listOnlineOrdersQuerySchema.parse(request.query);

      const conditions = [
        eq(schema.onlineOrders.organizationId, orgId), inBranch(request, schema.onlineOrders.outletId),
        eq(schema.onlineOrders.outletId, query.outletId),
      ];

      if (query.provider) {
        conditions.push(eq(schema.onlineOrders.provider, query.provider));
      }
      if (query.status) {
        conditions.push(eq(schema.onlineOrders.status, query.status));
      }

      const where = and(...conditions);

      const [orders, totalResult] = await Promise.all([
        db.query.onlineOrders.findMany({
          where,
          limit: query.limit,
          offset: (query.page - 1) * query.limit,
          orderBy: (o, { desc }) => [desc(o.receivedAt), desc(o.id)],
        }),
        db.select({ count: count() }).from(schema.onlineOrders).where(where),
      ]);

      const total = totalResult[0]?.count ?? 0;
      const formatted = orders.map((o) => ({
        ...o,
        subtotal: Number(o.subtotal),
        totalAmount: Number(o.totalAmount),
        commissionAmount: Number(o.commissionAmount),
        itemsPayload: safeJson(o.itemsPayload) ?? [],
      }));

      return reply.send(paginated(formatted, total, query.page, query.limit));
    }
  );

  // Get single online order
  fastify.get(
    "/api/v1/integrations/online-orders/:id",
    { preHandler: [fastify.authenticate, requireMinRole("CASHIER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);

      const onlineOrder = await db.query.onlineOrders.findFirst({
        where: and(
          eq(schema.onlineOrders.id, id),
          eq(schema.onlineOrders.organizationId, orgId), inBranch(request, schema.onlineOrders.outletId)
        ),
      });

      if (!onlineOrder) {
        return reply.status(404).send(error("Online order not found"));
      }

      return reply.send(
        success({
          ...onlineOrder,
          subtotal: Number(onlineOrder.subtotal),
          totalAmount: Number(onlineOrder.totalAmount),
          commissionAmount: Number(onlineOrder.commissionAmount),
          itemsPayload: safeJson(onlineOrder.itemsPayload) ?? [],
          rawWebhookPayload: safeJson(onlineOrder.rawWebhookPayload),
        })
      );
    }
  );

  // Update online order status
  fastify.patch(
    "/api/v1/integrations/online-orders/:id/status",
    { preHandler: [fastify.authenticate, requireMinRole("CASHIER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);
      const body = updateOnlineOrderStatusSchema.parse(request.body);

      const updateData: Record<string, unknown> = {
        status: body.status,
        updatedAt: new Date(),
      };

      if (body.status === "ACCEPTED") {
        updateData.acceptedAt = new Date();
      } else if (body.status === "DELIVERED") {
        updateData.deliveredAt = new Date();
      }

      const results = await db
        .update(schema.onlineOrders)
        .set(updateData)
        .where(
          and(
            eq(schema.onlineOrders.id, id),
            eq(schema.onlineOrders.organizationId, orgId), inBranch(request, schema.onlineOrders.outletId),
            inArray(schema.onlineOrders.status, statusesBefore(body.status))
          )
        )
        .returning();

      if (results.length === 0) {
        const current = await db.query.onlineOrders.findFirst({
          where: and(eq(schema.onlineOrders.id, id), eq(schema.onlineOrders.organizationId, orgId), inBranch(request, schema.onlineOrders.outletId)),
          columns: { status: true },
        });
        if (!current) return reply.status(404).send(error("Online order not found"));
        return reply.status(409).send(error(`This order is already ${current.status.toLowerCase().replaceAll("_", " ")}`));
      }

      return reply.send(
        success(
          { onlineOrderId: id, status: body.status },
          "Online order status updated"
        )
      );
    }
  );
}
