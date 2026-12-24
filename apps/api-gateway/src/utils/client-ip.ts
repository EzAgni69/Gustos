/**
 * Gusto API Gateway — Which address a request comes from
 *
 * Anyone can send an X-Forwarded-For header, so its first entry proves nothing.
 * Railway's edge puts the real address in X-Real-IP and replaces whatever the
 * visitor sent. Elsewhere only the entries added by our own proxies count:
 * TRUST_PROXY says how many of those there are (default 1, "false" for none).
 */

import type { FastifyRequest } from "fastify";

const onRailway = Boolean(process.env.RAILWAY_ENVIRONMENT_ID || process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME);

export function trustedProxies(): number | false {
  const setting = process.env.TRUST_PROXY?.trim();
  if (setting === "false" || setting === "0") return false;
  const hops = Number(setting);
  return Number.isInteger(hops) && hops > 0 ? hops : 1;
}

export function clientIp(request: FastifyRequest): string {
  const real = onRailway ? request.headers["x-real-ip"] : undefined;
  return (typeof real === "string" && real.trim()) || request.ip;
}
