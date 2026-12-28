/** Gusto POS Local Server — turns the branch's logo (PNG) into dots a thermal printer can print. */
import fs from "node:fs";
import path from "node:path";
import { PNG } from "pngjs";
import type { PrinterBitmap } from "@gusto/printer";

/** About 5 cm on paper: the full width of a 58 mm roll, two thirds of an 80 mm one. */
const WIDTH = 384;
const MAX_HEIGHT = 400;
/** Darker than this prints black. High enough for the red of the logo and its thin strokes. */
const INK = 185;

/** The logo that comes with the POS. */
export const DEFAULT_LOGO = path.resolve(process.cwd(), "assets/logo.png");

const cache = new Map<string, { changed: number; bitmap: PrinterBitmap | null }>();

/** Null when there is no usable picture: a bill must print with or without its logo. */
export function loadLogo(file: string): PrinterBitmap | null {
  try {
    const changed = fs.statSync(file).mtimeMs;
    const known = cache.get(file);
    if (known?.changed === changed) return known.bitmap;
    let bitmap: PrinterBitmap | null = null;
    try {
      bitmap = toBitmap(PNG.sync.read(fs.readFileSync(file)));
    } finally {
      cache.set(file, { changed, bitmap });
    }
    return bitmap;
  } catch (err) {
    console.warn(`[Printer] The logo ${file} cannot be printed:`, err instanceof Error ? err.message : err);
    return null;
  }
}

export function toBitmap(png: { width: number; height: number; data: Uint8Array }): PrinterBitmap | null {
  // Brightness on white paper: transparent parts stay white
  const light = new Float32Array(png.width * png.height);
  let left = png.width, right = -1, top = png.height, bottom = -1;
  for (let i = 0; i < light.length; i++) {
    const [r, g, b, a] = png.data.subarray(i * 4, i * 4 + 4) as unknown as [number, number, number, number];
    light[i] = 255 - ((255 - (0.299 * r + 0.587 * g + 0.114 * b)) * a) / 255;
    if (light[i]! < INK) {
      const x = i % png.width, y = Math.floor(i / png.width);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  if (right < 0) return null; // nothing would show

  // Without the empty border, scaled to fit
  const w = right - left + 1, h = bottom - top + 1;
  const scale = Math.min(WIDTH / w, MAX_HEIGHT / h);
  const width = Math.max(1, Math.round(w * scale)), height = Math.max(1, Math.round(h * scale));
  const bytesPerRow = Math.ceil(width / 8);
  const data = new Uint8Array(bytesPerRow * height);
  for (let y = 0; y < height; y++) {
    const y0 = top + Math.floor(y / scale), y1 = Math.min(bottom + 1, Math.max(y0 + 1, top + Math.floor((y + 1) / scale)));
    for (let x = 0; x < width; x++) {
      const x0 = left + Math.floor(x / scale), x1 = Math.min(right + 1, Math.max(x0 + 1, left + Math.floor((x + 1) / scale)));
      let sum = 0, count = 0;
      for (let sy = y0; sy < y1; sy++) for (let sx = x0; sx < x1; sx++) { sum += light[sy * png.width + sx]!; count++; }
      if (count > 0 && sum / count < INK) data[y * bytesPerRow + (x >> 3)]! |= 0x80 >> (x & 7);
    }
  }
  return { bytesPerRow, height, data };
}
