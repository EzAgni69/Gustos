/**
 * Gusto API Gateway — A few big reports at a time
 *
 * A report over a year of sales keeps several database connections busy. When
 * many run at once, tills could not upload and screens would not open. So only
 * a few run together and the others wait their turn; everything else always
 * finds free connections.
 */

import type { FastifyReply, FastifyRequest } from "fastify";
import { HttpError } from "./http-error.js";

const AT_ONCE = Math.max(1, Math.floor((Math.trunc(Number(process.env.DB_POOL_MAX)) || 10) / 5));
const MAX_WAIT_MS = 25_000;
/** A download over a bad connection must not keep the others waiting for good. */
const MAX_HOLD_MS = 30_000;

let running = 0;
const queue: (() => void)[] = [];

function next(): void {
  while (running < AT_ONCE && queue.length > 0) {
    running++;
    queue.shift()!();
  }
}

/** preHandler for routes that read a whole period of sales. */
export async function heavyReport(_request: FastifyRequest, reply: FastifyReply): Promise<void> {
  // Authentication or the role check has already refused it
  if (reply.sent) return;
  await new Promise<void>((resolve, reject) => {
    const leave = (then: () => void) => {
      clearTimeout(timer);
      reply.raw.off("close", gone);
      then();
    };
    const start = () => leave(resolve);
    const giveUp = (err: Error) => {
      queue.splice(queue.indexOf(start), 1);
      leave(() => reject(err));
    };
    const gone = () => giveUp(new HttpError(499, "The request was cancelled"));
    const timer = setTimeout(() => giveUp(new HttpError(503, "Many reports are being prepared right now. Please try again in a minute.")), MAX_WAIT_MS);
    reply.raw.once("close", gone);
    queue.push(start);
    next();
  });

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(hold);
    running--;
    next();
  };
  const hold = setTimeout(release, MAX_HOLD_MS);
  hold.unref();
  if (reply.raw.destroyed) release();
  else reply.raw.once("close", release);
}
