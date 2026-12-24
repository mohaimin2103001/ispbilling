import { dhakaToday } from "@isp/domain";
import { appendActivity } from "./ledger.js";
import type { Tx } from "./tenant.js";

/** Returns true when an IPv4 string is globally routable (not RFC1918, CGNAT 100.64/10, loopback, or link-local). */
export function isPublicIpv4(rawIp: string | null | undefined): boolean {
  if (!rawIp) return false;
  const clean = rawIp.split("/")[0]!.trim();
  const parts = clean.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 10 || a === 127 || a === 0) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 169 && b === 254) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT RFC 6598
  if (a >= 224) return false; // multicast / reserved
  return true;
}

export interface SessionSnapshot {
  routerName: string | null;
  publicIp: string | null;
  publicIpMode: "direct" | "nat" | null;
  oltId: string | null;
  oltName: string | null;
  ponPort: string | null;
}

/**
 * Resolves full-path snapshots at session capture time:
 * - Direct if assignedIp (or client's public static IP) is routable public; otherwise router's nat_public_ip with NAT tag.
 * - OLT & PON resolved strictly from the client's matched ONU; null when unmatched (never guessed).
 */
export async function resolveSessionSnapshot(
  tx: Tx,
  tenantId: string,
  routerId: string | null,
  clientId: string | null,
  assignedIp: string,
): Promise<SessionSnapshot> {
  let routerName: string | null = null;
  let routerNatIp: string | null = null;

  if (routerId) {
    const [r] = await tx<{ name: string; nat_ip: string | null }[]>`
      SELECT name, host(nat_public_ip) AS nat_ip FROM routers WHERE id = ${routerId} AND tenant_id = ${tenantId}`;
    routerName = r?.name ?? null;
    routerNatIp = r?.nat_ip ?? null;
  }

  let publicIp: string | null = null;
  let publicIpMode: "direct" | "nat" | null = null;
  const cleanAssigned = assignedIp.split("/")[0]!.trim();

  if (isPublicIpv4(cleanAssigned)) {
    publicIp = cleanAssigned;
    publicIpMode = "direct";
  } else if (routerNatIp) {
    publicIp = routerNatIp;
    publicIpMode = "nat";
  }

  let oltId: string | null = null;
  let oltName: string | null = null;
  let ponPort: string | null = null;

  if (clientId) {
    const [onu] = await tx<{ olt_id: string; olt_name: string; pon_port: string }[]>`
      SELECT u.olt_id, o.name AS olt_name, u.pon_port
      FROM olt_onus u
      JOIN olts o ON o.id = u.olt_id
      JOIN clients c ON c.id = ${clientId}
      WHERE u.tenant_id = ${tenantId} AND (u.client_id = c.id OR upper(c.last_caller_id_mac) = ANY(u.cpe_macs))
      ORDER BY (upper(c.last_caller_id_mac) = ANY(u.cpe_macs)) DESC NULLS LAST, u.updated_at DESC
      LIMIT 1`;
    if (onu) {
      oltId = onu.olt_id;
      oltName = onu.olt_name;
      ponPort = onu.pon_port;
    }
  }

  return { routerName, publicIp, publicIpMode, oltId, oltName, ponPort };
}

