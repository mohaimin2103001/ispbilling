import { newSessionToken } from "@isp/crypto";
import type { Tx } from "@isp/db";
import type { Context } from "hono";
import { setCookie } from "hono/cookie";
import type { AppEnv } from "../context.js";
import { SESSION_COOKIE } from "../middleware.js";
import { clientIp } from "./client-ip.js";

export function setSessionCookie(c: Context<AppEnv>, token: string, expires: Date) {
  const { secureCookies, cookieDomain } = c.get("deps");
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: secureCookies,
    sameSite: "Lax",
    path: "/",
    expires,
    ...(cookieDomain ? { domain: cookieDomain } : {}),
  });
}

/** Save a new signed-in session and hand back its secret (the database only keeps a hash). */
export async function insertSession(
  c: Context<AppEnv>,
  tx: Tx,
  s: { tenantId: string; userId: string; ttlMs: number; deviceKey?: string; supportAdminId?: string; readOnly?: boolean },
) {
  const { token, hash } = newSessionToken();
  const expires = new Date(Date.now() + s.ttlMs);
  const ip = clientIp(c);
  const ua = (c.req.header("user-agent") ?? "unknown").slice(0, 120);
  await tx`
    INSERT INTO sessions (tenant_id, user_id, token_hash, expires_at, ip_address, user_agent, device_key, support_admin_id, read_only)
    VALUES (${s.tenantId}, ${s.userId}, ${hash}, ${expires}, ${ip}, ${ua}, ${s.deviceKey ?? `${ip}|${ua}`}, ${s.supportAdminId ?? null}, ${s.readOnly ?? false})`;
  return { token, expires };
}
