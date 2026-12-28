/**
 * Gusto Cloud API Gateway — Order Routes (Local-First)
 *
 * Simple CRUD for order management. The real-time order lifecycle
 * is handled by the pos-local-server; this is for cloud sync and admin.
 */

import { Readable } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomBytes } from "node:crypto";
import { eq, and, count, desc, asc, ilike, sql, gte, lt, inArray, isNotNull, or, type SQL } from "drizzle-orm";
import { calculateCartTotals, type CartItem, type GSTRate } from "@gusto/core-logic";
import { queueInventoryReconcile } from "../config/queue.js";
import {
  createOrderSchema,
  updateOrderSchema,
  listOrdersQuerySchema,
  orderHistoryQuerySchema,
  type OrderHistoryQuery,
} from "@gusto/api-contracts";
import * as cloudSchema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import { getOrganizationId, requireMinRole } from "../middleware/auth.js";
import { inBranch } from "../utils/branch-scope.js";
import { success, paginated, error } from "../utils/response.js";
import { addOnsOf, lineGrossAmounts } from "../services/bill-lines.js";
import { generateInvoicePdf, type InvoicePdfData } from "../services/pdf-generator.js";
import { isPosOrder, nudgePos, queueOrderCommand } from "../utils/order-commands.js";
import { isOutletLocked, isOwner, recordOwnerRemoval } from "../utils/deletion-lock.js";
import { getOrgTimeZone, localDayRange, startOfLocalDay } from "../utils/business-time.js";
import { OUTLET_COLUMNS } from "../utils/columns.js";
import { csvLine } from "../utils/csv.js";
import { heavyReport } from "../utils/heavy.js";
import { HttpError } from "../utils/http-error.js";
import { lockFor } from "../utils/locks.js";
import { requireOpenOutlet } from "../utils/outlets.js";
import { contains } from "../utils/search.js";
import { lockStock, moveStock } from "../utils/stock.js";

function parseJsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Numeric columns arrive as strings and JSON columns as text — normalise for the client. */
function formatOrder<T extends { subtotal: unknown; discountAmount: unknown; taxAmount: unknown; totalAmount: unknown; items: any[] }>(order: T) {
  return {
    ...order,
    subtotal: Number(order.subtotal),
    discountAmount: Number(order.discountAmount),
    taxAmount: Number(order.taxAmount),
    totalAmount: Number(order.totalAmount),
    items: order.items.map((item) => ({
      ...item,
      unitPrice: Number(item.unitPrice),
      modifiers: parseJsonArray(item.modifiers),
    })),
  };
}

type InvoiceRow = typeof cloudSchema.invoices.$inferSelect;

function formatInvoice(invoice: InvoiceRow | null) {
  if (!invoice) return null;
  return {
    ...invoice,
    subtotal: Number(invoice.subtotal),
    discountAmount: Number(invoice.discountAmount),
    cgstRate: Number(invoice.cgstRate),
    cgstAmount: Number(invoice.cgstAmount),
    sgstRate: Number(invoice.sgstRate),
    sgstAmount: Number(invoice.sgstAmount),
    totalAmount: Number(invoice.totalAmount),
  };
}

/** Everything a bill shows: the order, its invoice, branch, organization and the table's name. */
async function loadBill(request: FastifyRequest, id: string) {
  const orgId = getOrganizationId(request);
  const order = await db.query.orders.findFirst({
    where: and(
      eq(cloudSchema.orders.id, id),
      eq(cloudSchema.orders.organizationId, orgId), inBranch(request, cloudSchema.orders.outletId)
    ),
    with: { items: true, invoice: true, outlet: { columns: OUTLET_COLUMNS } },
  });
  if (!order) return null;
  const [org, table] = await Promise.all([
    db.query.organizations.findFirst({
      where: eq(cloudSchema.organizations.id, orgId),
      columns: { id: true, name: true, gstNumber: true },
    }),
    order.tableId
      ? db.query.diningTables.findFirst({ where: eq(cloudSchema.diningTables.id, order.tableId), columns: { name: true } })
      : null,
  ]);
  return { order, org: org ?? null, tableName: table?.name ?? null };
}

