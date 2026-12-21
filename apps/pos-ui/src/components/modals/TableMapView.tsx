import React, { useEffect, useMemo, useRef, useState } from "react";
import { resolveFloorPlan, type PlacedTable } from "@gusto/core-logic";
import { useTableStore, type POSTable } from "../../store/useTableStore";
import { useCartStore } from "../../store/useCartStore";
import { useUIStore } from "../../store/useUIStore";
import { ReservationModal } from "./ReservationModal";
import { GlobalReservationsModal } from "./GlobalReservationsModal";
import { TableActionsSheet } from "./TableActionsSheet";
import { Calendar, ListTodo, Lock } from "lucide-react";
import { useAuthStore } from "../../store/useAuthStore";
import { getSocket } from "../../hooks/useSocket";

const MIN_CELL_PX = 36;
const MAX_CELL_PX = 110;
const TILE_GAP_PX = 4;

interface FloorTableProps {
  table: PlacedTable<POSTable>;
  cell: number;
  currentUserName: string;
  onClick: () => void;
  onReserve: () => void;
  onBill: () => void;
  onSettle: () => void;
}

/** One table on the floor plan. Shows more detail the more room it has. */
const FloorTable: React.FC<FloorTableProps> = ({ table, cell, currentUserName, onClick, onReserve, onBill, onSettle }) => {
  const width = table.width * cell - TILE_GAP_PX * 2;
  const height = table.height * cell - TILE_GAP_PX * 2;
  const round = table.shape === "ROUND";
  const active = table.status === "OCCUPIED" || table.status === "BILLED";
  const roomy = width >= 120 && height >= 120;
  const compact = width < 80 || height < 70;

  let statusStyle = "border-border bg-surface hover:border-emerald-500";
  let dot = "bg-gray-500";
  if (table.status === "OCCUPIED") {
    statusStyle = "border-rose-300 bg-rose-500/10 hover:border-rose-400";
    dot = "bg-primary";
  } else if (table.status === "BILLED") {
    statusStyle = "border-amber-300 bg-amber-500/10 hover:border-amber-400 animate-pulse";
    dot = "bg-highlight";
  } else if (table.status === "RESERVED") {
    statusStyle = "border-blue-300 bg-blue-500/10 hover:border-blue-400";
    dot = "bg-blue-600";
  }

  const elapsedMins = table.seatedSince
    ? Math.round((Date.now() - table.seatedSince.getTime()) / (1000 * 60))
    : null;
  const isLockedByOther = table.lockedBy && table.lockedBy !== currentUserName;

  return (
    <div
      onClick={onClick}
      title={`${table.tableNumber} · ${table.capacity} pax · ${table.status}`}
      className={`absolute border-2 shadow-xs text-text-main flex flex-col items-center justify-center text-center overflow-hidden transition-all duration-150 ${
        round ? "rounded-full" : "rounded-2xl"
      } ${isLockedByOther ? "opacity-50 cursor-not-allowed grayscale-[30%]" : "cursor-pointer active:scale-[0.97]"} ${statusStyle}`}
      style={{
        left: table.x * cell + TILE_GAP_PX,
        top: table.y * cell + TILE_GAP_PX,
        width,
        height,
      }}
    >
      {isLockedByOther && (
        <div className="absolute inset-0 bg-background/60 backdrop-blur-[1px] flex flex-col items-center justify-center z-10">
          <Lock size={18} className="text-text-main mb-0.5" />
          {!compact && (
            <span className="text-[10px] font-bold text-text-main bg-surface/80 px-2 py-0.5 rounded">{table.lockedBy}</span>
          )}
        </div>
      )}

      {/* Reservations (corner button; kept inside the circle on round tables) */}
      {!compact && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            onReserve();
          }}
          className={`absolute p-1 text-text-muted hover:text-text-main bg-background/80 hover:bg-surface-hover rounded border border-border/60 transition-colors ${
            round ? "top-[14%] right-[14%]" : "top-1.5 right-1.5"
          }`}
          title="Reservations"
        >
          <Calendar size={12} />
        </button>
      )}

      <div className="flex items-center gap-1.5 max-w-full px-1">
        <span className={`w-2 h-2 rounded-full shrink-0 ${dot}`} />
        <span className={`${compact ? "text-sm" : "text-base"} font-black tracking-tight truncate`}>{table.tableNumber}</span>
      </div>

      {active ? (
        <>
          <span className={`${compact ? "text-[11px]" : "text-sm"} font-extrabold font-mono text-primary`}>
            ₹{table.currentBillAmount ?? 0}
          </span>
          {!compact && (
            <span className="text-[10px] text-text-muted font-medium truncate max-w-full px-2">
              {table.assignedWaiter || "Counter"}
              {elapsedMins !== null && ` · ${elapsedMins}m`}
            </span>
          )}
          {roomy && (
            <div className="mt-1.5 flex items-center gap-1">
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onBill();
                }}
                className="bg-surface hover:bg-surface-hover text-[10px] font-bold py-1 px-2 rounded-lg border border-border-hover shadow-xs active:scale-95"
                title="Preview / Print Bill Paper [F11]"
              >
                🧾 Bill
              </button>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onSettle();
                }}
                className="bg-primary hover:bg-primary-hover text-[10px] font-bold py-1 px-2 rounded-lg text-text-inverse shadow-xs active:scale-95"
                title="Settle Payment [F12]"
              >
                💳 Settle
              </button>
            </div>
          )}
        </>
      ) : (
        !compact && <span className="text-[11px] font-mono text-text-muted">{table.capacity} pax</span>
      )}
    </div>
  );
};

