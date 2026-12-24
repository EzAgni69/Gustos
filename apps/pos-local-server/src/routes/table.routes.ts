/**
 * Gusto POS Local Server — Table Routes
 *
 * Dining table management — status updates and transfers.
 */

import { Router, type Request, type Response } from "express";
import { eq, and, desc, inArray, notInArray } from "drizzle-orm";
import * as schema from "@gusto/db-schema/local";
import { db } from "../db/index.js";
import {
  emitTableStatusChanged,
  emitTableSwapped,
  emitTableMerged,
  emitOrderUpdated,
} from "../socket/events.js";
import {
  mergeOrders,
  getOrderById,
  hasLiveItems,
  closeEmptyOrdersOnTable,
  openOrdersOnTable,
  settleTableAfter,
  OPEN_STATUSES,
} from "../services/order.service.js";
import { optionalText } from "../utils/input.js";
import { atomic } from "../db/tx.js";
import { queueSyncEvent } from "../services/sync.service.js";
import { v4 as uuid } from "uuid";

const TABLE_STATUSES = ["AVAILABLE", "OCCUPIED", "RESERVED", "CLEANING"];
const RESERVATION_STATUSES = ["ACTIVE", "COMPLETED", "CANCELLED"];
const ORGANIZATION_ID = process.env.ORGANIZATION_ID || "local-org";

/** Parse a reservation window; throws a user-facing error when it is unusable. */
function parseReservationWindow(reservationTime: unknown, durationMins: unknown) {
  const start = new Date(String(reservationTime ?? "")).getTime();
  if (!Number.isFinite(start)) throw new Error("reservationTime must be a valid date/time");
  const duration = durationMins === undefined || durationMins === null ? 60 : Number(durationMins);
  if (!Number.isInteger(duration) || duration < 15 || duration > 24 * 60) {
    throw new Error("durationMins must be between 15 and 1440");
  }
  return { start, end: start + duration * 60_000, duration, iso: new Date(start).toISOString() };
}

function notifyCloudTable(table: { id: string; name: string; outletId: string }, status: string, orderId?: string | null) {
  queueSyncEvent("TABLE_STATUS_CHANGED", {
    tableId: table.id,
    tableName: table.name,
    status,
    orderId: orderId ?? undefined,
    outletId: table.outletId,
    organizationId: ORGANIZATION_ID,
  });
}

/** Two table ids from a request body, or null after answering 400. */
function readTableIds(req: Request, res: Response, first: string, second: string): [string, string] | null {
  const a = req.body?.[first];
  const b = req.body?.[second];
  if (typeof a === "string" && a && typeof b === "string" && b) return [a, b];
  res.status(400).json({ success: false, message: `${first} and ${second} are required` });
  return null;
}

const isOpen = (orderId: string | null) => {
  const order = orderId ? db.select().from(schema.orders).where(eq(schema.orders.id, orderId)).get() : undefined;
  return !!order && OPEN_STATUSES.includes(order.status);
};

const router = Router();

/**
 * GET /api/tables
 * List all dining tables with current status and active order.
 */
