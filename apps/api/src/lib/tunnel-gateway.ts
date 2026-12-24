import type { Sql } from "@isp/db";
import { tenantTx } from "@isp/db";
import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { forwardTunnelRequest, hasTunnelAgent } from "./tunnel-broker.js";

/**
 * Office side of the Remote Router tunnel.
 *
 * Router admin pages use absolute paths ("/login.htm", "/cgi-bin/luci") and run their own scripts, so
 * they need a whole origin to themselves: a path prefix breaks them, and sharing the billing API's
 * origin would let a router's scripts act with the staff member's billing login. Every session
 * therefore gets its own hostname, e.g. http://s0f3a….localhost:8788.
 */
const DEFAULT_PUBLIC_URL = `http://{session}.localhost:${process.env.TUNNEL_PORT ?? 8788}`;
const TOKEN_COOKIE = "__rt";
/** Never sent to the customer's phone: our own token and the billing panel login. */
const PRIVATE_COOKIES = new Set([TOKEN_COOKIE, "sid"]);
const MAX_BODY_BYTES = 8 * 1024 * 1024;

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade",
]);
const DROP_REQUEST = new Set([
  ...HOP_BY_HOP, "host", "content-length", "cookie", "origin", "referer", "accept-encoding", "forwarded", "via",
]);

export const sessionLabel = (sessionId: string) => `s${sessionId.replace(/-/g, "")}`;

/** The link staff open. The token moves into an HttpOnly cookie on the first request. */
export function tunnelOpenUrl(sessionId: string, sessionToken: string, publicUrl = process.env.TUNNEL_PUBLIC_URL ?? DEFAULT_PUBLIC_URL): string {
  return `${publicUrl.replace("{session}", sessionLabel(sessionId)).replace(/\/$/, "")}/__open?t=${encodeURIComponent(sessionToken)}`;
}

