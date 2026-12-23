import crypto from "node:crypto";
import { appendActivity, tenantTx } from "@isp/db";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import {
  closeTunnelSession,
  forwardTunnelRequest,
  hasTunnelAgent,
  registerTunnelAgent,
  resolveTunnelReply,
} from "../lib/tunnel-broker.js";
import { assertClientInScope, requirePermission } from "../middleware.js";

const MAX_CONCURRENT_TENANT_SESSIONS = 10;

function isPrivateIpv4(ip: string): boolean {
  const m = ip.trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
  return a === 10 || a === 192 && b === 168 || (a === 172 && b >= 16 && b <= 31);
}

export const remoteTunnelMerchant = new Hono<AppEnv>();
export const remoteTunnelPublic = new Hono<AppEnv>();

/* ───────── Staff / Billing Panel Routes (/v1/merchant/remote-tunnel) ───────── */

remoteTunnelMerchant.get("/clients/:clientId/sessions", requirePermission("clients.view"), async (c) => {
  const user = c.get("user");
  const clientId = c.req.param("clientId");
  const data = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await assertClientInScope(tx, user, clientId);
    await tx`
      UPDATE remote_router_sessions
      SET status = 'expired', ended_at = COALESCE(ended_at, now()), ended_by = COALESCE(ended_by, 'expired')
      WHERE client_id = ${clientId} AND status IN ('pending', 'allowed', 'active') AND expires_at <= now()`;

    const rows = await tx<{
      id: string;
      requestedByName: string;
      requestedByRole: string;
      status: string;
      sessionToken: string;
      gatewayIp: string | null;
      routerBrand: string | null;
      wifiSsid: string | null;
      reason: string | null;
      ttlMinutes: number;
      expiresAt: string;
      allowedAt: string | null;
      startedAt: string | null;
      endedAt: string | null;
      endedBy: string | null;
      createdAt: string;
    }[]>`
      SELECT id, requested_by_name AS "requestedByName", requested_by_role AS "requestedByRole",
             status, session_token AS "sessionToken", gateway_ip AS "gatewayIp",
             router_brand AS "routerBrand", wifi_ssid AS "wifiSsid", reason,
             ttl_minutes AS "ttlMinutes", expires_at AS "expiresAt",
             allowed_at AS "allowedAt", started_at AS "startedAt",
             ended_at AS "endedAt", ended_by AS "endedBy", created_at AS "createdAt"
      FROM remote_router_sessions
      WHERE client_id = ${clientId}
      ORDER BY created_at DESC
      LIMIT 25`;

    const mapped = rows.map((r) => ({
      ...r,
      agentConnected: hasTunnelAgent(r.id),
    }));
    const activeSession = mapped.find((r) => r.status === "pending" || r.status === "allowed" || r.status === "active") ?? null;
    return { activeSession, history: mapped };
  });
  return c.json(data);
});

remoteTunnelMerchant.post(
  "/clients/:clientId/request",
  requirePermission("clients.remote_router"),
  zValidator("json", z.object({
    reason: z.string().trim().max(200).optional(),
    ttlMinutes: z.number().int().min(1).max(60).default(15),
  })),
  async (c) => {
    const user = c.get("user");
    const clientId = c.req.param("clientId");
    const b = c.req.valid("json");
    const sessionToken = crypto.randomBytes(24).toString("base64url");
    const agentToken = crypto.randomBytes(24).toString("base64url");

    const created = await tenantTx(c.get("deps").sql, user, async (tx) => {
      await assertClientInScope(tx, user, clientId);
      await tx`
        UPDATE remote_router_sessions
        SET status = 'expired', ended_at = COALESCE(ended_at, now()), ended_by = COALESCE(ended_by, 'expired')
        WHERE status IN ('pending', 'allowed', 'active') AND expires_at <= now()`;

      const [existing] = await tx<{ id: string }[]>`
        SELECT id FROM remote_router_sessions
        WHERE client_id = ${clientId} AND status IN ('pending', 'allowed', 'active') AND expires_at > now()
        LIMIT 1`;
      if (existing) {
        throw new HTTPException(409, { message: "A Remote Router Session is already pending or active for this client" });
      }

      const [cnt] = await tx<{ c: number }[]>`
        SELECT COUNT(*)::int AS c FROM remote_router_sessions
        WHERE status IN ('pending', 'allowed', 'active') AND expires_at > now()`;
      if (Number(cnt?.c ?? 0) >= MAX_CONCURRENT_TENANT_SESSIONS) {
        throw new HTTPException(429, { message: `Concurrent tunnel limit (${MAX_CONCURRENT_TENANT_SESSIONS}) reached` });
      }

      const [ins] = await tx<{
        id: string;
        status: string;
        sessionToken: string;
        expiresAt: string;
        ttlMinutes: number;
        createdAt: string;
      }[]>`
        INSERT INTO remote_router_sessions (
          tenant_id, client_id, requested_by, requested_by_name, requested_by_role,
          session_token, agent_token, reason, ttl_minutes, expires_at
        )
        VALUES (
          ${user.tenantId}, ${clientId}, ${user.userId}, ${user.name}, ${user.role},
          ${sessionToken}, ${agentToken}, ${b.reason?.trim() || null}, ${b.ttlMinutes},
          now() + (${b.ttlMinutes}::int * interval '1 minute')
        )
        RETURNING id, status, session_token AS "sessionToken", expires_at AS "expiresAt",
                  ttl_minutes AS "ttlMinutes", created_at AS "createdAt"`;

      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "remote_router.requested",
        entity: "client",
        entityId: clientId,
        diff: { sessionId: ins!.id, ttlMinutes: b.ttlMinutes, reason: b.reason?.trim() || null },
      });
      return ins!;
    });

    return c.json(created, 201);
  },
);

