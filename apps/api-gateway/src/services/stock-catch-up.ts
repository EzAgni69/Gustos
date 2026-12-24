/**
 * Gusto API Gateway — Stock of ERP orders after a restart
 *
 * An order saved while Redis was away has its stock job waiting in this
 * process's memory. If the gateway restarts before Redis is back, that job is
 * gone. Ask the worker again for the last two days' ERP orders that have no
 * stock movement at all.
 */

import { and, desc, gte, like, sql } from "drizzle-orm";
import * as schema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import { inventoryQueue } from "../config/queue.js";

export async function requeueRecentErpOrders(): Promise<void> {
  const orders = await db
    .select({
      orderId: schema.orders.id,
      orderNumber: schema.orders.orderNumber,
      organizationId: schema.orders.organizationId,
      outletId: schema.orders.outletId,
    })
    .from(schema.orders)
    .where(and(like(schema.orders.orderNumber, "ORD-%"), gte(schema.orders.createdAt, new Date(Date.now() - 48 * 3_600_000)),
      sql`not exists (select 1 from ${schema.stockTransactions} where ${schema.stockTransactions.orderId} = ${schema.orders.id})`))
    .orderBy(desc(schema.orders.createdAt))
    .limit(1_000);
  if (orders.length > 0) await inventoryQueue.addBulk(orders.map((data) => ({ name: "reconcile-order", data })));
}
