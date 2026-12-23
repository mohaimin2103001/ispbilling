import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { AppEnv, Deps } from "../context.js";
import { clientIp } from "./client-ip.js";

interface Bucket {
  count: number;
  resetAt: number;
}

/** Counters live with the app instance. One API process is expected; put a shared store here before scaling out. */
const stores = new WeakMap<Deps, Map<string, Bucket>>();
const MAX_KEYS = 50_000;

function store(deps: Deps) {
  let m = stores.get(deps);
  if (!m) stores.set(deps, (m = new Map()));
  return m;
}

/** Counts one hit. Returns seconds to wait when the limit is already used up, else 0. */
export function hit(deps: Deps, key: string, max: number, windowMs: number): number {
  const m = store(deps);
  const now = Date.now();
  if (m.size > MAX_KEYS) for (const [k, b] of m) if (b.resetAt <= now) m.delete(k);
  const b = m.get(key);
  if (!b || b.resetAt <= now) {
    m.set(key, { count: 1, resetAt: now + windowMs });
    return 0;
  }
  if (b.count >= max) return Math.max(1, Math.ceil((b.resetAt - now) / 1000));
  b.count++;
  return 0;
}

export const clearHits = (deps: Deps, key: string) => store(deps).delete(key);

/** Per-IP limit for endpoints that anyone on the internet can call. */
export const rateLimit = (name: string, max: number, windowMs: number) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const wait = hit(c.get("deps"), `${name}:${clientIp(c)}`, max, windowMs);
    if (wait) {
      c.header("Retry-After", String(wait));
      throw new HTTPException(429, { message: `Too many requests. Try again in ${wait} seconds` });
    }
    await next();
  });
