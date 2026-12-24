import { zValidator } from "@hono/zod-validator";
import { isResellerRole } from "@isp/authz";
import { disconnectClientSession, pollTenantRouters, tenantTx, type Tx } from "@isp/db";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv, AuthUser } from "../context.js";
import { orderBy, pageSizeOf } from "../lib/lists.js";
import { assertClientInScope, requirePermission } from "../middleware.js";

export const online = new Hono<AppEnv>();

const ONLINE_SORT = {
  name: 'lower("clientName")',
  pppoe: 'lower("pppoeUsername")',
  package: 'lower("packageName")',
  ip: '"assignedIp"::inet',
  mac: 'upper("macAddress")',
  router: 'lower("routerName")',
  since: ['"startedAt"', '"lastSeenAt"'],
  upload: '"uploadBytes"::numeric',
  download: '"downloadBytes"::numeric',
  status: "status",
};

online.get("/", requirePermission("clients.view"), async (c) => {
  const filterRaw = c.req.query("filter") ?? "all";
  const filter = filterRaw === "online" || filterRaw === "offline" ? filterRaw : "all";
  const q = (c.req.query("q") ?? "").trim();
  const page = Math.max(1, Number.parseInt(c.req.query("page") ?? "1", 10) || 1);
  const pageSize = pageSizeOf(c.req.query("pageSize"), 50);
  const offset = (page - 1) * pageSize;
  const order = orderBy(ONLINE_SORT, c.req.query("sort"), c.req.query("dir"),
    `CASE status WHEN 'online' THEN 1 WHEN 'unknown' THEN 2 ELSE 3 END, "startedAt" DESC NULLS LAST, "clientName" ASC, "rowKey"`);
  const user = c.get("user");

  const result = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [counts] = await tx<{ online: string; offline: string; unknown: string }[]>`
      WITH base AS (
        SELECT
          c.id AS client_id,
          CASE
            WHEN r.poll_reachable IS FALSE THEN 'unknown'
            WHEN os.id IS NOT NULL THEN 'online'
            ELSE 'offline'
          END AS live_status
        FROM clients c
        LEFT JOIN open_sessions os ON os.client_id = c.id AND os.tenant_id = c.tenant_id
        LEFT JOIN routers r ON r.id = COALESCE(os.router_id, c.router_id)
        WHERE c.tenant_id = ${user.tenantId} AND c.deleted_at IS NULL
      )
      SELECT
        COUNT(*) FILTER (WHERE live_status = 'online') AS online,
        COUNT(*) FILTER (WHERE live_status = 'offline') AS offline,
        COUNT(*) FILTER (WHERE live_status = 'unknown') AS unknown
      FROM base`;

    const like = q ? `%${q}%` : null;

    const [tot] = await tx<{ total: string }[]>`
      WITH base AS (
        SELECT
          c.id AS client_id,
          c.name AS client_name,
          c.pppoe_username,
          host(os.assigned_ip) AS assigned_ip,
          COALESCE(os.mac_address, c.last_caller_id_mac, c.mac_address, '') AS mac_address,
          CASE
            WHEN r.poll_reachable IS FALSE THEN 'unknown'
            WHEN os.id IS NOT NULL THEN 'online'
            ELSE 'offline'
          END AS live_status
        FROM clients c
        LEFT JOIN open_sessions os ON os.client_id = c.id AND os.tenant_id = c.tenant_id
        LEFT JOIN routers r ON r.id = COALESCE(os.router_id, c.router_id)
        WHERE c.tenant_id = ${user.tenantId} AND c.deleted_at IS NULL
      )
      SELECT COUNT(*) AS total
      FROM base
      WHERE (${filter} = 'all' OR live_status = ${filter})
        AND (
          ${like}::text IS NULL
          OR client_name ILIKE ${like}
          OR pppoe_username ILIKE ${like}
          OR COALESCE(assigned_ip, '') ILIKE ${like}
          OR mac_address ILIKE ${like}
        )`;

    const items = await tx<{
      rowKey: string;
      sessionId: string | null;
      clientId: string;
      clientCode: string;
      clientName: string;
      pppoeUsername: string;
      packageName: string;
      assignedIp: string | null;
      macAddress: string | null;
      routerId: string | null;
      routerName: string | null;
      oltName: string | null;
      ponPort: string | null;
      startedAt: Date | null;
      lastSeenAt: Date | null;
      uploadBytes: string;
      downloadBytes: string;
      lastLogoutAt: Date | null;
      lastLogoutReason: string | null;
      status: "online" | "offline" | "unknown";
      duplicateLogin: boolean;
    }[]>`
      WITH dup_counts AS (
        SELECT LOWER(pppoe_username::text) AS uname_lower, COUNT(*) AS cnt
        FROM open_sessions
        WHERE tenant_id = ${user.tenantId}
        GROUP BY LOWER(pppoe_username::text)
      ),
      base AS (
        SELECT
          COALESCE(os.id::text, c.id::text) AS "rowKey",
          os.id::text AS "sessionId",
          c.id AS "clientId",
          c.code AS "clientCode",
          c.name AS "clientName",
          c.pppoe_username::text AS "pppoeUsername",
          p.name AS "packageName",
          host(os.assigned_ip) AS "assignedIp",
          COALESCE(os.mac_address, c.last_caller_id_mac, c.mac_address) AS "macAddress",
          COALESCE(os.router_id, c.router_id) AS "routerId",
          r.name AS "routerName", os.olt_name AS "oltName", os.pon_port AS "ponPort",
          os.started_at AS "startedAt",
          COALESCE(os.last_seen_at, c.last_seen_at, c.last_logout_at) AS "lastSeenAt",
          COALESCE(os.upload_bytes, 0)::text AS "uploadBytes",
          COALESCE(os.download_bytes, 0)::text AS "downloadBytes",
          c.last_logout_at AS "lastLogoutAt",
          COALESCE(c.last_terminate_cause, 'unknown') AS "lastLogoutReason",
          CASE
            WHEN r.poll_reachable IS FALSE THEN 'unknown'
            WHEN os.id IS NOT NULL THEN 'online'
            ELSE 'offline'
          END AS status,
          (COALESCE(dc.cnt, 0) > 1 AND os.id IS NOT NULL) AS "duplicateLogin"
        FROM clients c
        JOIN packages p ON p.id = c.package_id
        LEFT JOIN open_sessions os ON os.client_id = c.id AND os.tenant_id = c.tenant_id
        LEFT JOIN routers r ON r.id = COALESCE(os.router_id, c.router_id)
        LEFT JOIN dup_counts dc ON dc.uname_lower = LOWER(c.pppoe_username::text)
        WHERE c.tenant_id = ${user.tenantId} AND c.deleted_at IS NULL
      )
      SELECT *
      FROM base
      WHERE (${filter} = 'all' OR status = ${filter})
        AND (
          ${like}::text IS NULL
          OR "clientName" ILIKE ${like}
          OR "pppoeUsername" ILIKE ${like}
          OR COALESCE("assignedIp", '') ILIKE ${like}
          OR COALESCE("macAddress", '') ILIKE ${like}
        )
      ORDER BY ${tx.unsafe(order)}
      LIMIT ${pageSize} OFFSET ${offset}`;

    const total = Number(tot?.total ?? 0);
    return {
      counts: {
        online: Number(counts?.online ?? 0),
        offline: Number(counts?.offline ?? 0),
        unknown: Number(counts?.unknown ?? 0),
      },
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      items,
    };
  });

  return c.json(result);
});