router.get("/", (_req, res) => {
  try {
    const tables = db
      .select()
      .from(schema.diningTables)
      .orderBy(schema.diningTables.sortOrder)
      .all();

    // Every open bill in one go: this list is refreshed by every device after every change
    const open = db
      .select()
      .from(schema.orders)
      .where(inArray(schema.orders.status, OPEN_STATUSES))
      .orderBy(desc(schema.orders.createdAt))
      .all();
    // A draft without items is only a tapped table, not a bill
    const drafts = open.filter((o) => o.status === "DRAFT").map((o) => o.id);
    const started = new Set<string>();
    for (let i = 0; i < drafts.length; i += 500) {
      db.selectDistinct({ id: schema.orderItems.orderId })
        .from(schema.orderItems)
        .where(inArray(schema.orderItems.orderId, drafts.slice(i, i + 500)))
        .all()
        .forEach((r) => started.add(r.id));
    }
    const bills = open.filter((o) => o.status !== "DRAFT" || started.has(o.id));
    const billById = new Map(bills.map((o) => [o.id, o]));
    const newestOnTable = new Map<string, (typeof bills)[number]>();
    for (const o of bills) if (o.tableId && !newestOnTable.has(o.tableId)) newestOnTable.set(o.tableId, o);

    const enriched = tables.map((table) => {
      const order = (table.currentOrderId ? billById.get(table.currentOrderId) : undefined) ?? newestOnTable.get(table.id) ?? null;

      const activeStatus = order
        ? (table.status === "AVAILABLE" || table.status === "VACANT" ? "OCCUPIED" : table.status)
        : (table.status === "OCCUPIED" || table.status === "BILLED" ? "AVAILABLE" : table.status);

      return {
        ...table,
        status: activeStatus,
        currentOrderId: order ? order.id : null,
        currentOrder: order
          ? {
              id: order.id,
              orderNumber: order.orderNumber,
              totalAmount: order.totalAmount,
              waiterName: order.waiterName,
              paxCount: order.paxCount,
              createdAt: order.createdAt,
            }
          : null,
      };
    });

    res.json({ success: true, data: enriched });
  } catch (err: any) {
    console.error("[GET /api/tables Error]", err);
    res.status(500).json({ success: false, message: err?.message || "Error fetching tables" });
  }
});

/**
 * GET /api/tables/:id/order
 * Get the current active order for a table with all items.
 */
router.get("/:id/order", (req, res) => {
  try {
    const { id } = req.params;
    const table = db
      .select()
      .from(schema.diningTables)
      .where(eq(schema.diningTables.id, id!))
      .get();

    if (!table) {
      res.status(404).json({ success: false, message: "Table not found" });
      return;
    }

    let orderId = table.currentOrderId;
    if (orderId) {
      const existing = db
        .select()
        .from(schema.orders)
        .where(eq(schema.orders.id, orderId))
        .get();
      if (!existing || existing.status === "COMPLETED" || existing.status === "CANCELLED" || existing.status === "MERGED") {
        orderId = null;
      } else if (existing.status === "DRAFT") {
        const hasItems = db
          .select()
          .from(schema.orderItems)
          .where(eq(schema.orderItems.orderId, existing.id))
          .get();
        if (!hasItems) {
          orderId = null;
        }
      }
    }

    if (!orderId) {
      const candidates = db
        .select()
        .from(schema.orders)
        .where(
          and(
            eq(schema.orders.tableId, id!),
            notInArray(schema.orders.status, ["COMPLETED", "CANCELLED", "MERGED"])
          )
        )
        .orderBy(desc(schema.orders.createdAt))
        .all();

      const active = candidates.find((candidate) => {
        if (candidate.status === "DRAFT") {
          const hasItems = db
            .select()
            .from(schema.orderItems)
            .where(eq(schema.orderItems.orderId, candidate.id))
            .get();
          return !!hasItems;
        }
        return true;
      });

      if (active) {
        orderId = active.id;
        db.update(schema.diningTables)
          .set({ status: "OCCUPIED", currentOrderId: active.id })
          .where(eq(schema.diningTables.id, id!))
          .run();
      }
    }

    if (!orderId) {
      if (table.status === "OCCUPIED") {
        db.update(schema.diningTables)
          .set({ status: "AVAILABLE", currentOrderId: null })
          .where(eq(schema.diningTables.id, id!))
          .run();
      }
      res.json({ success: true, data: null, message: "No active order for this table" });
      return;
    }

    const fullOrder = getOrderById(orderId);
    res.json({ success: true, data: fullOrder });
  } catch (err: any) {
    console.error("[GET /api/tables/:id/order Error]", err);
    res.status(500).json({ success: false, message: err?.message || "Failed to fetch table order" });
  }
});

