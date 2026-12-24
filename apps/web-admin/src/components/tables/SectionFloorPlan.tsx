"use client";

/**
 * Floor plan of one section, as the POS and Captain draw it.
 *
 * Read mode shows each table where it stands, colored by status. Edit mode
 * lets a manager drag tables, resize them from the corner handle and switch
 * them between square and round. Moves that would overlap another table are
 * refused. Changes go to `onLayoutChange`; the page saves them.
 */

import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { DiningTable, TableLayout, TableStatus } from "@gusto/api-contracts";
import {
  resolveFloorPlan,
  rectsOverlap,
  FLOOR_PLAN_MAX,
  TABLE_MAX_SPAN,
  type FloorRect,
} from "@gusto/core-logic";
import { Users, Circle, Square, MoreVertical, Edit, Trash2 } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";

const CELL = 44;
/** Free cells shown past the furthest table while editing, so there is room to move into. */
const EDIT_MARGIN = 4;

const STATUS_STYLE: Record<TableStatus, string> = {
  AVAILABLE: "bg-emerald-50 ring-emerald-300 text-emerald-900",
  OCCUPIED: "bg-red-50 ring-red-300 text-red-900",
  RESERVED: "bg-amber-50 ring-amber-300 text-amber-900",
  CLEANING: "bg-gray-100 ring-gray-300 text-gray-700",
};

type Drag = {
  id: string;
  mode: "move" | "resize";
  startX: number;
  startY: number;
  origin: FloorRect;
  rect: FloorRect;
  valid: boolean;
};

interface SectionFloorPlanProps {
  tables: DiningTable[];
  editing: boolean;
  /** Unsaved layout per table id; overrides what the table holds. */
  draft: Record<string, TableLayout>;
  onLayoutChange: (layout: TableLayout) => void;
  onEdit: (table: DiningTable) => void;
  onDelete: (id: string) => void;
}

