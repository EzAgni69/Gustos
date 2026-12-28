/**
 * Gusto POS Local Server — PIN checking
 *
 * One place that turns a PIN into a staff member and slows down guessing:
 * used by the login screen and by the kitchen screens' manager approval.
 */

import { and, eq } from "drizzle-orm";
import * as schema from "@gusto/db-schema/local";
import { db } from "../db/index.js";
import { MANAGER_ROLES } from "../middleware/auth.js";
import { clearAttempts, getLockoutSeconds, recordFailedAttempt } from "./session.service.js";

/** Lower number = less privilege. Unknown roles rank lowest. */
const ROLE_RANK: Record<string, number> = {
  KITCHEN: 1,
  WAITER: 2,
  CAPTAIN: 2,
  CASHIER: 3,
  MANAGER: 4,
  POS_ADMIN: 5,
  ADMIN: 5,
  OWNER: 6,
  SUPER_ADMIN: 7,
};

export type PinResult =
  | { ok: true; user: { id: string; name: string; role: string } }
  | { ok: false; status: 400 | 401 | 403 | 429; message: string; retryAfterSeconds?: number };

/**
 * @param client who is trying (failures are counted per client and per user)
 * @param managersOnly a correct PIN of someone else is refused, and counted as
 *   a failure: otherwise a cook's own PIN would reset the guess counter
 */
export function checkPin(
  client: string,
  rawPin: unknown,
  { userId, managersOnly = false }: { userId?: string; managersOnly?: boolean } = {}
): PinResult {
  const pin = typeof rawPin === "string" ? rawPin.trim() : typeof rawPin === "number" ? String(rawPin) : "";
  if (!pin) return { ok: false, status: 400, message: "PIN is required" };

  const userKey = userId ? `user:${userId}` : null;
  const wait = Math.max(getLockoutSeconds(client), userKey ? getLockoutSeconds(userKey) : 0);
  if (wait > 0) {
    return {
      ok: false,
      status: 429,
      message: `Too many incorrect PIN attempts. Try again in ${wait} second(s).`,
      retryAfterSeconds: wait,
    };
  }

  const fail = (status: 401 | 403, message: string): PinResult => {
    recordFailedAttempt(client);
    if (userKey) recordFailedAttempt(userKey);
    return { ok: false, status, message };
  };

  const matches = db
    .select()
    .from(schema.localUsers)
    .where(
      userId
        ? and(eq(schema.localUsers.id, userId), eq(schema.localUsers.pin, pin), eq(schema.localUsers.isActive, true))
        : and(eq(schema.localUsers.pin, pin), eq(schema.localUsers.isActive, true))
    )
    .all();
  if (matches.length === 0) return fail(401, "Invalid PIN");

  // PIN-only check with a PIN shared by several staff: never guess upwards.
  // Take the least-privileged match so a shared PIN cannot escalate.
  let user = matches[0]!;
  if (matches.length > 1) {
    user = [...matches].sort((a, b) => (ROLE_RANK[a.role] ?? 0) - (ROLE_RANK[b.role] ?? 0))[0]!;
    console.warn(
      `[Auth] PIN is shared by ${matches.length} active users (${matches.map((u) => u.name).join(", ")}). ` +
        `Taken as ${user.name} (${user.role}). Assign unique PINs in the ERP.`
    );
  }
  if (managersOnly && !(MANAGER_ROLES as readonly string[]).includes(user.role)) {
    return fail(403, "This needs a manager's PIN");
  }

  clearAttempts(client);
  if (userKey) clearAttempts(userKey);
  return { ok: true, user: { id: user.id, name: user.name, role: user.role } };
}
