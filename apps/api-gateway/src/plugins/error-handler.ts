/**
 * Gusto API Gateway — Global Error Handler Plugin
 *
 * Catches Zod validation errors, database errors, and generic errors,
 * returning standardized JSON error responses.
 */

import type { FastifyInstance, FastifyError } from "fastify";
import { ZodError } from "zod";
import fp from "fastify-plugin";
import { isDatabaseDown, pgCode } from "../utils/pg-errors.js";
import { DATABASE_DOWN_MESSAGE } from "./outage-guard.js";

/** SQLSTATE → what to tell the user, when it means the same everywhere */
const DATABASE_ANSWERS: Record<string, [status: number, message: string]> = {
  "23505": [409, "A record with this value already exists"],
  "23502": [400, "A required value is missing"],
  "23514": [400, "One of the values is not allowed"],
  "22P02": [400, "Invalid identifier or value"],
  "22001": [400, "One of the texts is too long"],
  "22003": [400, "One of the numbers is too large"],
  "22007": [400, "One of the dates is not valid"],
  "22008": [400, "One of the dates is not valid"],
  "22021": [400, "The text contains characters that cannot be saved"],
  "22P05": [400, "The text contains characters that cannot be saved"],
  // Two people changed the same records at the same moment; nothing was saved
  "40001": [503, "Someone else was changing the same records. Please try again."],
  "40P01": [503, "Someone else was changing the same records. Please try again."],
  "55P03": [503, "Someone else was changing the same records. Please try again."],
  "57014": [503, "This took too long. Try again, or choose a shorter period."],
};

/** "categoryIds.0" → "Category ids 0" */
function fieldLabel(path: string): string {
  const words = path.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[._]/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export const errorHandlerPlugin = fp(async function (fastify: FastifyInstance) {
  fastify.setErrorHandler((error: FastifyError | Error, request, reply) => {
    // Already answered on this request's behalf (see outage-guard)
    if (reply.sent) return;
    const answer = (status: number, message: string) => reply.status(status).send({ success: false, message });

    // Zod validation errors → 400
    if (error instanceof ZodError) {
      const fieldErrors = error.errors.map((e) => ({
        field: e.path.join("."),
        message: e.message,
      }));
      const first = fieldErrors[0];

      return reply.status(400).send({
        success: false,
        // Forms show only the message, so it says what to correct
        message: !first ? "Validation failed" : first.field ? `${fieldLabel(first.field)}: ${first.message}` : first.message,
        errors: fieldErrors,
      });
    }

    // Fastify validation errors (schema validation) → 400
    if ("validation" in error && error.validation) {
      return reply.status(400).send({
        success: false,
        message: "Validation failed",
        errors: error.validation,
      });
    }

    if (isDatabaseDown(error)) {
      request.log.error(error, "Database unavailable");
      return reply.header("Retry-After", "10").status(503).send({ success: false, message: DATABASE_DOWN_MESSAGE });
    }

    const code = pgCode(error);

    // Foreign key violation
    if (code === "23503") {
      if (request.method === "DELETE") {
        return answer(409, "This record can't be deleted because it is used by existing orders or other records. Deactivate it instead.");
      }
      return answer(400, "Referenced record does not exist");
    }

    // The database is out of memory, disk or connections (SQLSTATE class 53)
    if (code?.startsWith("53")) {
      request.log.error(error, "Database is out of resources");
      return answer(503, "The server is overloaded right now. Please try again in a minute.");
    }

    const known = code ? DATABASE_ANSWERS[code] : undefined;
    if (known) {
      if (known[0] >= 500) request.log.error(error, "Database gave up on a query");
      return answer(...known);
    }

    // Drizzle, when an update was sent without a single field to change
    if (error.message === "No values to set") return answer(400, "Nothing to change");

    if (error instanceof RangeError && /call stack/i.test(error.message)) return answer(400, "The data is nested too deeply");

    // Known HTTP errors (HttpError, Fastify's own)
    if ("statusCode" in error && typeof error.statusCode === "number") {
      return answer(error.statusCode, error.message);
    }

    // Unknown errors → 500
    request.log.error(error, "Unhandled error");
    return answer(500, "Internal server error");
  });

  // Handle 404 not found routes
  fastify.setNotFoundHandler((_request, reply) => {
    reply.status(404).send({
      success: false,
      message: "Route not found",
    });
  });
});
