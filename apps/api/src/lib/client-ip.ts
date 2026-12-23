import { isIP } from "node:net";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import type { AppEnv } from "../context.js";

const valid = (ip: string | undefined | null) => (ip && isIP(ip.trim()) ? ip.trim() : null);

/**
 * Caller's IP for rate limits and login history. Forwarding headers can be faked by anyone who reaches
 * the API directly, so they only count when the deployment says which proxy is in front.
 */
export function clientIp(c: Context<AppEnv>): string {
  const trust = c.get("deps").trustProxy;
  if (trust === "cloudflare") {
    const ip = valid(c.req.header("cf-connecting-ip"));
    if (ip) return ip;
  }
  if (trust === "proxy") {
    const ip = valid(c.req.header("x-forwarded-for")?.split(",").pop());
    if (ip) return ip;
  }
  try {
    const addr = getConnInfo(c).remote.address?.replace(/^::ffff:/, "");
    return valid(addr) ?? "127.0.0.1";
  } catch {
    return "127.0.0.1"; // in-process requests (tests) have no socket
  }
}