export async function getIpLogLive(tx: Tx, tenantId: string, opts: { q?: string | null }) {
  const q = (opts.q ?? "").trim();
  const like = q ? `%${q}%` : null;
  const dayStart = new Date(`${dhakaToday()}T00:00:00+06:00`);

  const [sum] = await tx<{
    active_cnt: string;
    ips_in_use: string;
    public_ips_in_use: string;
    today_open: string;
    today_closed: string;
  }[]>`
    SELECT
      (SELECT COUNT(*) FROM open_sessions WHERE tenant_id = ${tenantId})::text AS active_cnt,
      (SELECT COUNT(DISTINCT assigned_ip) FROM open_sessions WHERE tenant_id = ${tenantId})::text AS ips_in_use,
      (SELECT COUNT(DISTINCT public_ip) FROM open_sessions WHERE tenant_id = ${tenantId} AND public_ip IS NOT NULL)::text AS public_ips_in_use,
      (SELECT COUNT(*) FROM open_sessions WHERE tenant_id = ${tenantId} AND started_at >= ${dayStart})::text AS today_open,
      (SELECT COUNT(*) FROM ip_sessions WHERE tenant_id = ${tenantId} AND ended_at IS NOT NULL AND started_at >= ${dayStart})::text AS today_closed`;

  const items = await tx<{
    id: string;
    clientId: string | null;
    pppoeUsername: string;
    clientName: string | null;
    assignedIp: string;
    publicIp: string | null;
    publicIpMode: "direct" | "nat" | null;
    macAddress: string | null;
    routerId: string | null;
    routerName: string | null;
    oltId: string | null;
    oltName: string | null;
    ponPort: string | null;
    startedAt: string;
    durationSeconds: number;
  }[]>`
    SELECT
      os.id::text AS id,
      os.client_id AS "clientId",
      os.pppoe_username::text AS "pppoeUsername",
      cl.name AS "clientName",
      host(os.assigned_ip) AS "assignedIp",
      host(os.public_ip) AS "publicIp",
      os.public_ip_mode AS "publicIpMode",
      os.mac_address AS "macAddress",
      os.router_id AS "routerId",
      COALESCE(os.router_name, r.name) AS "routerName",
      os.olt_id AS "oltId",
      os.olt_name AS "oltName",
      os.pon_port AS "ponPort",
      os.started_at AS "startedAt",
      GREATEST(0, EXTRACT(EPOCH FROM (now() - os.started_at)))::int AS "durationSeconds"
    FROM open_sessions os
    LEFT JOIN clients cl ON cl.id = os.client_id
    LEFT JOIN routers r ON r.id = os.router_id
    WHERE os.tenant_id = ${tenantId}
      AND (
        ${like}::text IS NULL
        OR os.pppoe_username::text ILIKE ${like}
        OR COALESCE(cl.name, '') ILIKE ${like}
        OR host(os.assigned_ip) ILIKE ${like}
        OR COALESCE(host(os.public_ip), '') ILIKE ${like}
        OR COALESCE(os.mac_address, '') ILIKE ${like}
      )
    ORDER BY os.started_at DESC
    LIMIT 5000`;

  return {
    summary: {
      activeSessionsNow: Number(sum?.active_cnt ?? 0),
      ipsInUse: Number(sum?.ips_in_use ?? 0),
      publicIpsInUse: Number(sum?.public_ips_in_use ?? 0),
      sessionsToday: Number(sum?.today_open ?? 0) + Number(sum?.today_closed ?? 0),
    },
    items,
  };
}