/**
 * PATCH /api/tables/:id/status
 * Update table status.
 */
router.patch("/:id/status", (req, res) => {
  const { id } = req.params;
  const status = String((req.body as { status?: unknown }).status ?? "").toUpperCase();
  if (!TABLE_STATUSES.includes(status)) {
    res.status(400).json({ success: false, message: `status must be one of ${TABLE_STATUSES.join(", ")}` });
    return;
  }

  const table = db
    .select()
    .from(schema.diningTables)
    .where(eq(schema.diningTables.id, id!))
    .get();

  if (!table) {
    res.status(404).json({ success: false, message: "Table not found" });
    return;
  }

  if (status !== "OCCUPIED") {
    const unpaid = openOrdersOnTable(id!).find((o) => hasLiveItems(o.id));
    if (unpaid) {
      res.status(409).json({
        success: false,
        message: `${table.name} has an unpaid bill (${unpaid.orderNumber}). Take the payment, move it or cancel it first.`,
      });
      return;
    }
  }

  atomic(() => {
    if (status !== "OCCUPIED") {
      settleTableAfter({ id: "", tableId: id!, organizationId: ORGANIZATION_ID, outletId: table.outletId }, req.currentUser?.id, { closeEmpty: true });
    }
    db.update(schema.diningTables)
      .set({ status, ...(status !== "OCCUPIED" ? { currentOrderId: null } : {}) })
      .where(eq(schema.diningTables.id, id!))
      .run();
  });

  const updatedTable = db.select().from(schema.diningTables).where(eq(schema.diningTables.id, id!)).get();
  emitTableStatusChanged({ tableId: id, tableName: updatedTable?.name, status });
  notifyCloudTable(table, status);

  res.json({
    success: true,
    data: { id, status },
    message: `Table status updated to ${status}`,
  });
});

/**
 * POST /api/tables/transfer
 * Transfer order from one table to another.
 */
router.post("/transfer", (req, res) => {
  const ids = readTableIds(req, res, "fromTableId", "toTableId");
  if (!ids) return;
  const [fromTableId, toTableId] = ids;

  const fromTable = db
    .select()
    .from(schema.diningTables)
    .where(eq(schema.diningTables.id, fromTableId))
    .get();

  const toTable = db
    .select()
    .from(schema.diningTables)
    .where(eq(schema.diningTables.id, toTableId))
    .get();

  if (!fromTable || !toTable) {
    res.status(404).json({ success: false, message: "Table not found" });
    return;
  }

  if (fromTableId === toTableId) {
    res.status(400).json({ success: false, message: "Source and target table are the same" });
    return;
  }

  if (toTable.status !== "AVAILABLE" || toTable.currentOrderId || openOrdersOnTable(toTableId).some((o) => hasLiveItems(o.id))) {
    res.status(400).json({ success: false, message: "Target table is not available" });
    return;
  }

  const orderId = fromTable.currentOrderId;
  const order = orderId ? db.select().from(schema.orders).where(eq(schema.orders.id, orderId)).get() : undefined;
  if (!orderId || !order || ["COMPLETED", "CANCELLED", "MERGED"].includes(order.status)) {
    res.status(400).json({ success: false, message: "Source table has no active order" });
    return;
  }

  try {
    atomic(() => {
      closeEmptyOrdersOnTable(toTableId, orderId, req.currentUser?.id);
      // Move order to new table
      db.update(schema.orders)
        .set({ tableId: toTableId, updatedAt: new Date().toISOString() })
        .where(eq(schema.orders.id, orderId))
        .run();

      // Update table statuses
      settleTableAfter({ ...order, tableId: fromTableId }, req.currentUser?.id);

      db.update(schema.diningTables)
        .set({ status: "OCCUPIED", currentOrderId: orderId })
        .where(eq(schema.diningTables.id, toTableId))
        .run();

      db.insert(schema.eventLog)
        .values({
          id: uuid(),
          orderId,
          eventType: "TABLE_TRANSFERRED",
          payload: JSON.stringify({ fromTableId, fromTableName: fromTable.name, toTableId, toTableName: toTable.name }),
          userId: req.currentUser?.id,
          createdAt: new Date().toISOString(),
        })
        .run();

      notifyCloudTable(toTable, "OCCUPIED", orderId);

      emitTableStatusChanged({ tableId: toTableId, tableName: toTable.name, status: "OCCUPIED", orderId });
      emitOrderUpdated({ type: "TABLE_TRANSFERRED", orderId });
    });
  } catch (err) {
    console.error("[POST /api/tables/transfer Error]", err);
    res.status(500).json({ success: false, message: err instanceof Error ? err.message : "Failed to transfer table" });
    return;
  }

  res.json({
    success: true,
    message: `Order transferred from ${fromTable.name} to ${toTable.name}`,
  });
});