remoteTunnelMerchant.post("/sessions/:sessionId/end", requirePermission("clients.remote_router"), async (c) => {
  const user = c.get("user");
  const sessionId = c.req.param("sessionId");
  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [row] = await tx<{ id: string; client_id: string; status: string }[]>`
      SELECT id, client_id, status FROM remote_router_sessions WHERE id = ${sessionId}`;
    if (!row) throw new HTTPException(404, { message: "Remote router session not found" });
    await assertClientInScope(tx, user, row.client_id);
    if (row.status !== "ended" && row.status !== "denied" && row.status !== "expired") {
      await tx`
        UPDATE remote_router_sessions
        SET status = 'ended', ended_at = now(), ended_by = 'staff'
        WHERE id = ${sessionId}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "remote_router.ended",
        entity: "client",
        entityId: row.client_id,
        diff: { sessionId, endedBy: "staff" },
      });
    }
    return { ok: true };
  });
  closeTunnelSession(sessionId);
  return c.json(out);
});

/* ───────── Customer App / Agent & Office Proxy Routes (/v1/public/remote-tunnel) ───────── */

remoteTunnelPublic.get("/pending", async (c) => {
  const pppoe = c.req.query("pppoe")?.trim() ?? "";
  const slug = c.req.query("slug")?.trim() || null;
  if (!pppoe) throw new HTTPException(400, { message: "pppoe is required" });
  const rows = await c.get("deps").sql<{
    session_id: string;
    client_name: string;
    company_name: string;
    requested_by_name: string;
    requested_by_role: string;
    reason: string | null;
    status: string;
    agent_token: string;
    gateway_ip: string | null;
    expires_at: string;
    created_at: string;
  }[]>`SELECT * FROM public_tunnel_pending_by_pppoe(${pppoe}, ${slug})`;
  const row = rows[0];
  if (!row) return c.json({ session: null });
  return c.json({
    session: {
      sessionId: row.session_id,
      clientName: row.client_name,
      companyName: row.company_name,
      requestedByName: row.requested_by_name,
      requestedByRole: row.requested_by_role,
      reason: row.reason,
      status: row.status,
      agentToken: row.agent_token,
      gatewayIp: row.gateway_ip,
      agentConnected: hasTunnelAgent(row.session_id),
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    },
  });
});

remoteTunnelPublic.post(
  "/:agentToken/consent",
  zValidator("json", z.object({
    decision: z.enum(["allow", "deny"]),
    gatewayIp: z.string().trim().max(45).optional(),
    routerBrand: z.string().trim().max(60).optional(),
    wifiSsid: z.string().trim().max(80).optional(),
  })),
  async (c) => {
    const agentToken = c.req.param("agentToken");
    const b = c.req.valid("json");
    const sql = c.get("deps").sql;
    const [sess] = await sql<{
      session_id: string;
      tenant_id: string;
      client_id: string;
      status: string;
      expires_at: string;
    }[]>`SELECT * FROM public_tunnel_by_agent_token(${agentToken})`;
    if (!sess) throw new HTTPException(404, { message: "Session not found" });
    if (new Date(sess.expires_at).getTime() <= Date.now() || sess.status === "ended" || sess.status === "expired" || sess.status === "denied") {
      throw new HTTPException(410, { message: "Session has expired or ended" });
    }
    if (b.decision === "allow" && b.gatewayIp && !isPrivateIpv4(b.gatewayIp)) {
      throw new HTTPException(400, { message: "gatewayIp must be a private LAN IPv4 address (e.g. 192.168.0.1)" });
    }

    await tenantTx(sql, { tenantId: sess.tenant_id }, async (tx) => {
      if (b.decision === "deny") {
        await tx`
          UPDATE remote_router_sessions
          SET status = 'denied', ended_at = now(), ended_by = 'customer'
          WHERE id = ${sess.session_id}`;
        await appendActivity(tx, sess.tenant_id, {
          actorId: null,
          action: "remote_router.denied",
          entity: "client",
          entityId: sess.client_id,
          diff: { sessionId: sess.session_id },
        });
      } else {
        await tx`
          UPDATE remote_router_sessions
          SET status = 'allowed',
              allowed_at = COALESCE(allowed_at, now()),
              gateway_ip = COALESCE(${b.gatewayIp ?? null}, gateway_ip),
              router_brand = COALESCE(${b.routerBrand ?? null}, router_brand),
              wifi_ssid = COALESCE(${b.wifiSsid ?? null}, wifi_ssid)
          WHERE id = ${sess.session_id}`;
        await appendActivity(tx, sess.tenant_id, {
          actorId: null,
          action: "remote_router.allowed",
          entity: "client",
          entityId: sess.client_id,
          diff: {
            sessionId: sess.session_id,
            gatewayIp: b.gatewayIp ?? null,
            routerBrand: b.routerBrand ?? null,
          },
        });
      }
    });

    if (b.decision === "deny") closeTunnelSession(sess.session_id);
    return c.json({ ok: true, status: b.decision === "deny" ? "denied" : "allowed" });
  },
);

remoteTunnelPublic.post("/:agentToken/stop", async (c) => {
  const agentToken = c.req.param("agentToken");
  const sql = c.get("deps").sql;
  const [sess] = await sql<{
    session_id: string;
    tenant_id: string;
    client_id: string;
    status: string;
  }[]>`SELECT * FROM public_tunnel_by_agent_token(${agentToken})`;
  if (!sess) throw new HTTPException(404, { message: "Session not found" });

  await tenantTx(sql, { tenantId: sess.tenant_id }, async (tx) => {
    await tx`
      UPDATE remote_router_sessions
      SET status = 'ended', ended_at = now(), ended_by = 'customer'
      WHERE id = ${sess.session_id} AND status NOT IN ('ended', 'denied', 'expired')`;
    await appendActivity(tx, sess.tenant_id, {
      actorId: null,
      action: "remote_router.customer_stopped",
      entity: "client",
      entityId: sess.client_id,
      diff: { sessionId: sess.session_id },
    });
  });
  closeTunnelSession(sess.session_id);
  return c.json({ ok: true, status: "ended" });
});

remoteTunnelPublic.get("/:agentToken/agent-stream", async (c) => {
  const agentToken = c.req.param("agentToken");
  const sql = c.get("deps").sql;
  const [sess] = await sql<{
    session_id: string;
    tenant_id: string;
    client_id: string;
    status: string;
    gateway_ip: string | null;
    expires_at: string;
  }[]>`SELECT * FROM public_tunnel_by_agent_token(${agentToken})`;
  if (!sess) throw new HTTPException(404, { message: "Session not found" });
  if (new Date(sess.expires_at).getTime() <= Date.now() || (sess.status !== "allowed" && sess.status !== "active")) {
    throw new HTTPException(403, { message: "Session is not allowed or has expired" });
  }

  await tenantTx(sql, { tenantId: sess.tenant_id }, async (tx) => {
    await tx`
      UPDATE remote_router_sessions
      SET status = 'active', started_at = COALESCE(started_at, now())
      WHERE id = ${sess.session_id}`;
  });

  return streamSSE(c, async (stream) => {
    let closed = false;
    const unregister = registerTunnelAgent(
      sess.session_id,
      (req) => {
        if (!closed) {
          void stream.writeSSE({ event: "proxy_request", data: JSON.stringify(req) });
        }
      },
      () => {
        closed = true;
        try { void stream.close(); } catch { /* ignore */ }
      },
    );

    await stream.writeSSE({
      event: "connected",
      data: JSON.stringify({ sessionId: sess.session_id, gatewayIp: sess.gateway_ip, expiresAt: sess.expires_at }),
    });

    const expiresMs = new Date(sess.expires_at).getTime();
    while (!closed && Date.now() < expiresMs) {
      await stream.sleep(15_000);
      if (!closed) {
        await stream.writeSSE({ event: "ping", data: String(Date.now()) });
      }
    }
    unregister();
  });
});

remoteTunnelPublic.post(
  "/:agentToken/agent-reply",
  zValidator("json", z.object({
    reqId: z.string().min(1),
    status: z.number().int().min(100).max(599),
    headers: z.record(z.string(), z.string()).default({}),
    bodyBase64: z.string().default(""),
  })),
  async (c) => {
    const agentToken = c.req.param("agentToken");
    const b = c.req.valid("json");
    const [sess] = await c.get("deps").sql<{ session_id: string }[]>`
      SELECT session_id FROM public_tunnel_by_agent_token(${agentToken})`;
    if (!sess) throw new HTTPException(404, { message: "Session not found" });
    const ok = resolveTunnelReply(sess.session_id, b.reqId, {
      status: b.status,
      headers: b.headers,
      bodyBase64: b.bodyBase64,
    });
    return c.json({ ok });
  },
);

remoteTunnelPublic.all("/proxy/:sessionToken/*", async (c) => {
  const sessionToken = c.req.param("sessionToken");
  const [sess] = await c.get("deps").sql<{
    session_id: string;
    status: string;
    gateway_ip: string | null;
    expires_at: string;
  }[]>`SELECT * FROM public_tunnel_by_session_token(${sessionToken})`;
  if (!sess) return c.text("Remote router session not found", 404);
  if (new Date(sess.expires_at).getTime() <= Date.now() || (sess.status !== "allowed" && sess.status !== "active")) {
    return c.text("Remote router session is not active or has expired", 410);
  }
  if (!hasTunnelAgent(sess.session_id)) {
    return c.html(
      `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="3"><title>Waiting for Tunnel</title></head>
      <body style="font-family:sans-serif;padding:32px;max-width:520px;margin:auto">
        <h2>Waiting for Customer App Tunnel…</h2>
        <p>Customer allowed the session (Gateway: <code>${sess.gateway_ip ?? "auto"}</code>), waiting for the customer app agent stream to connect.</p>
        <p style="color:#64748b;font-size:13px">Auto-refreshing every 3 seconds…</p>
      </body></html>`,
      503,
    );
  }

  const prefix = `/v1/public/remote-tunnel/proxy/${sessionToken}`;
  const url = new URL(c.req.url);
  const subPath = (url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : "/") || "/";
  const forwardPath = `${subPath}${url.search}`;
  const gatewayHost = sess.gateway_ip || "192.168.0.1";

  const headers: Record<string, string> = {};
  c.req.raw.headers.forEach((v, k) => {
    const lk = k.toLowerCase();
    if (lk === "host" || lk === "origin" || lk === "referer" || lk === "content-length" || lk === "connection") return;
    headers[k] = v;
  });
  headers["host"] = gatewayHost;
  headers["origin"] = `http://${gatewayHost}`;
  headers["referer"] = `http://${gatewayHost}/`;

  let bodyBase64: string | null = null;
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    const buf = Buffer.from(await c.req.raw.arrayBuffer());
    if (buf.length > 0) bodyBase64 = buf.toString("base64");
  }

  try {
    const reply = await forwardTunnelRequest(sess.session_id, {
      method: c.req.method,
      path: forwardPath,
      headers,
      bodyBase64,
    });
    const outHeaders = new Headers();
    for (const [k, v] of Object.entries(reply.headers)) {
      const lk = k.toLowerCase();
      if (lk === "transfer-encoding" || lk === "content-length" || lk === "content-encoding") continue;
      if (lk === "location") {
        const loc = v.startsWith("/") ? `${prefix}${v}` : v.replace(`http://${gatewayHost}`, prefix);
        outHeaders.set(k, loc);
      } else {
        outHeaders.set(k, v);
      }
    }
    const bodyBuf = Buffer.from(reply.bodyBase64, "base64");
    return new Response(bodyBuf, { status: reply.status, headers: outHeaders });
  } catch (ex) {
    return c.text(ex instanceof Error ? ex.message : "Tunnel proxy failed", 502);
  }
});
