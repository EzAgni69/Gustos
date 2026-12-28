/**
 * Gusto POS Local Server — Auth Routes
 *
 * PIN-based authentication for local POS users.
 */

import { Router, type Request, type Response } from "express";
import { eq } from "drizzle-orm";
import * as schema from "@gusto/db-schema/local";
import { db } from "../db/index.js";
import { requireAuth } from "../middleware/auth.js";
import { issueSessionToken } from "../services/session.service.js";
import { checkPin } from "../services/pin.service.js";

const router = Router();

function clientKey(req: Request): string {
  return `ip:${req.ip ?? req.socket.remoteAddress ?? "unknown"}`;
}

/**
 * POST /api/auth/pin-login and POST /api/auth/login
 * Validate a PIN and return the user plus a session token.
 * Body: { pin, userId? }
 */
const handlePinLogin = (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { pin?: unknown; userId?: unknown };
  const userId = typeof body.userId === "string" && body.userId ? body.userId : undefined;

  const result = checkPin(clientKey(req), body.pin, { userId });
  if (!result.ok) {
    if (result.retryAfterSeconds) res.setHeader("Retry-After", String(result.retryAfterSeconds));
    res.status(result.status).json({
      success: false,
      message: result.message,
      ...(result.retryAfterSeconds ? { retryAfterSeconds: result.retryAfterSeconds } : {}),
    });
    return;
  }

  const { user } = result;
  const session = issueSessionToken(user.id);
  const userData = user;

  res.json({
    success: true,
    data: userData,
    user: userData,
    token: session.token,
    expiresAt: session.expiresAt,
    message: "Login successful",
  });
};

router.post("/pin-login", handlePinLogin);
router.post("/login", handlePinLogin);

/**
 * GET /api/auth/me
 * The user behind the current session token — lets a device confirm its
 * stored session is still valid (user not deactivated, token not expired).
 */
router.get("/me", requireAuth, (req, res) => {
  res.json({ success: true, data: req.currentUser });
});

/**
 * GET /api/auth/users
 * List active local users (login screen chips, waiter / approver pickers).
 * Never includes PINs.
 */
router.get("/users", (_req, res) => {
  const users = db
    .select({
      id: schema.localUsers.id,
      name: schema.localUsers.name,
      role: schema.localUsers.role,
    })
    .from(schema.localUsers)
    .where(eq(schema.localUsers.isActive, true))
    .all();

  // Two people can share a name: every account is listed, or one could not sign in
  res.json({ success: true, data: users });
});

export { router as authRoutes };