/**
 * POST /api/tables/swap
 * Swap orders between two occupied tables.
 */
router.post("/swap", (req, res) => {
  try {
    const ids = readTableIds(req, res, "tableAId", "tableBId");
    if (!ids) return;
    const [tableAId, tableBId] = ids;

    const tableA = db.select().from(schema.diningTables).where(eq(schema.diningTables.id, tableAId)).get();
    const tableB = db.select().from(schema.diningTables).where(eq(schema.diningTables.id, tableBId)).get();

    if (!tableA || !tableB) {
      res.status(404).json({ success: false, message: "One or both tables not found" });
      return;
    }

    if (!tableA.currentOrderId || !tableB.currentOrderId || !isOpen(tableA.currentOrderId) || !isOpen(tableB.currentOrderId)) {
      res.status(400).json({ success: false, message: "Both tables must have active orders to swap" });
      return;
    }

    if (tableAId === tableBId) {
      res.status(400).json({ success: false, message: "Choose two different tables to swap" });
      return;
    }

    const orderAId = tableA.currentOrderId;
    const orderBId = tableB.currentOrderId;
    const now = new Date().toISOString();

    atomic(() => {
      // Swap order tableId references
      db.update(schema.orders)
        .set({ tableId: tableBId, updatedAt: now })
        .where(eq(schema.orders.id, orderAId))
        .run();

      db.update(schema.orders)
        .set({ tableId: tableAId, updatedAt: now })
        .where(eq(schema.orders.id, orderBId))
        .run();

      // Swap table currentOrderId references
      db.update(schema.diningTables)
        .set({ currentOrderId: orderBId, status: tableB.status })
        .where(eq(schema.diningTables.id, tableAId))
        .run();

      db.update(schema.diningTables)
        .set({ currentOrderId: orderAId, status: tableA.status })
        .where(eq(schema.diningTables.id, tableBId))
        .run();

      emitTableSwapped({
        tableAId,
        tableAName: tableA.name,
        tableBId,
        tableBName: tableB.name,
        orderAId,
        orderBId,
        statusA: tableB.status,
        statusB: tableA.status,
      });
      // Mirror both orders (new table) to the Cloud ERP
      emitOrderUpdated({ type: "TABLE_SWAPPED", orderId: orderAId });
      emitOrderUpdated({ type: "TABLE_SWAPPED", orderId: orderBId });
    });

    res.json({
      success: true,
      message: `Orders swapped between ${tableA.name} and ${tableB.name}`,
    });
  } catch (err: any) {
    console.error("[POST /api/tables/swap Error]", err);
    res.status(500).json({ success: false, message: err?.message || "Failed to swap tables" });
  }
});

/**
 * POST /api/tables/merge
 * Merge orders from source table into target table.
 * Source table is released to AVAILABLE.
 */