export const TableMapView: React.FC = () => {
  const { areas, tables, selectedAreaId, setSelectedArea } = useTableStore();
  const { loadTableOrder } = useCartStore();
  const { setActiveView, showNotification, openModal } = useUIStore();
  const { user } = useAuthStore();
  const [reservingTable, setReservingTable] = React.useState<POSTable | null>(null);
  const [showGlobalReservations, setShowGlobalReservations] = React.useState(false);
  const [actionTable, setActionTable] = React.useState<POSTable | null>(null);

  const currentUserName = user?.name || "Unknown";

  const currentArea = areas.find((a) => a.id === selectedAreaId) || areas[0];
  const areaTables = useMemo(() => tables.filter((t) => t.areaId === currentArea?.id), [tables, currentArea]);

  // Same placement as the ERP editor and the Captain app.
  const plan = useMemo(
    () => resolveFloorPlan([...areaTables].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))),
    [areaTables]
  );

  // Scale the plan to fill the available space; scroll only on very small screens.
  const floorRef = useRef<HTMLDivElement>(null);
  const [floorSize, setFloorSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = floorRef.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setFloorSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const cell = Math.max(
    MIN_CELL_PX,
    Math.min(MAX_CELL_PX, Math.floor(Math.min(floorSize.width / plan.cols, floorSize.height / plan.rows)) || MIN_CELL_PX)
  );

  // Status counters
  const counts = useMemo(() => {
    let vacant = 0, occupied = 0, billed = 0, reserved = 0;
    for (const t of tables) {
      if (t.status === "VACANT") vacant++;
      else if (t.status === "OCCUPIED") occupied++;
      else if (t.status === "BILLED") billed++;
      else if (t.status === "RESERVED") reserved++;
    }
    return { VACANT: vacant, OCCUPIED: occupied, BILLED: billed, RESERVED: reserved };
  }, [tables]);

  // Active counts per area
  const areaActiveCounts = useMemo(() => {
    const countsMap = new Map<string, number>();
    for (const t of tables) {
      if (t.status === "OCCUPIED" || t.status === "BILLED") {
        countsMap.set(t.areaId, (countsMap.get(t.areaId) || 0) + 1);
      }
    }
    return countsMap;
  }, [tables]);

  const notifyIfLocked = (table: POSTable): boolean => {
    const isLockedByOther = table.lockedBy && table.lockedBy !== currentUserName;
    if (isLockedByOther) {
      showNotification(`🔒 Table ${table.tableNumber} is currently being edited by ${table.lockedBy}`);
    }
    return !!isLockedByOther;
  };

  // Tap on a table: occupied/billed tables get the quick-action sheet
  // (Open Bill / Transfer / Swap / Merge); others open straight away.
  const handleTableClick = async (table: POSTable) => {
    if (notifyIfLocked(table)) return;
    if ((table.status === "OCCUPIED" || table.status === "BILLED") && table.currentOrderId) {
      setActionTable(table);
      return;
    }
    await openTable(table);
  };

  const openTable = async (table: POSTable) => {
    if (notifyIfLocked(table)) return;

    // Lock the table for us
    getSocket().emit("table:lock", { tableId: table.id, lockedBy: currentUserName });

    // The previous bill could not be saved, so the cart stayed on it
    const stayedOnOldBill = () => {
      if (useCartStore.getState().tableId === table.id) return false;
      getSocket().emit("table:unlock", { tableId: table.id });
      setActiveView("BILLING");
      return true;
    };

    if (table.status === "VACANT") {
      await loadTableOrder(table.id, table.tableNumber);
      if (stayedOnOldBill()) return;
      setActiveView("BILLING");
      showNotification(`🍽️ Seating table: ${table.tableNumber}. Ready for order taking.`);
    } else {
      showNotification(`⏳ Loading bill for table ${table.tableNumber}...`);
      const hasOrder = await loadTableOrder(table.id, table.tableNumber, table.currentOrderId);
      if (stayedOnOldBill()) return;
      setActiveView("BILLING");
      if (hasOrder) {
        showNotification(`📍 Loaded active bill for table ${table.tableNumber} (#${table.orderNumber || "Active"}).`);
      } else {
        showNotification(`🍽️ Table ${table.tableNumber} ready for new items.`);
      }
    }
  };

  return (
    <div className="flex-1 bg-background flex flex-col h-full overflow-hidden select-none">
      {/* Top Section / Area Tabs & Status Bar */}
      <div className="bg-surface border-b border-border px-6 py-3 flex flex-col md:flex-row items-center justify-between gap-3 shrink-0">
        {/* Area Tabs */}
        <div className="flex items-center gap-2 overflow-x-auto w-full md:w-auto">
          {areas.map((area) => {
            const isSelected = area.id === selectedAreaId;
            const activeCount = areaActiveCounts.get(area.id) || 0;

            return (
              <button
                key={area.id}
                onClick={() => setSelectedArea(area.id)}
                className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold transition-all ${
                  isSelected
                    ? "bg-primary text-text-inverse shadow-md shadow-primary/30"
                    : "bg-surface-hover text-text-muted hover:text-text-main hover:bg-surface-hover"
                }`}
              >
                <span>{area.name}</span>
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded font-mono ${
                    isSelected ? "bg-orange-700 text-orange-200" : "bg-surface text-text-muted"
                  }`}
                >
                  {activeCount}/{area.tableCount} Active
                </span>
              </button>
            );
          })}
        </div>

        {/* Legend / Status Counters */}
        <div className="flex items-center gap-3 bg-background px-3 py-1.5 rounded-xl border border-border text-xs font-semibold shrink-0">
          <div className="flex items-center gap-1.5 text-text-main">
            <span className="w-2.5 h-2.5 rounded-full bg-gray-500" />
            <span>Vacant ({counts.VACANT})</span>
          </div>
          <div className="flex items-center gap-1.5 text-primary">
            <span className="w-2.5 h-2.5 rounded-full bg-primary" />
            <span>Occupied ({counts.OCCUPIED})</span>
          </div>
          <div className="flex items-center gap-1.5 text-amber-700">
            <span className="w-2.5 h-2.5 rounded-full bg-highlight-hover animate-pulse" />
            <span>Billed ({counts.BILLED})</span>
          </div>
          <div className="flex items-center gap-1.5 text-blue-700 border-r border-border pr-3">
            <span className="w-2.5 h-2.5 rounded-full bg-blue-600" />
            <span>Reserved ({counts.RESERVED})</span>
          </div>
          
          <button
            onClick={() => setShowGlobalReservations(true)}
            className="flex items-center gap-2 text-text-muted hover:text-text-main transition-colors"
            title="View All Bookings"
          >
            <ListTodo size={14} />
            <span>All Bookings</span>
          </button>
        </div>
      </div>

      {/* Floor Plan (layout set in the ERP; same map as the Captain app) */}
      <div ref={floorRef} className="flex-1 overflow-auto p-6">
        <div className="relative mx-auto" style={{ width: plan.cols * cell, height: plan.rows * cell }}>
          {plan.tables.map((table) => (
            <FloorTable
              key={table.id}
              table={table}
              cell={cell}
              currentUserName={currentUserName}
              onClick={() => handleTableClick(table)}
              onReserve={() => setReservingTable(table)}
              onBill={async () => {
                await openTable(table);
                openModal("BILL_PREVIEW");
              }}
              onSettle={async () => {
                await openTable(table);
                openModal("PAYMENT");
              }}
            />
          ))}
        </div>
      </div>

      {/* Bottom Switch back helper */}
      <div className="bg-surface border-t border-border px-6 py-3 flex items-center justify-between text-xs text-text-muted font-mono shrink-0">
        <div>Press F5 anytime to return directly to Billing Counter screen</div>
        <button
          onClick={() => setActiveView("BILLING")}
          className="bg-surface-hover hover:bg-surface-hover text-text-main px-4 py-1.5 rounded-lg border border-border-hover font-sans font-bold"
        >
          Return to Billing [F5]
        </button>
      </div>

      {reservingTable && (
        <ReservationModal
          table={reservingTable}
          onClose={() => setReservingTable(null)}
        />
      )}

      {actionTable && (
        <TableActionsSheet
          table={actionTable}
          currentUserName={currentUserName}
          onClose={() => setActionTable(null)}
          onOpenBill={() => {
            const t = actionTable;
            setActionTable(null);
            openTable(t);
          }}
        />
      )}

      {showGlobalReservations && (
        <GlobalReservationsModal
          onClose={() => setShowGlobalReservations(false)}
        />
      )}
    </div>
  );
};