export async function reverseSearchIpLogs(
  tx: Tx,
  tenantId: string,
  actorId: string | null,
  input: { ip: string; at: string },
) {
  const items = await tx<{
    id: string;
    clientId: string | null;
    pppoeUsername: string;
    clientName: string | null;
    clientPhone: string | null;
    assignedIp: string;
    publicIp: string | null;
    publicIpMode: "direct" | "nat" | null;
    matchedOn: "assigned" | "public" | "both";
    macAddress: string | null;
    routerId: string | null;
    routerName: string | null;
    oltId: string | null;
    oltName: string | null;
    ponPort: string | null;
    startedAt: string;
    endedAt: string | null;
    state: "active" | "ended";
    archived: boolean;
  }[]>`
    WITH combined AS (
      SELECT
        o.id::text AS id,
        o.client_id,
        o.pppoe_username::text AS pppoe_username,
        host(o.assigned_ip) AS assigned_ip,
        host(o.public_ip) AS public_ip,
        o.public_ip_mode,
        o.mac_address,
        o.router_id,
        o.router_name,
        o.olt_id,
        o.olt_name,
        o.pon_port,
        o.started_at,
        NULL::timestamptz AS ended_at,
        'active'::text AS state,
        false AS archived
      FROM open_sessions o
      WHERE o.tenant_id = ${tenantId}
        AND (o.assigned_ip = ${input.ip}::inet OR o.public_ip = ${input.ip}::inet)
        AND o.started_at <= ${input.at}::timestamptz

      UNION ALL

      SELECT
        s.id::text AS id,
        s.client_id,
        s.pppoe_username::text AS pppoe_username,
        host(s.assigned_ip) AS assigned_ip,
        host(s.public_ip) AS public_ip,
        s.public_ip_mode,
        s.mac_address,
        s.router_id,
        s.router_name,
        s.olt_id,
        s.olt_name,
        s.pon_port,
        s.started_at,
        s.ended_at,
        CASE WHEN s.ended_at IS NULL THEN 'active' ELSE 'ended' END AS state,
        false AS archived
      FROM ip_sessions s
      WHERE s.tenant_id = ${tenantId}
        AND (s.assigned_ip = ${input.ip}::inet OR s.public_ip = ${input.ip}::inet)
        AND s.started_at <= ${input.at}::timestamptz
        AND (s.ended_at IS NULL OR s.ended_at >= ${input.at}::timestamptz)

      UNION ALL

      SELECT
        a.id::text AS id,
        a.client_id,
        a.pppoe_username::text AS pppoe_username,
        host(a.assigned_ip) AS assigned_ip,
        host(a.public_ip) AS public_ip,
        a.public_ip_mode,
        a.mac_address,
        a.router_id,
        a.router_name,
        a.olt_id,
        a.olt_name,
        a.pon_port,
        a.started_at,
        a.ended_at,
        'ended'::text AS state,
        true AS archived
      FROM ip_sessions_archive a
      WHERE a.tenant_id = ${tenantId}
        AND (a.assigned_ip = ${input.ip}::inet OR a.public_ip = ${input.ip}::inet)
        AND a.started_at <= ${input.at}::timestamptz
        AND (a.ended_at IS NULL OR a.ended_at >= ${input.at}::timestamptz)
    )
    SELECT
      c.id,
      c.client_id AS "clientId",
      c.pppoe_username AS "pppoeUsername",
      cl.name AS "clientName",
      cl.phone AS "clientPhone",
      c.assigned_ip AS "assignedIp",
      c.public_ip AS "publicIp",
      c.public_ip_mode AS "publicIpMode",
      CASE
        WHEN c.assigned_ip = host(${input.ip}::inet) AND c.public_ip = host(${input.ip}::inet) THEN 'both'
        WHEN c.public_ip = host(${input.ip}::inet) THEN 'public'
        ELSE 'assigned'
      END AS "matchedOn",
      c.mac_address AS "macAddress",
      c.router_id AS "routerId",
      COALESCE(c.router_name, r.name) AS "routerName",
      c.olt_id AS "oltId",
      COALESCE(c.olt_name, o.name) AS "oltName",
      c.pon_port AS "ponPort",
      c.started_at AS "startedAt",
      c.ended_at AS "endedAt",
      c.state,
      c.archived
    FROM combined c
    LEFT JOIN clients cl ON cl.id = c.client_id
    LEFT JOIN routers r ON r.id = c.router_id
    LEFT JOIN olts o ON o.id = c.olt_id
    ORDER BY c.started_at DESC`;

  await appendActivity(tx, tenantId, {
    actorId,
    action: "iplog.reverse_search",
    entity: "ip_log",
    diff: { ip: input.ip, at: input.at, matchCount: items.length },
  });

  return items;
}