router.post("/merge", (req, res) => {
  try {
    const ids = readTableIds(req, res, "sourceTableId", "targetTableId");
    if (!ids) return;
    const [sourceTableId, targetTableId] = ids;

    const sourceTable = db.select().from(schema.diningTables).where(eq(schema.diningTables.id, sourceTableId)).get();
    const targetTable = db.select().from(schema.diningTables).where(eq(schema.diningTables.id, targetTableId)).get();

    if (!sourceTable || !targetTable) {
      res.status(404).json({ success: false, message: "One or both tables not found" });
      return;
    }

    if (sourceTableId === targetTableId) {
      res.status(400).json({ success: false, message: "Choose two different tables to merge" });
      return;
    }

    if (!sourceTable.currentOrderId) {
      res.status(400).json({ success: false, message: "Source table has no active order" });
      return;
    }

    if (!targetTable.currentOrderId) {
      res.status(400).json({ success: false, message: "Target table has no active order to merge into" });
      return;
    }

    // Use the order service to merge
    const mergedOrder = mergeOrders(
      sourceTable.currentOrderId,
      targetTable.currentOrderId,
      req.currentUser?.id
    );

    emitTableMerged({
      sourceTableId,
      sourceTableName: sourceTable.name,
      targetTableId,
      targetTableName: targetTable.name,
      targetOrderId: targetTable.currentOrderId,
      sourceOrderId: sourceTable.currentOrderId,
    });

    res.json({
      success: true,
      data: mergedOrder,
      message: `${sourceTable.name} merged into ${targetTable.name}`,
    });
  } catch (err: any) {
    console.error("[POST /api/tables/merge Error]", err);
    res.status(400).json({ success: false, message: err?.message || "Failed to merge tables" });
  }
});

/**
 * GET /api/tables/:id/reservations
 * List active reservations for a table.
 */
router.get("/:id/reservations", (req, res) => {
  const { id } = req.params;

  const reservations = db
    .select()
    .from(schema.tableReservations)
    .where(
      eq(schema.tableReservations.tableId, id!)
    )
    .all();

  // Filter only ACTIVE ones if needed, or return all so UI can see
  const activeReservations = reservations.filter((r) => r.status === "ACTIVE");

  res.json({ success: true, data: activeReservations });
});

/**
 * POST /api/tables/:id/reservations
 * Create a new reservation.
 */
