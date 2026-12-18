/**
 * Gusto Core Logic — Table Floor Plan
 *
 * Tables sit on a grid of square cells. Each table stores its top-left cell
 * (posX, posY) and its size in cells (width, height). The ERP editor writes
 * these; the POS and Captain draw from them. All three call resolveFloorPlan,
 * so a section looks the same everywhere, including tables nobody has placed
 * yet (posX/posY null), which are auto-placed the same way on every device.
 */

export type FloorTableShape = "SQUARE" | "ROUND";

export interface FloorTableInput {
  id: string;
  posX?: number | null;
  posY?: number | null;
  width?: number | null;
  height?: number | null;
  shape?: string | null;
}

export interface FloorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type PlacedTable<T extends FloorTableInput> = T &
  FloorRect & {
    shape: FloorTableShape;
    /** True when the table has no saved position and was placed automatically. */
    autoPlaced: boolean;
  };

export interface FloorPlan<T extends FloorTableInput> {
  tables: PlacedTable<T>[];
  /** Grid size of the plan, in cells. Draw the plan at this aspect ratio. */
  cols: number;
  rows: number;
}

/** Smallest plan drawn, in cells, so a few tables don't fill the screen. */
export const FLOOR_PLAN_MIN_COLS = 12;
export const FLOOR_PLAN_MIN_ROWS = 8;
export const DEFAULT_TABLE_SPAN = 2;
/** Hard bounds; must match FLOOR_PLAN_MAX_CELLS / TABLE_MAX_SPAN_CELLS in api-contracts. */
export const FLOOR_PLAN_MAX = 60;
export const TABLE_MAX_SPAN = 8;

function clampInt(value: number | null | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function normalizeTableShape(shape: string | null | undefined): FloorTableShape {
  return shape === "ROUND" ? "ROUND" : "SQUARE";
}

/** Whether two rectangles overlap, optionally keeping `gap` empty cells between them. */
export function rectsOverlap(a: FloorRect, b: FloorRect, gap = 0): boolean {
  return (
    a.x < b.x + b.width + gap &&
    b.x < a.x + a.width + gap &&
    a.y < b.y + b.height + gap &&
    b.y < a.y + a.height + gap
  );
}

/**
 * Places every table of one section. Tables keep their saved position; the rest
 * fill free space left to right, top to bottom, in the order given (pass them
 * sorted by sortOrder), one empty cell apart.
 */
export function resolveFloorPlan<T extends FloorTableInput>(tables: readonly T[]): FloorPlan<T> {
  const placed: PlacedTable<T>[] = [];
  const pending: T[] = [];

  for (const t of tables) {
    const width = clampInt(t.width, 1, TABLE_MAX_SPAN, DEFAULT_TABLE_SPAN);
    const height = clampInt(t.height, 1, TABLE_MAX_SPAN, DEFAULT_TABLE_SPAN);
    if (typeof t.posX === "number" && typeof t.posY === "number") {
      const rect = {
        x: clampInt(t.posX, 0, FLOOR_PLAN_MAX - width, 0),
        y: clampInt(t.posY, 0, FLOOR_PLAN_MAX - height, 0),
        width,
        height,
      };
      // Two tables saved on the same spot: keep the first, auto-place the other.
      if (placed.some((p) => rectsOverlap(rect, p))) {
        pending.push(t);
        continue;
      }
      placed.push({ ...t, ...rect, shape: normalizeTableShape(t.shape), autoPlaced: false });
    } else {
      pending.push(t);
    }
  }

  // Auto-placed tables flow within the width of the saved layout (or the minimum).
  const flowCols = Math.max(FLOOR_PLAN_MIN_COLS, ...placed.map((p) => p.x + p.width));

  for (const t of pending) {
    const width = clampInt(t.width, 1, TABLE_MAX_SPAN, DEFAULT_TABLE_SPAN);
    const height = clampInt(t.height, 1, TABLE_MAX_SPAN, DEFAULT_TABLE_SPAN);
    let spot: { x: number; y: number } | null = null;
    for (let y = 0; y <= FLOOR_PLAN_MAX - height && !spot; y++) {
      for (let x = 0; x + width <= flowCols; x++) {
        const rect = { x, y, width, height };
        if (!placed.some((p) => rectsOverlap(rect, p, 1))) {
          spot = { x, y };
          break;
        }
      }
    }
    // A full plan is the only way to get here; stack below everything else.
    if (!spot) spot = { x: 0, y: Math.max(0, ...placed.map((p) => p.y + p.height + 1)) };
    placed.push({ ...t, ...spot, width, height, shape: normalizeTableShape(t.shape), autoPlaced: true });
  }

  const cols = Math.max(FLOOR_PLAN_MIN_COLS, ...placed.map((p) => p.x + p.width));
  const rows = Math.max(FLOOR_PLAN_MIN_ROWS, ...placed.map((p) => p.y + p.height));
  return { tables: placed, cols, rows };
}
