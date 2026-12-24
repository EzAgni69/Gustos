/**
 * Gusto API Gateway — Characters the database cannot store
 *
 * PostgreSQL refuses the NUL character in any text. It gets in by pasting from
 * broken files or by probing. In an address it is refused; in a form it is
 * dropped, so an order or a till's sale never gets stuck because of it.
 */

import type { FastifyInstance } from "fastify";
import fp from "fastify-plugin";

function withoutNul(value: unknown): unknown {
  if (typeof value === "string") return value.replaceAll("\u0000", "");
  if (Array.isArray(value)) return value.map(withoutNul);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [withoutNul(k), withoutNul(v)]));
  }
  return value;
}

export const cleanInputPlugin = fp(async function (fastify: FastifyInstance) {
  fastify.addHook("preValidation", async (request, reply) => {
    if (/%00/.test(request.url)) {
      return reply.status(400).send({ success: false, message: "Invalid identifier or value" });
    }
    if ((request as { rawBody?: string }).rawBody?.includes("\\u0000")) request.body = withoutNul(request.body);
  });
});