router.post("/:id/reservations", (req, res) => {
  const { id } = req.params;
  const { customerName, reservationTime, durationMins } = req.body as {
    customerName?: string;
    reservationTime: string;
    durationMins?: number;
  };

  const table = db
    .select()
    .from(schema.diningTables)
    .where(eq(schema.diningTables.id, id!))
    .get();

  if (!table) {
    res.status(404).json({ success: false, message: "Table not found" });
    return;
  }

  let window: ReturnType<typeof parseReservationWindow>;
  try {
    window = parseReservationWindow(reservationTime, durationMins);
  } catch (err) {
    res.status(400).json({ success: false, message: (err as Error).message });
    return;
  }
  // Allow a little slack for clock drift, but a booking in the past is a mistake
  if (window.end < Date.now()) {
    res.status(400).json({ success: false, message: "Reservation time is in the past" });
    return;
  }
  const newStart = window.start;
  const dur = window.duration;
  const newEnd = window.end;

  // Check overlap
  const existingReservations = db
    .select()
    .from(schema.tableReservations)
    .where(eq(schema.tableReservations.tableId, id!))
    .all()
    .filter((r) => r.status === "ACTIVE");

  for (const r of existingReservations) {
    const existingStart = new Date(r.reservationTime).getTime();
    const existingEnd = existingStart + r.durationMins * 60 * 1000;

    if (newStart < existingEnd && newEnd > existingStart) {
      res.status(409).json({ success: false, message: "Time slot conflict with existing reservation." });
      return;
    }
  }

  const newId = uuid();
  db.insert(schema.tableReservations)
    .values({
      id: newId,
      outletId: table.outletId,
      tableId: id!,
      customerName: typeof customerName === "string" && customerName.trim() ? customerName.trim().slice(0, 120) : null,
      reservationTime: window.iso,
      durationMins: dur,
      status: "ACTIVE",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    .run();

  // Optionally update table status to RESERVED if within a certain time window, but let's keep it simple
  // UI can show reservations independently of current physical status.
  
  res.status(201).json({ success: true, message: "Reservation created", data: { id: newId } });
});

/**
 * GET /api/tables/reservations
 * List all active reservations across all tables.
 */
router.get("/reservations", (req, res) => {
  try {
    const reservations = db
      .select({
        id: schema.tableReservations.id,
        outletId: schema.tableReservations.outletId,
        tableId: schema.tableReservations.tableId,
        tableName: schema.diningTables.name,
        customerName: schema.tableReservations.customerName,
        reservationTime: schema.tableReservations.reservationTime,
        durationMins: schema.tableReservations.durationMins,
        status: schema.tableReservations.status,
      })
      .from(schema.tableReservations)
      .leftJoin(
        schema.diningTables,
        eq(schema.tableReservations.tableId, schema.diningTables.id)
      )
      .where(eq(schema.tableReservations.status, "ACTIVE"))
      .orderBy(schema.tableReservations.reservationTime)
      .all();

    res.json({ success: true, data: reservations });
  } catch (err: any) {
    console.error("[GET /api/tables/reservations Error]", err);
    res.status(500).json({ success: false, message: err?.message || "Error fetching reservations" });
  }
});

/**
 * PUT /api/tables/reservations/:id
 * Update an existing reservation.
 */
router.put("/reservations/:id", (req, res) => {
  const { id } = req.params;
  const { customerName, reservationTime, durationMins, status } = req.body as {
    customerName?: string;
    reservationTime?: string;
    durationMins?: number;
    status?: string;
  };

  const existingRes = db
    .select()
    .from(schema.tableReservations)
    .where(eq(schema.tableReservations.id, id!))
    .get();

  if (!existingRes) {
    res.status(404).json({ success: false, message: "Reservation not found" });
    return;
  }

  if (status !== undefined && !RESERVATION_STATUSES.includes(status)) {
    res.status(400).json({ success: false, message: `status must be one of ${RESERVATION_STATUSES.join(", ")}` });
    return;
  }

  let updatedTime: string;
  let updatedDur: number;
  let updatedName = existingRes.customerName;
  try {
    if (customerName !== undefined) updatedName = optionalText(customerName, "customerName", 120) ?? null;
    const window = parseReservationWindow(
      reservationTime ?? existingRes.reservationTime,
      durationMins ?? existingRes.durationMins
    );
    updatedTime = window.iso;
    updatedDur = window.duration;
  } catch (err) {
    res.status(400).json({ success: false, message: (err as Error).message });
    return;
  }
  
  // If time or duration changed and status is still ACTIVE, check conflicts again
  const currentStatus = status || existingRes.status;
  
  if (currentStatus === "ACTIVE" && (reservationTime || durationMins)) {
    const newStart = new Date(updatedTime).getTime();
    const newEnd = newStart + updatedDur * 60 * 1000;

    const otherReservations = db
      .select()
      .from(schema.tableReservations)
      .where(eq(schema.tableReservations.tableId, existingRes.tableId))
      .all()
      .filter((r) => r.status === "ACTIVE" && r.id !== id);

    for (const r of otherReservations) {
      const existingStart = new Date(r.reservationTime).getTime();
      const existingEnd = existingStart + r.durationMins * 60 * 1000;

      if (newStart < existingEnd && newEnd > existingStart) {
        res.status(409).json({ success: false, message: "Time slot conflict with existing reservation." });
        return;
      }
    }
  }

  db.update(schema.tableReservations)
    .set({
      customerName: updatedName,
      reservationTime: updatedTime,
      durationMins: updatedDur,
      status: currentStatus,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(schema.tableReservations.id, id!))
    .run();

  res.json({ success: true, message: "Reservation updated" });
});

export { router as tableRoutes };
