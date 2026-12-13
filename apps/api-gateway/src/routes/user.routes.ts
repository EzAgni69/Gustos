/**
 * Gusto API Gateway — User Routes
 *
 * GET    /api/v1/users     — List users (tenant-scoped, filters)
 * POST   /api/v1/users     — Create user/employee
 * GET    /api/v1/users/:id — Get user
 * PUT    /api/v1/users/:id — Update user
 * DELETE /api/v1/users/:id — Deactivate user (soft delete)
 */

import type { FastifyInstance } from "fastify";
import { eq, and, count, sql } from "drizzle-orm";
import {
  createUserSchema,
  updateUserSchema,
  listUsersQuerySchema,
  type UserRole,
} from "@gusto/api-contracts";
import * as cloudSchema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import { requireMinRole, getOrganizationId } from "../middleware/auth.js";
import { hashPassword } from "../utils/password.js";
import { invalidateUserCache } from "../plugins/auth.js";
import { success, paginated, error } from "../utils/response.js";
import { publishSyncUpdate } from "../utils/sync-publisher.js";
import { branchScope, inBranch, OTHER_BRANCH_MESSAGE } from "../utils/branch-scope.js";
import { lacksRequiredBranch, BRANCH_REQUIRED_MESSAGE } from "../utils/branch-staff.js";

/** Strip sensitive fields from user objects before sending to client */
function sanitizeUser(user: typeof cloudSchema.users.$inferSelect) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { passwordHash, pin, ...safe } = user;
  return safe;
}

// Role hierarchy for permission checks
const ROLE_HIERARCHY: UserRole[] = [
  "CHEF",
  "WAITER",
  "CASHIER",
  "MANAGER",
  "OWNER",
  "SUPER_ADMIN",
];

/** Notify outlet(s) about user sync updates */
async function notifyUserSync(orgId: string, outletId?: string | null) {
  if (outletId) {
    await publishSyncUpdate(orgId, outletId, "USER_UPDATED");
  } else {
    const orgOutlets = await db.query.outlets.findMany({
      where: eq(cloudSchema.outlets.organizationId, orgId),
    });
    for (const o of orgOutlets) {
      await publishSyncUpdate(orgId, o.id, "USER_UPDATED");
    }
  }
}