/** The filters of the order history screen; the CSV export applies exactly the same ones. */
async function historyConditions(request: FastifyRequest, query: OrderHistoryQuery): Promise<SQL | undefined> {
  const { orders } = cloudSchema;
  const orgId = getOrganizationId(request);
  // Business-local calendar days (not the server's time zone)
  const tz = await getOrgTimeZone(orgId);
  return and(
    eq(orders.organizationId, orgId),
    inBranch(request, orders.outletId),
    query.outletId && query.outletId !== "all" ? eq(orders.outletId, query.outletId) : undefined,
    query.startDate ? gte(orders.createdAt, startOfLocalDay(query.startDate, tz)) : undefined,
    query.endDate ? lt(orders.createdAt, localDayRange(query.endDate, query.endDate, tz).endExclusive) : undefined,
    query.status ? eq(orders.status, query.status) : undefined,
    query.paymentMode ? eq(orders.paymentMode, query.paymentMode) : undefined,
    query.orderMode ? eq(orders.orderMode, query.orderMode) : undefined,
    query.minAmount !== undefined ? gte(orders.totalAmount, String(query.minAmount)) : undefined,
    query.maxAmount !== undefined ? sql`${orders.totalAmount} <= ${String(query.maxAmount)}` : undefined,
    query.search
      ? or(
          ilike(orders.orderNumber, contains(query.search)),
          ilike(orders.customerName, contains(query.search)),
          ilike(orders.customerPhone, contains(query.search))
        )
      : undefined
  );
}

const EXPORT_CHUNK = 2_000;
const EXPORT_HEADERS = [
  "Order Number", "Date", "Time", "Type", "Status", "Items", "Subtotal", "Discount", "Tax", "Total",
  "Payment Mode", "Customer Name", "Customer Phone", "Waiter", "Branch",
];

/** The export, a few thousand orders at a time, so a whole year never sits in memory. */
async function* exportOrders(where: SQL | undefined, tz: string): AsyncGenerator<string> {
  const { orders, orderItems, outlets } = cloudSchema;
  const date = new Intl.DateTimeFormat("en-IN", { timeZone: tz });
  const time = new Intl.DateTimeFormat("en-IN", { timeZone: tz, hour: "2-digit", minute: "2-digit" });
  // Lets Excel read ₹ and Indian names correctly
  yield "\uFEFF" + EXPORT_HEADERS.join(",") + "\n";

  let after: { at: string; id: string } | null = null;
  for (;;) {
    const page: { o: typeof orders.$inferSelect; branch: string; at: string }[] = await db
      .select({ o: orders, branch: outlets.name, at: sql<string>`${orders.createdAt}::text` })
      .from(orders)
      .innerJoin(outlets, eq(outlets.id, orders.outletId))
      .where(and(where, after ? sql`(${orders.createdAt}, ${orders.id}) < (${after.at}::timestamp, ${after.id}::uuid)` : undefined))
      .orderBy(desc(orders.createdAt), desc(orders.id))
      .limit(EXPORT_CHUNK);
    if (page.length === 0) return;
    const counts = await db
      .select({ orderId: orderItems.orderId, quantity: sql<string>`sum(${orderItems.quantity})` })
      .from(orderItems)
      .where(inArray(orderItems.orderId, page.map((p) => p.o.id)))
      .groupBy(orderItems.orderId);
    const quantity = new Map(counts.map((c) => [c.orderId, c.quantity]));

    yield page
      .map(({ o, branch }) =>
        csvLine([
          o.orderNumber,
          date.format(o.createdAt),
          time.format(o.createdAt),
          o.orderMode,
          o.status,
          quantity.get(o.id) ?? 0,
          Number(o.subtotal).toFixed(2),
          Number(o.discountAmount).toFixed(2),
          Number(o.taxAmount).toFixed(2),
          Number(o.totalAmount).toFixed(2),
          o.paymentMode,
          o.customerName,
          o.customerPhone,
          o.waiterName,
          branch,
        ])
      )
      .join("");
    if (page.length < EXPORT_CHUNK) return;
    const last = page[page.length - 1]!;
    after = { at: last.at, id: last.o.id };
  }
}