export async function listIpLogHistory(
  tx: Tx,
  tenantId: string,
  opts: {
    q?: string | null;
    routerId?: string | null;
    oltId?: string | null;
    from?: string | null;
    to?: string | null;
    page: number;
    pageSize: number;
    /** ORDER BY text built by the caller from its own fixed column list. */
    orderBy?: string;
  },
) {
  const q = (opts.q ?? "").trim();
  const like = q ? `%${q}%` : null;
  const offset = (opts.page - 1) * opts.pageSize;

  const baseCte = `
    WITH ended AS (
      SELECT
        s.id::text AS id,
        s.client_id,
        s.pppoe_username::text AS pppoe_username,
        host(s.assigned_ip) AS assigned_ip,
        host(s.public_ip) AS public_ip,
        s.public_ip_mode,
        s.mac_address,
        s.router_id,
        s.router_name,
        s.olt_id,
        s.olt_name,
        s.pon_port,
        s.started_at,
        s.ended_at,
        s.terminate_cause,
        false AS archived
      FROM ip_sessions s
      WHERE s.tenant_id = $1 AND s.ended_at IS NOT NULL

      UNION ALL

      SELECT
        a.id::text AS id,
        a.client_id,
        a.pppoe_username::text AS pppoe_username,
        host(a.assigned_ip) AS assigned_ip,
        host(a.public_ip) AS public_ip,
        a.public_ip_mode,
        a.mac_address,
        a.router_id,
        a.router_name,
        a.olt_id,
        a.olt_name,
        a.pon_port,
        a.started_at,
        a.ended_at,
        a.terminate_cause,
        true AS archived
      FROM ip_sessions_archive a
      WHERE a.tenant_id = $1
    )
  `;

  const whereSql = `
    WHERE ($2::uuid IS NULL OR e.router_id = $2)
      AND ($3::uuid IS NULL OR e.olt_id = $3)
      AND ($4::timestamptz IS NULL OR e.started_at >= $4)
      AND ($5::timestamptz IS NULL OR e.started_at <= $5)
      AND (
        $6::text IS NULL
        OR e.pppoe_username ILIKE $6
        OR COALESCE(cl.name, '') ILIKE $6
        OR e.assigned_ip ILIKE $6
        OR COALESCE(e.public_ip, '') ILIKE $6
        OR COALESCE(e.mac_address, '') ILIKE $6
      )
  `;

  const params = [
    tenantId,
    opts.routerId || null,
    opts.oltId || null,
    opts.from || null,
    opts.to || null,
    like,
  ];

  const [cnt] = await tx.unsafe<{ total: string }[]>(
    `${baseCte}
     SELECT COUNT(*)::text AS total
     FROM ended e
     LEFT JOIN clients cl ON cl.id = e.client_id
     ${whereSql}`,
    params,
  );
  const total = Number(cnt?.total ?? 0);

  const items = await tx.unsafe(
    `${baseCte}
     SELECT
       e.id,
       e.client_id AS "clientId",
       e.pppoe_username AS "pppoeUsername",
       cl.name AS "clientName",
       e.assigned_ip AS "assignedIp",
       e.public_ip AS "publicIp",
       e.public_ip_mode AS "publicIpMode",
       e.mac_address AS "macAddress",
       e.router_id AS "routerId",
       COALESCE(e.router_name, r.name) AS "routerName",
       e.olt_id AS "oltId",
       COALESCE(e.olt_name, o.name) AS "oltName",
       e.pon_port AS "ponPort",
       e.started_at AS "startedAt",
       e.ended_at AS "endedAt",
       GREATEST(0, EXTRACT(EPOCH FROM (e.ended_at - e.started_at)))::int AS "durationSeconds",
       e.terminate_cause AS "terminateCause",
       e.archived
     FROM ended e
     LEFT JOIN clients cl ON cl.id = e.client_id
     LEFT JOIN routers r ON r.id = e.router_id
     LEFT JOIN olts o ON o.id = e.olt_id
     ${whereSql}
     ORDER BY ${opts.orderBy ?? "e.ended_at DESC, e.id"}
     LIMIT $7 OFFSET $8`,
    [...params, opts.pageSize, offset],
  );

  const routers = await tx<{ id: string; name: string }[]>`SELECT id, name FROM routers ORDER BY name ASC`;
  const olts = await tx<{ id: string; name: string }[]>`SELECT id, name FROM olts ORDER BY name ASC`;

  return {
    items,
    total,
    page: opts.page,
    totalPages: Math.max(1, Math.ceil(total / opts.pageSize)),
    filters: { routers, olts },
  };
}