export async function userRoutes(fastify: FastifyInstance) {
  fastify.addHook("preHandler", fastify.authenticate);

  // ─── List Users ───
  fastify.get(
    "/api/v1/users",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const query = listUsersQuerySchema.parse(request.query);

      const conditions = [eq(cloudSchema.users.organizationId, orgId), inBranch(request, cloudSchema.users.outletId)];

      if (query.outletId) {
        conditions.push(eq(cloudSchema.users.outletId, query.outletId));
      }
      if (query.role) {
        conditions.push(eq(cloudSchema.users.role, query.role));
      }
      if (query.isActive !== undefined) {
        conditions.push(eq(cloudSchema.users.isActive, query.isActive));
      }

      const where = and(...conditions);

      const [users, totalResult] = await Promise.all([
        db.query.users.findMany({
          where,
          limit: query.limit,
          offset: (query.page - 1) * query.limit,
          orderBy: (u, { asc }) => [asc(u.name)],
        }),
        db.select({ count: count() }).from(cloudSchema.users).where(where),
      ]);

      const total = totalResult[0]?.count ?? 0;
      return reply.send(
        paginated(users.map(sanitizeUser), total, query.page, query.limit)
      );
    }
  );

  // ─── Create User ───
  fastify.post(
    "/api/v1/users",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const parsedBody = createUserSchema.parse(request.body);
      // A branch manager's new staff always belong to that branch
      const scope = branchScope(request);
      const body = {
        ...parsedBody,
        outletId: scope ?? parsedBody.outletId,
        email: parsedBody.email?.trim().toLowerCase() || undefined,
      };

      // If email provided, check uniqueness
      if (body.email) {
        const existing = await db.query.users.findFirst({
          where: sql`lower(${cloudSchema.users.email}) = ${body.email}`,
        });
        if (existing) {
          return reply.status(409).send(error("Email already registered"));
        }
      }

      // If outlet specified, verify it belongs to this org
      if (body.outletId) {
        const outlet = await db.query.outlets.findFirst({
          where: and(
            eq(cloudSchema.outlets.id, body.outletId),
            eq(cloudSchema.outlets.organizationId, orgId)
          ),
        });
        if (!outlet) {
          return reply.status(400).send(error("Outlet not found in your organization"));
        }
      }

      if (await lacksRequiredBranch(orgId, body.role, body.outletId)) {
        return reply.status(400).send(error(BRANCH_REQUIRED_MESSAGE));
      }

      // Prevent managers from creating users with higher roles
      const creatorLevel = ROLE_HIERARCHY.indexOf(request.user.role);
      const newUserLevel = ROLE_HIERARCHY.indexOf(body.role);
      if (newUserLevel > creatorLevel) {
        return reply.status(403).send(error("Cannot create user with a higher role than your own"));
      }

      let passwordHash: string | undefined;
      if (body.password) {
        passwordHash = await hashPassword(body.password);
      }

      const results = await db
        .insert(cloudSchema.users)
        .values({
          organizationId: orgId,
          outletId: body.outletId,
          name: body.name,
          email: body.email,
          phone: body.phone,
          passwordHash,
          pin: body.pin,
          role: body.role,
        })
        .returning();
      const user = results[0]!;

      await notifyUserSync(orgId, user.outletId);

      return reply.status(201).send(success(sanitizeUser(user), "User created"));
    }
  );

  // ─── Get User ───
  fastify.get("/api/v1/users/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const orgId = getOrganizationId(request);

    const user = await db.query.users.findFirst({
      where: and(
        eq(cloudSchema.users.id, id),
        eq(cloudSchema.users.organizationId, orgId),
        inBranch(request, cloudSchema.users.outletId)
      ),
    });

    if (!user) {
      return reply.status(404).send(error("User not found"));
    }

    return reply.send(success(sanitizeUser(user)));
  });

  // ─── Update User ───
  fastify.put(
    "/api/v1/users/:id",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);
      const body = updateUserSchema.parse(request.body);

      const target = await db.query.users.findFirst({
        where: and(eq(cloudSchema.users.id, id), eq(cloudSchema.users.organizationId, orgId), inBranch(request, cloudSchema.users.outletId)),
      });
      if (!target) {
        return reply.status(404).send(error("User not found"));
      }

      // A branch manager cannot move staff out of their branch
      const scope = branchScope(request);
      if (scope && body.outletId !== undefined && body.outletId !== scope) {
        return reply.status(403).send(error(OTHER_BRANCH_MESSAGE));
      }

      // ── Who may change whom ──
      // Owners manage everyone. Anyone else may only manage people below their
      // own level, may never hand out a role above their own, and may not
      // change their own role or active flag.
      const isSelf = id === request.user.id;
      const isOwnerLevel = request.user.role === "OWNER" || request.user.role === "SUPER_ADMIN";
      const requesterLevel = ROLE_HIERARCHY.indexOf(request.user.role);
      const targetLevel = ROLE_HIERARCHY.indexOf(target.role);

      if (!isOwnerLevel && !isSelf && targetLevel >= requesterLevel) {
        return reply.status(403).send(error("Cannot modify a user with an equal or higher role than your own"));
      }
      if (body.role !== undefined && body.role !== target.role) {
        if (isSelf) {
          return reply.status(403).send(error("You cannot change your own role"));
        }
        if (ROLE_HIERARCHY.indexOf(body.role) > requesterLevel) {
          return reply.status(403).send(error("Cannot assign a role higher than your own"));
        }
      }
      if (isSelf && body.isActive === false) {
        return reply.status(400).send(error("Cannot deactivate your own account"));
      }

      // The organization must always keep at least one active owner
      const losesOwner =
        target.role === "OWNER" &&
        target.isActive &&
        ((body.role !== undefined && body.role !== "OWNER") || body.isActive === false);
      if (losesOwner) {
        const owners = await db.query.users.findMany({
          where: and(
            eq(cloudSchema.users.organizationId, orgId),
            eq(cloudSchema.users.role, "OWNER"),
            eq(cloudSchema.users.isActive, true)
          ),
          columns: { id: true },
        });
        if (owners.length <= 1) {
          return reply.status(400).send(error("An organization needs at least one active owner"));
        }
      }

      const nextEmail = body.email === undefined ? undefined : body.email?.trim().toLowerCase() || null;
      if (nextEmail && nextEmail !== target.email?.toLowerCase()) {
        const clash = await db.query.users.findFirst({
          where: sql`lower(${cloudSchema.users.email}) = ${nextEmail}`,
          columns: { id: true },
        });
        if (clash && clash.id !== id) {
          return reply.status(409).send(error("Email already registered"));
        }
      }

      // Only checked when the branch or role changes, so staff created before
      // the second branch existed can still be edited (e.g. deactivated)
      if (body.outletId !== undefined || (body.role !== undefined && body.role !== target.role)) {
        const nextRole = body.role ?? target.role;
        const nextOutletId = body.outletId !== undefined ? body.outletId : target.outletId;
        if (await lacksRequiredBranch(orgId, nextRole, nextOutletId)) {
          return reply.status(400).send(error(BRANCH_REQUIRED_MESSAGE));
        }
      }

      // Build update payload
      const updateData: Record<string, unknown> = { updatedAt: new Date() };

      // Copy allowed fields
      if (body.outletId !== undefined) updateData.outletId = body.outletId;
      if (body.name !== undefined) updateData.name = body.name;
      if (nextEmail !== undefined) updateData.email = nextEmail;
      if (body.phone !== undefined) updateData.phone = body.phone;
      if (body.pin !== undefined) updateData.pin = body.pin;
      if (body.role !== undefined) updateData.role = body.role;
      if (body.isActive !== undefined) updateData.isActive = body.isActive;

      // Hash password if being updated
      if (body.password) {
        updateData.passwordHash = await hashPassword(body.password);
      }

      // If outlet specified, verify it belongs to this org
      if (body.outletId) {
        const outlet = await db.query.outlets.findFirst({
          where: and(
            eq(cloudSchema.outlets.id, body.outletId),
            eq(cloudSchema.outlets.organizationId, orgId)
          ),
        });
        if (!outlet) {
          return reply.status(400).send(error("Outlet not found in your organization"));
        }
      }

      const results = await db
        .update(cloudSchema.users)
        .set(updateData)
        .where(
          and(
            eq(cloudSchema.users.id, id),
            eq(cloudSchema.users.organizationId, orgId)
          )
        )
        .returning();

      const updated = results[0];
      if (!updated) {
        return reply.status(404).send(error("User not found"));
      }

      // Role / active changes must apply to their next request, not in 15 seconds
      invalidateUserCache(id);
      await notifyUserSync(orgId, updated.outletId);
      if (target.outletId !== updated.outletId) await notifyUserSync(orgId, target.outletId);

      return reply.send(success(sanitizeUser(updated), "User updated"));
    }
  );

  // ─── Delete (Deactivate) User ───
  fastify.delete(
    "/api/v1/users/:id",
    { preHandler: [requireMinRole("MANAGER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);

      // Prevent self-deactivation
      if (id === request.user.id) {
        return reply.status(400).send(error("Cannot deactivate your own account"));
      }

      const targetUser = await db.query.users.findFirst({
        where: and(
          eq(cloudSchema.users.id, id),
          eq(cloudSchema.users.organizationId, orgId),
          inBranch(request, cloudSchema.users.outletId)
        ),
      });
      if (!targetUser) {
        return reply.status(404).send(error("User not found"));
      }

      // The organization must always keep at least one active owner
      if (targetUser.role === "OWNER" && targetUser.isActive) {
        const owners = await db.query.users.findMany({
          where: and(
            eq(cloudSchema.users.organizationId, orgId),
            eq(cloudSchema.users.role, "OWNER"),
            eq(cloudSchema.users.isActive, true)
          ),
          columns: { id: true },
        });
        if (owners.length <= 1) {
          return reply.status(400).send(error("An organization needs at least one active owner"));
        }
      }

      // Check role hierarchy: cannot deactivate users with equal or higher role unless OWNER/SUPER_ADMIN
      if (request.user.role !== "OWNER" && request.user.role !== "SUPER_ADMIN") {
        const requesterLevel = ROLE_HIERARCHY.indexOf(request.user.role);
        const targetLevel = ROLE_HIERARCHY.indexOf(targetUser.role);
        if (targetLevel >= requesterLevel) {
          return reply.status(403).send(error("Cannot deactivate user with equal or higher role than your own"));
        }
      }

      const results = await db
        .update(cloudSchema.users)
        .set({ isActive: false, updatedAt: new Date() })
        .where(
          and(
            eq(cloudSchema.users.id, id),
            eq(cloudSchema.users.organizationId, orgId)
          )
        )
        .returning();

      const deactivated = results[0];
      if (!deactivated) {
        return reply.status(404).send(error("User not found"));
      }

      invalidateUserCache(id);
      await notifyUserSync(orgId, deactivated.outletId);

      return reply.send(success(null, "User deactivated"));
    }
  );
}