export function SectionFloorPlan({
  tables,
  editing,
  draft,
  onLayoutChange,
  onEdit,
  onDelete,
}: SectionFloorPlanProps) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);

  const merged = tables.map((t) => (draft[t.id] ? { ...t, ...draft[t.id] } : t));
  const plan = resolveFloorPlan(merged);

  const cols = Math.min(FLOOR_PLAN_MAX, plan.cols + (editing ? EDIT_MARGIN : 0));
  const rows = Math.min(FLOOR_PLAN_MAX, plan.rows + (editing ? EDIT_MARGIN : 0));

  const canPlace = (id: string, rect: FloorRect) =>
    rect.x >= 0 &&
    rect.y >= 0 &&
    rect.x + rect.width <= FLOOR_PLAN_MAX &&
    rect.y + rect.height <= FLOOR_PLAN_MAX &&
    !plan.tables.some((other) => other.id !== id && rectsOverlap(rect, other));

  const startDrag = (e: ReactPointerEvent, id: string, mode: Drag["mode"], origin: FloorRect) => {
    if (!editing || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const next = { id, mode, startX: e.clientX, startY: e.clientY, origin, rect: origin, valid: true };
    dragRef.current = next;
    setDrag(next);
  };

  const moveDrag = (e: ReactPointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = Math.round((e.clientX - d.startX) / CELL);
    const dy = Math.round((e.clientY - d.startY) / CELL);
    const rect =
      d.mode === "move"
        ? { ...d.origin, x: Math.max(0, d.origin.x + dx), y: Math.max(0, d.origin.y + dy) }
        : {
            ...d.origin,
            width: Math.min(TABLE_MAX_SPAN, Math.max(1, d.origin.width + dx)),
            height: Math.min(TABLE_MAX_SPAN, Math.max(1, d.origin.height + dy)),
          };
    if (rect.x === d.rect.x && rect.y === d.rect.y && rect.width === d.rect.width && rect.height === d.rect.height) {
      return;
    }
    const next = { ...d, rect, valid: canPlace(d.id, rect) };
    dragRef.current = next;
    setDrag(next);
  };

  const endDrag = () => {
    const d = dragRef.current;
    dragRef.current = null;
    setDrag(null);
    if (!d || !d.valid) return;
    const table = plan.tables.find((t) => t.id === d.id);
    if (!table) return;
    onLayoutChange({
      id: d.id,
      posX: d.rect.x,
      posY: d.rect.y,
      width: d.rect.width,
      height: d.rect.height,
      shape: table.shape,
    });
  };

  return (
    <div className="overflow-auto rounded-lg border border-gray-100 bg-gray-50/60">
      <div
        className="relative"
        style={{
          width: cols * CELL,
          height: rows * CELL,
          backgroundImage: editing
            ? "linear-gradient(to right, rgb(229 231 235) 1px, transparent 1px), linear-gradient(to bottom, rgb(229 231 235) 1px, transparent 1px)"
            : undefined,
          backgroundSize: `${CELL}px ${CELL}px`,
        }}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        {plan.tables.map((table) => {
          const active = drag?.id === table.id ? drag : null;
          const rect = active ? active.rect : table;
          const pad = 4;
          return (
            <div
              key={table.id}
              onPointerDown={(e) => startDrag(e, table.id, "move", table)}
              className={`group absolute flex flex-col items-center justify-center ring-1 shadow-xs select-none transition-[box-shadow] ${
                STATUS_STYLE[table.status] ?? STATUS_STYLE.AVAILABLE
              } ${table.shape === "ROUND" ? "rounded-full" : "rounded-xl"} ${
                editing ? "cursor-grab active:cursor-grabbing" : ""
              } ${active ? (active.valid ? "ring-2 ring-blue-500 z-20 opacity-90" : "ring-2 ring-red-500 z-20 opacity-90") : "z-10"}`}
              style={{
                left: rect.x * CELL + pad,
                top: rect.y * CELL + pad,
                width: rect.width * CELL - pad * 2,
                height: rect.height * CELL - pad * 2,
                touchAction: editing ? "none" : undefined,
              }}
            >
              <span className="text-sm font-bold leading-tight truncate max-w-full px-1">{table.name}</span>
              <span className="flex items-center gap-0.5 text-[11px] opacity-70">
                <Users className="w-3 h-3" />
                {table.capacity}
              </span>

              {editing ? (
                <>
                  <button
                    type="button"
                    title={table.shape === "ROUND" ? "Make square" : "Make round"}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() =>
                      onLayoutChange({
                        id: table.id,
                        posX: table.x,
                        posY: table.y,
                        width: table.width,
                        height: table.height,
                        shape: table.shape === "ROUND" ? "SQUARE" : "ROUND",
                      })
                    }
                    className="absolute -top-2 -left-2 h-5 w-5 rounded-full bg-white border border-gray-300 shadow-xs flex items-center justify-center text-gray-600 hover:text-blue-600 opacity-0 group-hover:opacity-100"
                  >
                    {table.shape === "ROUND" ? <Square className="w-3 h-3" /> : <Circle className="w-3 h-3" />}
                  </button>
                  <div
                    title="Drag to resize"
                    onPointerDown={(e) => startDrag(e, table.id, "resize", table)}
                    className="absolute -bottom-1 -right-1 h-3.5 w-3.5 rounded-sm bg-blue-600 border-2 border-white cursor-nwse-resize"
                  />
                </>
              ) : (
                <div className="absolute top-0.5 right-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100">
                  <DropdownMenu>
                    <DropdownMenuTrigger>
                      <Button variant="ghost" size="icon" className="h-6 w-6">
                        <MoreVertical className="w-3 h-3" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onClick={() => onEdit(table)}>
                        <Edit className="w-4 h-4 mr-2" />
                        Edit
                      </DropdownMenuItem>
                      <DropdownMenuItem className="text-red-600" onClick={() => onDelete(table.id)}>
                        <Trash2 className="w-4 h-4 mr-2" />
                        Delete
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