const sessionActionSchema = z
  .object({
    sessionId: z.coerce.number().int().positive().optional(),
    clientId: z.string().uuid().optional(),
  })
  .refine((v) => Boolean(v.sessionId || v.clientId), {
    message: "sessionId or clientId is required",
  });

/** A session may be named by its own id or by the client: both must be this user's. */
async function assertSessionInScope(tx: Tx, user: AuthUser, b: { sessionId?: number | undefined; clientId?: string | undefined }) {
  if (b.clientId) await assertClientInScope(tx, user, b.clientId);
  if (!b.sessionId) return;
  const [s] = await tx<{ client_id: string | null }[]>`SELECT client_id FROM open_sessions WHERE id = ${b.sessionId}`;
  if (s?.client_id) await assertClientInScope(tx, user, s.client_id);
  else if (s && isResellerRole(user.role)) throw new HTTPException(404, { message: "Active session not found" });
}

online.post(
  "/disconnect",
  requirePermission("clients.session_clear"),
  zValidator("json", sessionActionSchema),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    try {
      const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
        await assertSessionInScope(tx, user, b);
        return disconnectClientSession(tx, user.tenantId, user.userId, c.get("deps").kek, {
          sessionId: b.sessionId,
          clientId: b.clientId,
          mode: "disconnect",
        });
      });
      return c.json(res);
    } catch (e) {
      if (e instanceof HTTPException) throw e;
      if (e instanceof Error && e.message === "active_session_not_found") {
        throw new HTTPException(404, { message: "Active session not found" });
      }
      throw new HTTPException(502, { message: e instanceof Error ? e.message : "Router disconnect failed" });
    }
  },
);

online.post(
  "/session-clear",
  requirePermission("clients.session_clear"),
  zValidator("json", sessionActionSchema),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
      await assertSessionInScope(tx, user, b);
      return disconnectClientSession(tx, user.tenantId, user.userId, c.get("deps").kek, {
        sessionId: b.sessionId,
        clientId: b.clientId,
        mode: "session_clear",
      });
    });
    return c.json(res);
  },
);

online.post("/poll", requirePermission("mikrotik.sync"), async (c) => {
  const user = c.get("user");
  if (isResellerRole(user.role)) throw new HTTPException(403, { message: "Forbidden: not available for resellers" });
  const results = await tenantTx(c.get("deps").sql, user, (tx) =>
    pollTenantRouters(tx, user.tenantId, c.get("deps").kek),
  );
  return c.json({ ok: true, routers: results });
});
