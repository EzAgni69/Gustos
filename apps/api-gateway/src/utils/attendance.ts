/**
 * Gusto API Gateway — Working hours of one attendance record
 */
import { HttpError } from "./http-error.js";

const HOUR = 3_600_000;
const STANDARD_DAY_HOURS = 8;
/** Longer than this is a forgotten clock-out, not a shift */
const LONGEST_SHIFT_HOURS = 24;

/** Hours between clock-in and clock-out; anything beyond 8 is overtime. Null until both are known. */
export function workedHours(clockIn: Date | null | undefined, clockOut: Date | null | undefined): { hoursWorked: string | null; overtimeHours: string } {
  if (!clockIn || !clockOut) return { hoursWorked: null, overtimeHours: "0" };
  const hours = (clockOut.getTime() - clockIn.getTime()) / HOUR;
  if (hours < 0) throw new HttpError(400, "Clock-out must be after clock-in");
  if (hours > LONGEST_SHIFT_HOURS) {
    throw new HttpError(400, "More than 24 hours between clock-in and clock-out. A manager has to correct the times.");
  }
  return { hoursWorked: hours.toFixed(2), overtimeHours: Math.max(0, hours - STANDARD_DAY_HOURS).toFixed(2) };
}