const page = (title: string, body: string, refresh = false) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">${refresh ? '<meta http-equiv="refresh" content="3">' : ""}<title>${title}</title>
<style>body{font:16px/1.6 system-ui,sans-serif;background:#f6f6f6;color:#0a0a0a;display:grid;place-items:center;min-height:100vh;margin:0}
main{background:#fff;border:1px solid #dedede;border-radius:20px;padding:28px 32px;max-width:460px;margin:16px}h1{font-size:20px;margin:0 0 8px}p{margin:0;color:#555}</style>
</head><body><main><h1>${title}</h1><p>${body}</p></main></body></html>`;

interface TunnelRow {
  session_id: string;
  tenant_id: string;
  status: string;
  gateway_ip: string | null;
  expires_at: string;
}

export function createTunnelGateway(deps: { sql: Sql }) {
  const app = new Hono();

  const find = async (token: string | undefined): Promise<TunnelRow | null> => {
    if (!token) return null;
    const [row] = await deps.sql<TunnelRow[]>`
      SELECT session_id, tenant_id, status, gateway_ip, expires_at FROM public_tunnel_by_session_token(${token})`;
    return row ?? null;
  };
  const isLive = (s: TunnelRow) =>
    new Date(s.expires_at).getTime() > Date.now() && (s.status === "allowed" || s.status === "active");
  const notLive = (c: Context, s: TunnelRow) => {
    if (s.status === "pending" && new Date(s.expires_at).getTime() > Date.now()) {
      return c.html(page("Waiting for the customer", "They have not answered in their app yet. This page opens by itself when they allow it.", true), 503);
    }
    if (s.status === "denied") return c.html(page("The customer did not allow it", "Nothing was opened. Call them before you send a new request."), 410);
    return c.html(page("Session ended", "This remote router session has ended or expired. Request a new one from the client profile."), 410);
  };

  app.get("/__open", async (c) => {
    const token = c.req.query("t") ?? "";
    const s = await find(token);
    if (!s) return c.html(page("Session not found", "Open the router again from the client profile."), 404);
    if (!isLive(s)) return notLive(c, s);
    setCookie(c, TOKEN_COOKIE, token, {
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      secure: new URL(process.env.TUNNEL_PUBLIC_URL ?? DEFAULT_PUBLIC_URL.replace("{session}", "x")).protocol === "https:",
      expires: new Date(s.expires_at),
    });
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    return c.redirect("/", 302);
  });

  app.all("*", async (c) => {
    const s = await find(getCookie(c, TOKEN_COOKIE));
    if (!s) return c.html(page("Session not found", "Open the router again from the client profile."), 404);
    if (!isLive(s)) return notLive(c, s);
    if (!hasTunnelAgent(s.session_id)) {
      return c.html(page("Connecting to the customer's phone", "The customer has allowed this session. This page opens by itself when their app connects.", true), 503);
    }

    // Another website must not be able to change router settings through a staff member's open session.
    const url = new URL(c.req.url);
    const host = c.req.header("host") ?? url.host;
    const origin = c.req.header("origin");
    if (origin && origin !== "null" && hostOf(origin) !== host) return c.text("Cross-site request blocked", 403);

    const gateway = s.gateway_ip ?? "192.168.0.1";
    const headers: Record<string, string> = {};
    c.req.raw.headers.forEach((v, k) => {
      const lk = k.toLowerCase();
      if (!DROP_REQUEST.has(lk) && !lk.startsWith("sec-") && !lk.startsWith("x-forwarded") && !lk.startsWith("cf-")) headers[lk] = v;
    });
    const cookie = (c.req.header("cookie") ?? "")
      .split(";")
      .map((p) => p.trim())
      .filter((p) => p && !PRIVATE_COOKIES.has(p.split("=")[0]!))
      .join("; ");
    if (cookie) headers["cookie"] = cookie;
    // Many routers refuse requests whose Host/Referer/Origin is not their own address.
    headers["host"] = gateway;
    const ref = c.req.header("referer");
    if (ref) headers["referer"] = `http://${gateway}${pathOf(ref)}`;
    if (origin) headers["origin"] = `http://${gateway}`;

    let bodyBase64: string | null = null;
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      if (Number(c.req.header("content-length") ?? 0) > MAX_BODY_BYTES) return c.text("Upload is too large for a remote session", 413);
      const buf = Buffer.from(await c.req.raw.arrayBuffer());
      if (buf.length > MAX_BODY_BYTES) return c.text("Upload is too large for a remote session", 413);
      if (buf.length > 0) bodyBase64 = buf.toString("base64");
    }

    let reply;
    try {
      reply = await forwardTunnelRequest(s.session_id, { method: c.req.method, path: `${url.pathname}${url.search}`, headers, bodyBase64 }, 25_000);
    } catch (ex) {
      return c.html(page("The router did not answer", ex instanceof Error ? ex.message : "Tunnel failed"), 502);
    }

    const out = new Headers();
    const own = new RegExp(`https?://${gateway.replace(/\./g, "\\.")}(:\\d+)?(?=[/"'?#]|$)`, "gi");
    for (const [k, v] of Object.entries(reply.headers)) {
      const lk = k.toLowerCase();
      if (HOP_BY_HOP.has(lk) || lk === "content-length" || lk === "strict-transport-security") continue;
      if (lk === "set-cookie") {
        // The phone joins repeated Set-Cookie headers with a newline.
        for (const line of v.split("\n")) out.append("set-cookie", line.replace(/;\s*(domain=[^;]*|secure)/gi, ""));
      } else if (lk === "location") {
        out.set(k, v.replace(own, "") || "/");
      } else {
        out.set(k, v);
      }
    }
    let body = Buffer.from(reply.bodyBase64, "base64");
    const type = out.get("content-type") ?? "";
    if (/text\/html|javascript/i.test(type) && !out.has("content-encoding")) {
      // latin1 keeps every byte intact whatever charset the router uses.
      const text = body.toString("latin1");
      const fixed = text.replace(own, "");
      if (fixed !== text) body = Buffer.from(fixed, "latin1");
    }
    const noBody = c.req.method === "HEAD" || reply.status === 204 || reply.status === 304 || reply.status < 200;
    return new Response(noBody ? null : new Uint8Array(body), { status: reply.status < 200 ? 502 : reply.status, headers: out });
  });

  app.onError((err, c) => {
    console.error("tunnel gateway", err);
    return c.html(page("Something went wrong", "The tunnel server could not handle this request."), 500);
  });
  return app;
}

const hostOf = (u: string) => {
  try { return new URL(u).host; } catch { return ""; }
};
const pathOf = (u: string) => {
  try { const x = new URL(u); return `${x.pathname}${x.search}`; } catch { return "/"; }
};

/** Closes sessions whose time is over, with the real end time, so the log shows the true duration. */
export async function expireTunnelSession(sql: Sql, tenantId: string, sessionId: string): Promise<void> {
  await tenantTx(sql, { tenantId }, (tx) => tx`
    UPDATE remote_router_sessions SET status = 'expired', ended_at = expires_at, ended_by = 'expired'
    WHERE id = ${sessionId} AND status IN ('pending', 'allowed', 'active') AND expires_at <= now()`);
}