/** ORD-YYMMDD-XXXXXX. The ORD- prefix marks an order as created in the ERP (see isPosOrder). */
function generateErpOrderNumber(): string {
  const d = new Date();
  const date = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  return `ORD-${date}-${randomBytes(4).toString("hex").slice(0, 6).toUpperCase()}`;
}

/**
 * Every id an order points at must belong to the caller's organization —
 * otherwise an order could attach another tenant's table, customer or staff.
 * Returns an error message, or null when everything checks out.
 */
async function validateOrderReferences(
  orgId: string,
  outletId: string,
  refs: { tableId?: string | null; customerId?: string | null; waiterId?: string | null }
): Promise<string | null> {
  const outlet = await db.query.outlets.findFirst({
    where: and(eq(cloudSchema.outlets.id, outletId), eq(cloudSchema.outlets.organizationId, orgId)),
    columns: { id: true },
  });
  if (!outlet) return "Outlet not found in your organization";

  if (refs.tableId) {
    const table = await db.query.diningTables.findFirst({
      where: and(eq(cloudSchema.diningTables.id, refs.tableId), eq(cloudSchema.diningTables.outletId, outletId)),
      columns: { id: true },
    });
    if (!table) return "Table not found in this outlet";
  }
  if (refs.customerId) {
    const customer = await db.query.customers.findFirst({
      where: and(eq(cloudSchema.customers.id, refs.customerId), eq(cloudSchema.customers.organizationId, orgId)),
      columns: { id: true },
    });
    if (!customer) return "Customer not found in your organization";
  }
  if (refs.waiterId) {
    const waiter = await db.query.users.findFirst({
      where: and(eq(cloudSchema.users.id, refs.waiterId), eq(cloudSchema.users.organizationId, orgId)),
      columns: { id: true },
    });
    if (!waiter) return "Waiter not found in your organization";
  }
  return null;
}

type OrderItemInput = {
  menuItemId: string;
  quantity: number;
  variantName?: string;
  notes?: string;
  modifiers: string[];
  addOns: { name: string; quantity: number; unitPrice: number }[];
};

const GST_RATES = ["0", "5", "12", "18", "28"] as const;

interface BuiltOrderRow {
  menuItemId: string;
  menuItemName: string;
  variantName: string | null;
  quantity: number;
  unitPrice: string;
  gstRate: GSTRate;
  modifiers: string;
  addOns: string | null;
  notes: string | null;
}

/**
 * Price order lines from the outlet's own menu (never from the request) and
 * compute the order totals with the shared tax engine.
 */
async function buildOrderItems(
  outletId: string,
  items: OrderItemInput[]
): Promise<{ error: string } | { rows: BuiltOrderRow[]; totals: ReturnType<typeof calculateCartTotals> }> {
  const ids = [...new Set(items.map((i) => i.menuItemId))];
  const menuRows = ids.length
    ? await db
        .select()
        .from(cloudSchema.menuItems)
        .where(and(inArray(cloudSchema.menuItems.id, ids), eq(cloudSchema.menuItems.outletId, outletId)))
    : [];
  const menuById = new Map(menuRows.map((m) => [m.id, m]));

  const rows: BuiltOrderRow[] = [];
  const cart: CartItem[] = [];
  for (const item of items) {
    const menuItem = menuById.get(item.menuItemId);
    if (!menuItem) return { error: "One or more menu items do not belong to this outlet" };

    // A named variant carries its own price
    let unitPrice = Number(menuItem.price);
    if (item.variantName) {
      const variants = parseJsonArray(menuItem.variants) as { name?: string; price?: number }[];
      const variant = variants.find((v) => v?.name === item.variantName);
      if (!variant || !Number.isFinite(Number(variant.price))) {
        return { error: `"${menuItem.name}" has no variant "${item.variantName}"` };
      }
      unitPrice = Number(variant.price);
    }
    const gstRate = ((GST_RATES as readonly string[]).includes(menuItem.gstRate) ? menuItem.gstRate : "5") as GSTRate;

    cart.push({
      menuItemId: menuItem.id,
      menuItemName: menuItem.name,
      quantity: item.quantity,
      unitPrice,
      gstRate,
      addOns: item.addOns,
    });
    rows.push({
      menuItemId: menuItem.id,
      menuItemName: menuItem.name,
      variantName: item.variantName ?? null,
      quantity: item.quantity,
      unitPrice: String(unitPrice),
      gstRate,
      modifiers: JSON.stringify(item.modifiers ?? []),
      addOns: item.addOns?.length ? JSON.stringify(item.addOns) : null,
      notes: item.notes || null,
    });
  }

  return { rows, totals: calculateCartTotals(cart) };
}

