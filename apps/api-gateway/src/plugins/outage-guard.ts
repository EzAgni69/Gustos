/**
 * Gusto API Gateway — When the database stops answering
 *
 * A database that is unreachable or frozen gives no error: queries simply
 * wait, and people watch a spinner until their browser gives up. When a request
 * has been waiting for a few seconds this checks the database on a separate
 * connection. If it does not answer twice in a row, everyone waiting is told
 * to try again, new requests are refused at once, and the check goes on every
 * second until the database is back. Nothing has to be restarted.
 */

import type { FastifyInstance, FastifyReply } from "fastify";
import fp from "fastify-plugin";
import { databaseAnswers, replacePool } from "../db/index.js";

const SLOW_MS = 4_000;
export const DATABASE_DOWN_MESSAGE = "The server cannot reach its database right now. Please try again in a minute.";

const refuse = (reply: FastifyReply) =>
  reply.header("Retry-After", "10").status(503).send({ success: false, message: DATABASE_DOWN_MESSAGE });

export const outageGuardPlugin = fp(async function (fastify: FastifyInstance) {
  const waiting = new Map<FastifyReply, number>();
  let down = false;
  let checking = false;

  fastify.addHook("onRequest", async (request, reply) => {
    if (request.url === "/health") return;
    if (down) return refuse(reply);
    waiting.set(reply, Date.now());
    reply.raw.once("close", () => waiting.delete(reply));
  });

  async function check() {
    if (down) {
      if (await databaseAnswers()) {
        down = false;
        fastify.log.warn("Database is back");
      }
      return;
    }
    const oldest = Math.min(...waiting.values());
    if (Date.now() - oldest < SLOW_MS) return;
    // Slow is fine as long as the database answers. Ask twice before giving up on it.
    if ((await databaseAnswers()) || (await databaseAnswers())) return;

    down = true;
    fastify.log.error({ waiting: waiting.size }, "Database does not answer; refusing requests until it is back");
    replacePool();
    // Let requests whose query just failed answer for themselves first
    await new Promise((resolve) => setImmediate(resolve));
    for (const reply of waiting.keys()) {
      if (reply.raw.headersSent) reply.raw.destroy(); // half a download: let the browser see that it failed
      else if (!reply.sent) refuse(reply);
    }
  }

  const timer = setInterval(() => {
    if (checking) return;
    checking = true;
    check()
      .catch((err) => fastify.log.error({ err }, "Database check failed"))
      .finally(() => { checking = false; });
  }, 1_000);
  timer.unref();
  fastify.addHook("onClose", async () => clearInterval(timer));
});
