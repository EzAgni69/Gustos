/**
 * Gusto API Gateway — Branch scoping for ERP users
 *
 * Who sees what:
 *   - OWNER / SUPER_ADMIN                → every branch of the organization
 *   - any other user with no branch set  → every branch (head-office staff)
 *   - any other user assigned a branch   → only that branch
 *
 * `enforceBranchScope` runs inside `fastify.authenticate`, so every protected
 * route gets it. For a branch user it pins `?outletId=` to their branch (a
 * list asked for "all" or for nothing becomes their branch) and refuses a
 * request whose query or body names another branch. Routes that load a
 * record by id check it with `canAccessOutlet` / `denyOtherBranch`.
 */

import type { FastifyReply, FastifyRequest } from "fastify";
import { eq, type AnyColumn, type SQL } from "drizzle-orm";

/** The branch this user is limited to, or null when they may see every branch. */
export function branchScope(request: FastifyRequest): string | null {
  const user = request.user;
  if (!user) return null;
  if (user.role === "OWNER" || user.role === "SUPER_ADMIN") return null;
  return user.outletId ?? null;
}

/** True when the user sees every branch (owner or head-office staff). */
export function seesAllBranches(request: FastifyRequest): boolean {
  return branchScope(request) === null;
}

export function canAccessOutlet(request: FastifyRequest, outletId: string | null | undefined): boolean {
  const scope = branchScope(request);
  if (!scope) return true;
  return !!outletId && outletId.toLowerCase() === scope.toLowerCase();
}

export const OTHER_BRANCH_MESSAGE = "You can only see and change your own branch";

/**
 * Answer 404 when the record belongs to another branch (so a branch user
 * cannot even learn that it exists). Returns true when the reply was sent.
 */
export function denyOtherBranch(request: FastifyRequest, reply: FastifyReply, outletId: string | null | undefined): boolean {
  if (canAccessOutlet(request, outletId)) return false;
  reply.status(404).send({ success: false, message: "Not found" });
  return true;
}

/** Reply 403 unless the user sees every branch. Returns true when the reply was sent. */
export function requireAllBranches(request: FastifyRequest, reply: FastifyReply): boolean {
  if (seesAllBranches(request)) return false;
  reply.status(403).send({ success: false, message: "Only the owner or head-office staff can do this" });
  return true;
}

const OUTLET_KEYS = ["outletId", "fromOutletId", "toOutletId"] as const;

/** See the file header. Returns true when the request was refused. */
export function enforceBranchScope(request: FastifyRequest, reply: FastifyReply): boolean {
  const scope = branchScope(request);
  if (!scope) return false;

  const query = request.query as Record<string, unknown> | undefined;
  if (query && typeof query === "object") {
    const asked = query.outletId;
    if (asked === undefined || asked === "" || asked === "all") {
      query.outletId = scope;
    } else if (typeof asked !== "string" || asked.toLowerCase() !== scope.toLowerCase()) {
      reply.status(403).send({ success: false, message: OTHER_BRANCH_MESSAGE });
      return true;
    }
  }

  const body = request.body as Record<string, unknown> | undefined;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    // A transfer may name the other branch as the destination, never as the source
    for (const key of OUTLET_KEYS) {
      const value = body[key];
      if (value === undefined || value === null) continue;
      if (key === "toOutletId") continue;
      if (typeof value !== "string" || value.toLowerCase() !== scope.toLowerCase()) {
        reply.status(403).send({ success: false, message: OTHER_BRANCH_MESSAGE });
        return true;
      }
    }
  }
  return false;
}

/**
 * Extra WHERE condition limiting a query to the user's branch (undefined —
 * i.e. no condition — for users who see every branch). Drizzle's `and()`
 * skips undefined, so it can be added to any condition list.
 */
export function inBranch(request: FastifyRequest, outletColumn: AnyColumn): SQL | undefined {
  const scope = branchScope(request);
  return scope ? eq(outletColumn, scope) : undefined;
}