export async function orderRoutes(fastify: FastifyInstance) {
  fastify.addHook("preHandler", fastify.authenticate);

  // ─── List Orders ───
  fastify.get("/api/v1/orders", { preHandler: [requireMinRole("MANAGER")] }, async (request, reply) => {
    const orgId = getOrganizationId(request);
    const query = listOrdersQuerySchema.parse(request.query);

    const conditions = [
      eq(cloudSchema.orders.organizationId, orgId), inBranch(request, cloudSchema.orders.outletId),
    ];
    if (query.outletId && query.outletId !== "all") {
      conditions.push(eq(cloudSchema.orders.outletId, query.outletId));
    }

    if (query.status) {
      conditions.push(eq(cloudSchema.orders.status, query.status));
    }

    if (query.search) {
      const searchCondition = ilike(cloudSchema.orders.orderNumber, contains(query.search));
      if (searchCondition) {
        conditions.push(searchCondition);
      }
    }

    const where = and(...conditions);

    const [orders, totalResult] = await Promise.all([
      db.query.orders.findMany({
        where,
        limit: query.limit,
        offset: (query.page - 1) * query.limit,
        orderBy: [desc(cloudSchema.orders.createdAt), desc(cloudSchema.orders.id)],
        with: {
          items: true
        }
      }),
      db.select({ count: count() }).from(cloudSchema.orders).where(where),
    ]);

    const formattedOrders = orders.map(formatOrder);

    const total = totalResult[0]?.count ?? 0;
    return reply.send(paginated(formattedOrders, total, query.page, query.limit));
  });

  // ─── Create Order ───
  fastify.post("/api/v1/orders", { preHandler: [requireMinRole("MANAGER")] }, async (request, reply) => {
    const orgId = getOrganizationId(request);
    const body = createOrderSchema.parse(request.body);
    await requireOpenOutlet(orgId, body.outletId);

    const refError = await validateOrderReferences(orgId, body.outletId, body);
    if (refError) return reply.status(400).send(error(refError));

    const built = await buildOrderItems(body.outletId, body.items);
    if ("error" in built) return reply.status(400).send(error(built.error));

    // Header, items and totals are written together or not at all
    const order = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(cloudSchema.orders)
        .values({
          organizationId: orgId,
          outletId: body.outletId,
          tableId: body.tableId || null,
          orderNumber: generateErpOrderNumber(),
          orderMode: body.orderType,
          status: body.status,
          subtotal: String(built.totals.subtotal),
          discountAmount: String(built.totals.discountAmount),
          taxAmount: String(built.totals.totalTax),
          totalAmount: String(built.totals.grandTotal),
          paymentMode: body.paymentMode || null,
          customerId: body.customerId || null,
          customerName: body.customerName || null,
          waiterId: body.waiterId || null,
          notes: body.notes || null,
        })
        .returning();

      if (built.rows.length > 0) {
        await tx.insert(cloudSchema.orderItems).values(built.rows.map((row) => ({ ...row, orderId: created!.id })));
      }
      return created!;
    });

    await queueInventoryReconcile({
      orderId: order.id,
      orderNumber: order.orderNumber,
      organizationId: orgId,
      outletId: order.outletId,
    });

    const createdOrder = await db.query.orders.findFirst({
      where: eq(cloudSchema.orders.id, order.id),
      with: { items: true }
    });

    return reply.status(201).send(success(createdOrder ? formatOrder(createdOrder) : null, "Order created"));
  });

  // ─── Get Order ───
  fastify.get("/api/v1/orders/:id", { preHandler: [requireMinRole("MANAGER")] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const orgId = getOrganizationId(request);

    const order = await db.query.orders.findFirst({
      where: and(
        eq(cloudSchema.orders.id, id),
        eq(cloudSchema.orders.organizationId, orgId), inBranch(request, cloudSchema.orders.outletId)
      ),
      with: { items: true }
    });

    if (!order) {
      return reply.status(404).send(error("Order not found"));
    }

    return reply.send(success(formatOrder(order)));
  });

  // ─── Update Order ───
  fastify.put("/api/v1/orders/:id", { preHandler: [requireMinRole("MANAGER")] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const orgId = getOrganizationId(request);
    const body = updateOrderSchema.parse(request.body);

    const existing = await db.query.orders.findFirst({
      where: and(eq(cloudSchema.orders.id, id), eq(cloudSchema.orders.organizationId, orgId), inBranch(request, cloudSchema.orders.outletId)),
    });
    if (!existing) {
      return reply.status(404).send(error("Order not found"));
    }

    // Orders from the POS / Captain app are owned by the outlet's POS. Only the
    // changes the POS can apply are allowed; they are sent to it as a command
    // so the POS's next sync doesn't overwrite them.
    const fromPos = isPosOrder(existing);
    if (fromPos) {
      if (body.items !== undefined || body.tableId !== undefined || body.paymentMode !== undefined || body.customerId !== undefined || body.waiterId !== undefined) {
        return reply
          .status(400)
          .send(error("Items, table, payment, customer and waiter of a POS order can only be changed on the POS."));
      }
      if (body.status === "COMPLETED" && existing.status !== "COMPLETED") {
        return reply.status(400).send(error("Take payment on the POS to complete this order."));
      }
      if ((existing.status === "COMPLETED" || existing.status === "CANCELLED") && body.status !== undefined && body.status !== existing.status) {
        return reply.status(400).send(error(`This order is already ${existing.status.toLowerCase()} on the POS.`));
      }
    }

    // A locked branch's orders are only cancelled with the owner's say-so
    const cancelling = body.status === "CANCELLED" && existing.status !== "CANCELLED";
    const lockedOutlet = cancelling && (await isOutletLocked(existing.outletId));
    if (lockedOutlet && !isOwner(request)) {
      return reply
        .status(403)
        .send(error("This branch needs the owner's approval to cancel orders. Ask the owner, or request it from the branch POS."));
    }

    if (!fromPos) {
      const refError = await validateOrderReferences(orgId, existing.outletId, body);
      if (refError) return reply.status(400).send(error(refError));
    }

    // Replacing the items of an ERP order re-prices the whole order
    let built: Awaited<ReturnType<typeof buildOrderItems>> | null = null;
    if (body.items !== undefined) {
      built = await buildOrderItems(existing.outletId, body.items);
      if ("error" in built) return reply.status(400).send(error(built.error));
    }

    // POS orders keep the POS-clock updatedAt so the POS's follow-up snapshot
    // isn't mistaken for an older one.
    const updateData: any = fromPos ? {} : { updatedAt: new Date() };
    if (body.status !== undefined) updateData.status = body.status;
    if (body.orderType !== undefined && !fromPos) updateData.orderMode = body.orderType;
    if (body.tableId !== undefined) updateData.tableId = body.tableId;
    if (body.paymentMode !== undefined) updateData.paymentMode = body.paymentMode;
    if (body.customerId !== undefined) updateData.customerId = body.customerId;
    if (body.customerName !== undefined && !fromPos) updateData.customerName = body.customerName;
    if (body.waiterId !== undefined) updateData.waiterId = body.waiterId;
    if (body.notes !== undefined) updateData.notes = body.notes;
    if (built && !("error" in built)) {
      updateData.subtotal = String(built.totals.subtotal);
      updateData.discountAmount = String(built.totals.discountAmount);
      updateData.taxAmount = String(built.totals.totalTax);
      updateData.totalAmount = String(built.totals.grandTotal);
    }

    const tellPos = fromPos && (body.status !== undefined || body.notes !== undefined);
    const updated = await db.transaction(async (tx) => {
      const rows = Object.keys(updateData).length === 0
        ? [existing]
        : await tx
            .update(cloudSchema.orders)
            .set(updateData)
            .where(
              and(
                eq(cloudSchema.orders.id, id),
                eq(cloudSchema.orders.organizationId, orgId), inBranch(request, cloudSchema.orders.outletId)
              )
            )
            .returning();

      if (rows[0] && built && !("error" in built)) {
        await tx.delete(cloudSchema.orderItems).where(eq(cloudSchema.orderItems.orderId, id));
        if (built.rows.length > 0) {
          await tx.insert(cloudSchema.orderItems).values(built.rows.map((row) => ({ ...row, orderId: id })));
        }
      }
      if (rows[0] && lockedOutlet) await recordOwnerRemoval(tx, request, existing, "Cancelled from the ERP");
      if (rows[0] && tellPos) {
        await queueOrderCommand(tx, existing.outletId, {
          action: "UPDATE",
          orderId: id,
          orderNumber: existing.orderNumber,
          ...(body.status !== undefined && body.status !== existing.status ? { status: body.status } : {}),
          ...(body.notes !== undefined ? { notes: body.notes } : {}),
        });
      }
      return rows[0];
    });

    if (!updated) {
      return reply.status(404).send(error("Order not found"));
    }

    if (tellPos) await nudgePos(orgId, existing.outletId);

    // Status or items changed on an ERP order → bring stock in line
    // (POS orders are reconciled when their snapshot arrives)
    if (!fromPos && (body.status !== undefined || body.items !== undefined)) {
      await queueInventoryReconcile({
        orderId: id,
        orderNumber: existing.orderNumber,
        organizationId: orgId,
        outletId: existing.outletId,
      });
    }

    const finalOrder = await db.query.orders.findFirst({
      where: eq(cloudSchema.orders.id, id),
      with: { items: true }
    });

    return reply.send(success(finalOrder ? formatOrder(finalOrder) : null, "Order updated"));
  });

  // ─── Delete Order ───
  fastify.delete("/api/v1/orders/:id", { preHandler: [requireMinRole("MANAGER")] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const orgId = getOrganizationId(request);

    const target = await db.query.orders.findFirst({
      where: and(eq(cloudSchema.orders.id, id), eq(cloudSchema.orders.organizationId, orgId), inBranch(request, cloudSchema.orders.outletId)),
    });
    if (!target) {
      return reply.status(404).send(error("Order not found"));
    }
    const lockedOutlet = await isOutletLocked(target.outletId);
    if (lockedOutlet && !isOwner(request)) {
      return reply
        .status(403)
        .send(error("This branch needs the owner's approval to delete orders."));
    }
    const deleted = await db.transaction(async (tx) => {
      // Shared with the sync-worker: it must not book stock for this order meanwhile
      await lockFor(tx, "inventory", id);

      // The ingredients the order used go back on the shelf
      const { stockTransactions } = cloudSchema;
      const used = await tx
        .select({
          outletId: stockTransactions.outletId,
          inventoryItemId: stockTransactions.inventoryItemId,
          total: sql<string>`sum(${stockTransactions.quantityChange})`,
        })
        .from(stockTransactions)
        .where(and(eq(stockTransactions.orderId, id), isNotNull(stockTransactions.outletId)))
        .groupBy(stockTransactions.outletId, stockTransactions.inventoryItemId)
        .having(sql`sum(${stockTransactions.quantityChange}) <> 0`)
        .orderBy(asc(stockTransactions.outletId), asc(stockTransactions.inventoryItemId));
      await lockStock(tx, orgId, used.map((u) => ({ outletId: u.outletId!, inventoryItemId: u.inventoryItemId })));
      for (const u of used) {
        await moveStock(tx, {
          organizationId: orgId,
          outletId: u.outletId!,
          inventoryItemId: u.inventoryItemId,
          delta: -Number(u.total),
          type: "ADJUSTMENT",
          notes: `Order ${target.orderNumber} deleted`,
        });
      }

      // Kept even though the order row goes: the audit trail of who removed it
      if (lockedOutlet) await recordOwnerRemoval(tx, request, target, "Deleted from the ERP");

      const [row] = await tx
        .delete(cloudSchema.orders)
        .where(and(eq(cloudSchema.orders.id, id), eq(cloudSchema.orders.organizationId, orgId)))
        .returning();
      // Someone else deleted it a moment ago: undo the above
      if (!row) throw new HttpError(404, "Order not found");
      // The POS cancels the order if still open and stops re-sending it
      if (isPosOrder(row)) await queueOrderCommand(tx, row.outletId, { action: "DELETE", orderId: id, orderNumber: row.orderNumber });
      return row;
    });

    if (isPosOrder(deleted)) await nudgePos(orgId, deleted.outletId);

    return reply.send(success(null, "Order deleted"));
  });

  // ─── How many orders per status, and the money taken (same filters as the history) ───
  fastify.get("/api/v1/orders/summary", { preHandler: [requireMinRole("MANAGER")] }, async (request, reply) => {
    // The status picked on the screen does not count: the screen shows every status next to it
    const query = { ...orderHistoryQuerySchema.parse(request.query), status: undefined };
    const rows = await db
      .select({ status: cloudSchema.orders.status, orders: count(), amount: sql<string>`coalesce(sum(${cloudSchema.orders.totalAmount}), 0)` })
      .from(cloudSchema.orders)
      .where(await historyConditions(request, query))
      .groupBy(cloudSchema.orders.status);
    return reply.send(
      success({
        total: rows.reduce((sum, r) => sum + r.orders, 0),
        revenue: Number(rows.find((r) => r.status === "COMPLETED")?.amount ?? 0),
        byStatus: Object.fromEntries(rows.map((r) => [r.status, r.orders])),
      })
    );
  });

  // ─── Order History (Enhanced filters) ───
  fastify.get("/api/v1/orders/history", { preHandler: [requireMinRole("MANAGER")] }, async (request, reply) => {
    const query = orderHistoryQuerySchema.parse(request.query);
    const where = await historyConditions(request, query);

    // Determine sort field
    const sortColumn =
      query.sortBy === "amount"
        ? cloudSchema.orders.totalAmount
        : query.sortBy === "orderNumber"
        ? cloudSchema.orders.orderNumber
        : cloudSchema.orders.createdAt;

    const [orders, totalResult] = await Promise.all([
      db.query.orders.findMany({
        where,
        limit: query.limit,
        offset: (query.page - 1) * query.limit,
        // The id decides between equal values, so no order is shown twice or skipped while paging
        orderBy: query.order === "asc" ? [asc(sortColumn), asc(cloudSchema.orders.id)] : [desc(sortColumn), desc(cloudSchema.orders.id)],
        with: {
          items: true,
          invoice: true,
        },
      }),
      db.select({ count: count() }).from(cloudSchema.orders).where(where),
    ]);

    const formattedOrders = orders.map((order) => ({ ...formatOrder(order), invoice: formatInvoice(order.invoice) }));

    const total = totalResult[0]?.count ?? 0;
    return reply.send(paginated(formattedOrders, total, query.page, query.limit));
  });

  // ─── Get Invoice Detail (for a specific order) ───
  fastify.get("/api/v1/orders/:id/invoice", { preHandler: [requireMinRole("MANAGER")] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const bill = await loadBill(request, id);
    if (!bill) return reply.status(404).send(error("Order not found"));
    const { outlet, ...order } = bill.order;

    return reply.send(
      success({
        order: { ...formatOrder(order), invoice: formatInvoice(order.invoice), tableName: bill.tableName },
        invoice: formatInvoice(order.invoice),
        outlet: {
          id: outlet.id,
          name: outlet.name,
          address: outlet.address,
          phone: outlet.phone,
          gstNumber: outlet.gstNumber,
          fssaiLicenseNo: outlet.fssaiLicenseNo,
        },
        organization: bill.org,
      })
    );
  });

  // ─── Download Invoice PDF ───
  fastify.get("/api/v1/orders/:id/invoice/pdf", { preHandler: [requireMinRole("MANAGER")] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const bill = await loadBill(request, id);
    if (!bill) return reply.status(404).send(error("Order not found"));
    const { order, org } = bill;

    // Build PDF data
    const amounts = lineGrossAmounts(order);
    const pdfData: InvoicePdfData = {
      orgName: org?.name || "Gustos",
      orgGstNumber: org?.gstNumber,
      outletName: order.outlet.name,
      outletAddress: order.outlet.address || "",
      outletPhone: order.outlet.phone,
      outletGstNumber: order.outlet.gstNumber,
      outletFssaiNo: order.outlet.fssaiLicenseNo,
      invoiceNumber: order.invoice?.invoiceNumber || order.orderNumber,
      invoiceDate: new Date(order.createdAt).toLocaleString("en-IN", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: await getOrgTimeZone(order.organizationId),
      }),
      receiptStatus: order.invoice?.receiptStatus || "ORIGINAL",
      orderNumber: order.orderNumber,
      orderMode: order.orderMode,
      tableName: bill.tableName,
      customerName: order.customerName,
      customerPhone: order.customerPhone,
      waiterName: order.waiterName,
      cashierName: order.cashierName,
      paxCount: order.paxCount,
      items: order.items.map((item, i) => ({
        name: item.menuItemName,
        variantName: item.variantName,
        quantity: item.quantity,
        unitPrice: Number(item.unitPrice),
        gstRate: item.gstRate,
        modifiers: parseJsonArray(item.modifiers).map(String),
        addOns: addOnsOf(item.addOns),
        total: amounts[i]!,
      })),
      subtotal: Number(order.subtotal),
      discountAmount: Number(order.discountAmount),
      discountLabel: order.discountLabel,
      cgstRate: order.invoice ? Number(order.invoice.cgstRate) : 2.5,
      cgstAmount: order.invoice
        ? Number(order.invoice.cgstAmount)
        : Number(order.taxAmount) / 2,
      sgstRate: order.invoice ? Number(order.invoice.sgstRate) : 2.5,
      sgstAmount: order.invoice
        ? Number(order.invoice.sgstAmount)
        : Number(order.taxAmount) / 2,
      totalQuantity: order.invoice
        ? order.invoice.totalQuantity
        : order.items.reduce((s, i) => s + i.quantity, 0),
      totalAmount: Number(order.totalAmount),
      paymentMode: order.paymentMode || "CASH",
      paymentSubMethod: order.paymentSubMethod,
      isPaid: order.invoice?.isPaid ?? order.status === "COMPLETED",
    };

    const pdfBuffer = await generateInvoicePdf(pdfData);

    const filename = `Invoice_${order.orderNumber}_${new Date().toISOString().split("T")[0]}.pdf`;
    return reply
      .header("Content-Type", "application/pdf")
      .header(
        "Content-Disposition",
        `attachment; filename="${filename}"`
      )
      .send(pdfBuffer);
  });

  // ─── Export Orders CSV ───
  fastify.get("/api/v1/orders/export/csv", { preHandler: [requireMinRole("MANAGER"), heavyReport] }, async (request, reply) => {
    const query = orderHistoryQuerySchema.parse(request.query);
    const lines = exportOrders(await historyConditions(request, query), await getOrgTimeZone(getOrganizationId(request)));

    // Read the first orders before answering: until then a problem can still be reported properly
    const start = [await lines.next(), await lines.next()].map((r) => r.value || "").join("");
    async function* body() {
      yield start;
      yield* lines;
    }

    const filename = `Orders_${query.startDate || "all"}_to_${query.endDate || "all"}.csv`;
    return reply
      .header("Content-Type", "text/csv; charset=utf-8")
      .header("Content-Disposition", `attachment; filename="${filename}"`)
      .send(Readable.from(body()));
  });
}
