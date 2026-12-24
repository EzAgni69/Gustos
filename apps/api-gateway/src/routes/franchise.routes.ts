/**
 * Gusto API Gateway — Franchise Routes
 *
 * GET    /api/v1/franchises     — List franchises (tenant-scoped)
 * POST   /api/v1/franchises     — Create franchise
 * GET    /api/v1/franchises/:id — Get franchise
 * PUT    /api/v1/franchises/:id — Update franchise
 * DELETE /api/v1/franchises/:id — Delete franchise (only when it has no branches)
 *
 * A branch user only sees the franchise their own branch belongs to.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { eq, and, sql, type SQL } from "drizzle-orm";
import {
  createFranchiseSchema,
  updateFranchiseSchema,
} from "@gusto/api-contracts";
import * as cloudSchema from "@gusto/db-schema/cloud";
import { db } from "../db/index.js";
import { requireMinRole, getOrganizationId } from "../middleware/auth.js";
import { success, error } from "../utils/response.js";
import { branchScope, inBranch } from "../utils/branch-scope.js";
import { OUTLET_COLUMNS } from "../utils/columns.js";
import { HttpError } from "../utils/http-error.js";

/** Limits a branch user to the franchise of their own branch. */
async function ownFranchise(request: FastifyRequest): Promise<SQL | undefined> {
  const scope = branchScope(request);
  if (!scope) return undefined;
  const branch = await db.query.outlets.findFirst({
    where: eq(cloudSchema.outlets.id, scope),
    columns: { franchiseId: true },
  });
  return branch ? eq(cloudSchema.franchises.id, branch.franchiseId) : sql`false`;
}

export async function franchiseRoutes(fastify: FastifyInstance) {
  fastify.addHook("preHandler", fastify.authenticate);

  // ─── List Franchises ───
  fastify.get("/api/v1/franchises", async (request, reply) => {
    const orgId = getOrganizationId(request);

    const franchises = await db.query.franchises.findMany({
      where: and(eq(cloudSchema.franchises.organizationId, orgId), await ownFranchise(request)),
      orderBy: (f, { asc }) => [asc(f.name)],
    });

    return reply.send(success(franchises));
  });

  // ─── Create Franchise ───
  fastify.post(
    "/api/v1/franchises",
    { preHandler: [requireMinRole("OWNER")] },
    async (request, reply) => {
      const orgId = getOrganizationId(request);
      const body = createFranchiseSchema.parse(request.body);

      const results = await db
        .insert(cloudSchema.franchises)
        .values({
          organizationId: orgId,
          name: body.name,
        })
        .returning();
      const franchise = results[0]!;

      return reply.status(201).send(success(franchise, "Franchise created"));
    }
  );

  // ─── Get Franchise ───
  fastify.get("/api/v1/franchises/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const orgId = getOrganizationId(request);

    const franchise = await db.query.franchises.findFirst({
      where: and(
        eq(cloudSchema.franchises.id, id),
        eq(cloudSchema.franchises.organizationId, orgId),
        await ownFranchise(request)
      ),
      with: {
        outlets: { columns: OUTLET_COLUMNS, where: inBranch(request, cloudSchema.outlets.id) },
      },
    });

    if (!franchise) {
      return reply.status(404).send(error("Franchise not found"));
    }

    return reply.send(success(franchise));
  });

  // ─── Update Franchise ───
  fastify.put(
    "/api/v1/franchises/:id",
    { preHandler: [requireMinRole("OWNER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);
      const body = updateFranchiseSchema.parse(request.body);

      const results = await db
        .update(cloudSchema.franchises)
        .set({ ...body, updatedAt: new Date() })
        .where(
          and(
            eq(cloudSchema.franchises.id, id),
            eq(cloudSchema.franchises.organizationId, orgId)
          )
        )
        .returning();

      const updated = results[0];
      if (!updated) {
        return reply.status(404).send(error("Franchise not found"));
      }

      return reply.send(success(updated, "Franchise updated"));
    }
  );

  // ─── Delete Franchise ───
  fastify.delete(
    "/api/v1/franchises/:id",
    { preHandler: [requireMinRole("OWNER")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const orgId = getOrganizationId(request);

      await db.transaction(async (tx) => {
        // Locked, so no branch can be opened in it while it is being deleted
        const [franchise] = await tx
          .select({ id: cloudSchema.franchises.id, name: cloudSchema.franchises.name })
          .from(cloudSchema.franchises)
          .where(and(eq(cloudSchema.franchises.id, id), eq(cloudSchema.franchises.organizationId, orgId)))
          .for("update");
        if (!franchise) throw new HttpError(404, "Franchise not found");

        // Deleting it would take every branch with it, including their bills
        const branches = await tx.$count(cloudSchema.outlets, eq(cloudSchema.outlets.franchiseId, id));
        if (branches > 0) {
          throw new HttpError(409, `${franchise.name} still has ${branches} ${branches === 1 ? "branch" : "branches"}. Only a franchise without branches can be deleted.`);
        }
        await tx.delete(cloudSchema.franchises).where(eq(cloudSchema.franchises.id, id));
      });

      return reply.send(success(null, "Franchise deleted"));
    }
  );
}
