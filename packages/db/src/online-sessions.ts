import { decrypt } from "@isp/crypto";
import { dhakaToday } from "@isp/domain";
import {
  classifyRouterErrorReason,
  raiseOrUpdateNetworkAlert,
  resolveRouterConnectivityAlert,
} from "./alerts.js";
import { resolveSessionSnapshot } from "./ip-logs.js";
import { appendActivity } from "./ledger.js";
import { syncRouterUsersLive } from "./mikrotik-service.js";
import { RouterOsError, withRouterOs, type RouterConnectOpts } from "./routeros-api.js";
import { unwrapDekFromMaster } from "./seed-helpers.js";
import type { Tx } from "./tenant.js";

export type LogoutReasonKey =
  | "disconnected_by_staff"
  | "session_cleared_by_staff"
  | "line_off"
  | "user_side"
  | "unknown";

export function parseRouterOsUptimeMs(uptime?: string | null): number {
  if (!uptime) return 0;
  let totalSec = 0;
  const re = /(\d+)(w|d|h|m|s)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(uptime)) !== null) {
    const val = Number(m[1]);
    const unit = m[2];
    if (unit === "w") totalSec += val * 7 * 86400;
    else if (unit === "d") totalSec += val * 86400;
    else if (unit === "h") totalSec += val * 3600;
    else if (unit === "m") totalSec += val * 60;
    else if (unit === "s") totalSec += val;
  }
  return totalSec * 1000;
}

function parseExactBytes(row: Record<string, string>, keys: string[]): string {
  for (const k of keys) {
    const raw = row[k];
    if (raw !== undefined && raw !== "" && /^\d+$/.test(raw.trim())) {
      return raw.trim();
    }
  }
  return "0";
}

function isClientLineOff(c?: {
  status: string;
  is_blocked: boolean;
  is_inactive: boolean;
} | null): boolean {
  if (!c) return false;
  return c.is_blocked || c.is_inactive || c.status === "expired" || c.status === "inactive";
}

async function getRouterConnectOpts(
  tx: Tx,
  tenantId: string,
  routerId: string,
  kek: Buffer,
): Promise<RouterConnectOpts> {
  const [r] = await tx<{
    host: string;
    api_port: number;
    username: string;
    password_enc: Buffer | null;
    use_tls: boolean;
  }[]>`
    SELECT host, api_port, username, password_enc, use_tls
    FROM routers WHERE id = ${routerId} AND tenant_id = ${tenantId}`;
  if (!r) throw new Error("router_not_found");
  if (!r.password_enc) throw new Error("router_password_not_set");
  const dek = await unwrapDekFromMaster(tx, tenantId, kek);
  const password = decrypt(r.password_enc, dek).toString("utf8");
  return { host: r.host, port: r.api_port, username: r.username, password, useTls: r.use_tls, timeoutMs: 5000 };
}

export interface OpenSessionRow {
  id: string;
  router_id: string;
  client_id: string | null;
  pppoe_username: string;
  assigned_ip: string;
  mac_address: string | null;
  router_session_id: string | null;
  started_at: Date;
  last_seen_at: Date;
  upload_bytes: string;
  download_bytes: string;
  synced_upload_bytes?: string;
  synced_download_bytes?: string;
  public_ip?: string | null;
  public_ip_mode?: "direct" | "nat" | null;
  router_name?: string | null;
  olt_id?: string | null;
  olt_name?: string | null;
  pon_port?: string | null;
}

async function flushClientDailyBandwidth(
  tx: Tx,
  tenantId: string,
  clientId: string,
  day: string,
  deltaUploadBytes: number,
  deltaDownloadBytes: number,
  sessionIncrement: number,
) {
  if (deltaUploadBytes <= 0 && deltaDownloadBytes <= 0 && sessionIncrement <= 0) return;
  await tx`
    INSERT INTO bandwidth_daily_aggregates (tenant_id, client_id, day, upload_bytes, download_bytes, session_count)
    VALUES (${tenantId}, ${clientId}, ${day}::date, ${Math.max(0, deltaUploadBytes)}, ${Math.max(0, deltaDownloadBytes)}, ${Math.max(0, sessionIncrement)})
    ON CONFLICT (client_id, day) DO UPDATE SET
      upload_bytes = bandwidth_daily_aggregates.upload_bytes + EXCLUDED.upload_bytes,
      download_bytes = bandwidth_daily_aggregates.download_bytes + EXCLUDED.download_bytes,
      session_count = bandwidth_daily_aggregates.session_count + EXCLUDED.session_count`;
}

export async function closeOpenSession(
  tx: Tx,
  tenantId: string,
  row: OpenSessionRow,
  reason: LogoutReasonKey,
  now: Date,
) {
  await tx`DELETE FROM open_sessions WHERE id = ${row.id}`;
  const snap =
    row.router_name !== undefined && row.olt_id !== undefined
      ? {
          routerName: row.router_name ?? null,
          publicIp: row.public_ip ?? null,
          publicIpMode: row.public_ip_mode ?? null,
          oltId: row.olt_id ?? null,
          oltName: row.olt_name ?? null,
          ponPort: row.pon_port ?? null,
        }
      : await resolveSessionSnapshot(tx, tenantId, row.router_id, row.client_id, row.assigned_ip);
  await tx`
    INSERT INTO ip_sessions (
      tenant_id, router_id, client_id, pppoe_username, assigned_ip, mac_address,
      public_ip, public_ip_mode, router_name, olt_id, olt_name, pon_port,
      started_at, ended_at, last_seen_at, upload_bytes, download_bytes, terminate_cause
    )
    VALUES (
      ${tenantId}, ${row.router_id}, ${row.client_id}, ${row.pppoe_username},
      ${row.assigned_ip}::inet, ${row.mac_address},
      ${snap.publicIp}::inet, ${snap.publicIpMode}, ${snap.routerName}, ${snap.oltId}, ${snap.oltName}, ${snap.ponPort},
      ${row.started_at}, ${now}, ${row.last_seen_at},
      ${row.upload_bytes}::bigint, ${row.download_bytes}::bigint, ${reason}
    )`;

  if (row.client_id) {
    const remUp = Math.max(0, Number(row.upload_bytes) - Number(row.synced_upload_bytes ?? 0));
    const remDown = Math.max(0, Number(row.download_bytes) - Number(row.synced_download_bytes ?? 0));
    await flushClientDailyBandwidth(tx, tenantId, row.client_id, dhakaToday(now), remUp, remDown, 0);

    const [remaining] = await tx<{ cnt: string }[]>`
      SELECT COUNT(*) AS cnt FROM open_sessions
      WHERE tenant_id = ${tenantId} AND client_id = ${row.client_id}`;
    if (Number(remaining?.cnt ?? 0) === 0) {
      await tx`
        UPDATE clients
        SET is_online = false,
            last_seen_at = ${row.last_seen_at},
            last_logout_at = ${now},
            last_terminate_cause = ${reason}
        WHERE id = ${row.client_id}`;
    }
  }
}

function inferUserSideReasonFromLogs(logs: Record<string, string>[], username: string): boolean {
  const unameLower = username.toLowerCase();
  for (let i = logs.length - 1; i >= 0; i--) {
    const msg = (logs[i]?.["message"] ?? "").toLowerCase();
    if (!msg.includes(unameLower)) continue;
    if (
      msg.includes("peer is not responding") ||
      msg.includes("lost-carrier") ||
      msg.includes("user-request") ||
      msg.includes("hungup") ||
      msg.includes("disconnected")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Poll one MikroTik router for live /ppp/active/print sessions, diff against open_sessions,
 * move ended sessions to ip_sessions + bandwidth_daily_aggregates, and update router reachability.
 * If the router is unreachable, changes NOTHING in open_sessions and sets poll_reachable = false.
 */
export async function pollRouterActiveSessions(
  tx: Tx,
  tenantId: string,
  routerId: string,
  kek: Buffer,
  now = new Date(),
): Promise<{ ok: boolean; activeCount?: number; opened?: number; closed?: number; error?: string }> {
  const [routerMeta] = await tx<{ id: string; name: string; host: string; status: string }[]>`
    SELECT id, name, host, status FROM routers WHERE id = ${routerId} AND tenant_id = ${tenantId}`;
  if (!routerMeta) return { ok: false, error: "router_not_found" };

  let opts: RouterConnectOpts;
  try {
    opts = await getRouterConnectOpts(tx, tenantId, routerId, kek);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const classified = classifyRouterErrorReason(e instanceof RouterOsError ? e.reasonKey : "unreachable", msg);
    await tx`
      UPDATE routers SET poll_reachable = false, last_polled_at = ${now}, last_poll_error = ${classified.reasonText}
      WHERE id = ${routerId}`;
    await raiseOrUpdateNetworkAlert(tx, {
      tenantId,
      category: "mikrotik",
      alertType: "router_unreachable",
      severity: "critical",
      dedupKey: `router:${routerId}:down`,
      routerId,
      deviceName: routerMeta.name,
      deviceIp: routerMeta.host,
      reasonKey: classified.reasonKey,
      reasonText: classified.reasonText,
      details: { detail: msg, routerStatus: routerMeta.status === "unknown" ? "unknown" : "down" },
    });
    return { ok: false, error: msg };
  }

  let actives: Record<string, string>[];
  let pppLogs: Record<string, string>[] = [];
  const clients = await tx<{
    id: string;
    pppoe_username: string;
    status: string;
    is_blocked: boolean;
    is_inactive: boolean;
  }[]>`
    SELECT id, pppoe_username, status, is_blocked, is_inactive
    FROM clients
    WHERE tenant_id = ${tenantId} AND deleted_at IS NULL`;
  const clientByName = new Map(clients.map((c) => [c.pppoe_username.toLowerCase(), c]));

  try {
    const res = await withRouterOs(opts, async (api) => {
      const list = await api.command(["/ppp/active/print"]);
      // Kick any active session belonging to an expired/locked client (Step 9)
      const kickIds: string[] = [];
      for (const a of list) {
        const uname = (a["name"] ?? "").trim().toLowerCase();
        const cl = clientByName.get(uname);
        if (cl && isClientLineOff(cl) && a[".id"]) {
          await api.command(["/ppp/active/remove", `=.id=${a[".id"]}`]);
          kickIds.push(a[".id"]);
        }
      }
      let logs: Record<string, string>[] = [];
      try {
        logs = await api.command(["/log/print", "?topics=ppp,info"]);
      } catch {
        logs = [];
      }
      return { list: list.filter((a) => !kickIds.includes(a[".id"] ?? "")), logs };
    });
    actives = res.list;
    pppLogs = res.logs;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const classified = classifyRouterErrorReason(e instanceof RouterOsError ? e.reasonKey : "unreachable", msg);
    // Do NOT close open_sessions when router is unreachable; mark poll_reachable = false -> Unknown
    await tx`
      UPDATE routers SET poll_reachable = false, status = 'failed', last_polled_at = ${now}, last_poll_error = ${classified.reasonText}
      WHERE id = ${routerId}`;
    await raiseOrUpdateNetworkAlert(tx, {
      tenantId,
      category: "mikrotik",
      alertType: "router_unreachable",
      severity: "critical",
      dedupKey: `router:${routerId}:down`,
      routerId,
      deviceName: routerMeta.name,
      deviceIp: routerMeta.host,
      reasonKey: classified.reasonKey,
      reasonText: classified.reasonText,
      details: { detail: msg, routerStatus: "down" },
    });
    return { ok: false, error: msg };
  }

  await tx`
    UPDATE routers
    SET poll_reachable = true, last_polled_at = ${now}, last_poll_error = NULL,
        status = 'connected', last_seen = ${now}
    WHERE id = ${routerId}`;
  await resolveRouterConnectivityAlert(tx, tenantId, routerId);

  const existingRows = await tx<OpenSessionRow[]>`
    SELECT id::text, router_id, client_id, pppoe_username, host(assigned_ip) AS assigned_ip, mac_address,
           router_session_id, started_at, last_seen_at, upload_bytes::text, download_bytes::text,
           synced_upload_bytes::text, synced_download_bytes::text,
           host(public_ip) AS public_ip, public_ip_mode, router_name, olt_id, olt_name, pon_port
    FROM open_sessions
    WHERE tenant_id = ${tenantId} AND router_id = ${routerId}`;
  const existingByKey = new Map(
    existingRows.map((r) => [`${r.pppoe_username.toLowerCase()}|${r.assigned_ip}`, r]),
  );

  const seenKeys = new Set<string>();
  let opened = 0;
  let closed = 0;
  const today = dhakaToday(now);

  for (const a of actives) {
    const uname = (a["name"] ?? "").trim();
    const ip = (a["address"] ?? "").trim();
    if (!uname || !ip) continue;
    const key = `${uname.toLowerCase()}|${ip}`;
    seenKeys.add(key);

    const cl = clientByName.get(uname.toLowerCase());
    const mac = a["caller-id"] ?? null;
    const routerSessionId = a[".id"] ?? null;
    const upBytesStr = parseExactBytes(a, ["bytes-in", "rx-byte", "upload-bytes"]);
    const downBytesStr = parseExactBytes(a, ["bytes-out", "tx-byte", "download-bytes"]);
    const upNum = Number(upBytesStr);
    const downNum = Number(downBytesStr);

    const prev = existingByKey.get(key);
    if (prev) {
      const prevSyncedUp = Number(prev.synced_upload_bytes ?? 0);
      const prevSyncedDown = Number(prev.synced_download_bytes ?? 0);
      const deltaUp = Math.max(0, upNum - prevSyncedUp);
      const deltaDown = Math.max(0, downNum - prevSyncedDown);
      const elapsedSec = (now.getTime() - new Date(prev.last_seen_at).getTime()) / 1000;
      const txBps = elapsedSec >= 1 ? Math.round((deltaUp * 8) / elapsedSec) : null;
      const rxBps = elapsedSec >= 1 ? Math.round((deltaDown * 8) / elapsedSec) : null;

      await tx`
        UPDATE open_sessions
        SET last_seen_at = ${now},
            client_id = COALESCE(${cl?.id ?? null}, client_id),
            mac_address = COALESCE(${mac}, mac_address),
            router_session_id = COALESCE(${routerSessionId}, router_session_id),
            upload_bytes = GREATEST(upload_bytes, ${upBytesStr}::bigint),
            download_bytes = GREATEST(download_bytes, ${downBytesStr}::bigint),
            synced_upload_bytes = GREATEST(synced_upload_bytes, ${upNum}),
            synced_download_bytes = GREATEST(synced_download_bytes, ${downNum}),
            rx_bps = COALESCE(${rxBps}, rx_bps),
            tx_bps = COALESCE(${txBps}, tx_bps)
        WHERE id = ${prev.id}`;
      if (cl?.id) {
        await flushClientDailyBandwidth(tx, tenantId, cl.id, today, deltaUp, deltaDown, 0);
      }
    } else {
      const uptimeMs = parseRouterOsUptimeMs(a["uptime"]);
      const startedAt = new Date(now.getTime() - uptimeMs);
      const snap = await resolveSessionSnapshot(tx, tenantId, routerId, cl?.id ?? null, ip);
      await tx`
        INSERT INTO open_sessions (
          tenant_id, router_id, client_id, pppoe_username, assigned_ip, mac_address,
          public_ip, public_ip_mode, router_name, olt_id, olt_name, pon_port,
          router_session_id, started_at, last_seen_at, upload_bytes, download_bytes,
          synced_upload_bytes, synced_download_bytes
        )
        VALUES (
          ${tenantId}, ${routerId}, ${cl?.id ?? null}, ${uname}, ${ip}::inet, ${mac},
          ${snap.publicIp}::inet, ${snap.publicIpMode}, ${snap.routerName}, ${snap.oltId}, ${snap.oltName}, ${snap.ponPort},
          ${routerSessionId}, ${startedAt}, ${now}, ${upBytesStr}::bigint, ${downBytesStr}::bigint,
          ${upBytesStr}::bigint, ${downBytesStr}::bigint
        )
        ON CONFLICT (router_id, pppoe_username, assigned_ip) DO UPDATE SET
          last_seen_at = EXCLUDED.last_seen_at,
          public_ip = COALESCE(open_sessions.public_ip, EXCLUDED.public_ip),
          public_ip_mode = COALESCE(open_sessions.public_ip_mode, EXCLUDED.public_ip_mode),
          router_name = COALESCE(open_sessions.router_name, EXCLUDED.router_name),
          olt_id = COALESCE(open_sessions.olt_id, EXCLUDED.olt_id),
          olt_name = COALESCE(open_sessions.olt_name, EXCLUDED.olt_name),
          pon_port = COALESCE(open_sessions.pon_port, EXCLUDED.pon_port),
          upload_bytes = GREATEST(open_sessions.upload_bytes, EXCLUDED.upload_bytes),
          download_bytes = GREATEST(open_sessions.download_bytes, EXCLUDED.download_bytes)`;
      if (cl?.id) {
        await flushClientDailyBandwidth(tx, tenantId, cl.id, today, upNum, downNum, 1);
      }
      opened++;
    }

    if (cl) {
      await tx`UPDATE clients SET is_online = true, last_seen_at = ${now} WHERE id = ${cl.id}`;
    }
  }

  for (const row of existingRows) {
    const key = `${row.pppoe_username.toLowerCase()}|${row.assigned_ip}`;
    if (seenKeys.has(key)) continue;

    const cl = clientByName.get(row.pppoe_username.toLowerCase());
    let reason: LogoutReasonKey = "unknown";
    if (cl && isClientLineOff(cl)) {
      reason = "line_off";
    } else if (inferUserSideReasonFromLogs(pppLogs, row.pppoe_username)) {
      reason = "user_side";
    }
    await closeOpenSession(tx, tenantId, row, reason, now);
    closed++;
  }

  const [counts] = await tx<{ total: string; online: string }[]>`
    SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE is_online = true) AS online
    FROM clients
    WHERE tenant_id = ${tenantId} AND deleted_at IS NULL AND (router_id IS NULL OR router_id = ${routerId})`;
  const totalUsers = Number(counts?.total ?? 0);
  const onlineUsers = Number(counts?.online ?? 0);
  await tx`
    UPDATE routers
    SET total_users = ${totalUsers}, online_users = ${onlineUsers},
        offline_users = ${Math.max(0, totalUsers - onlineUsers)}
    WHERE id = ${routerId}`;

  return { ok: true, activeCount: actives.length, opened, closed };
}

export async function pollTenantRouters(
  tx: Tx,
  tenantId: string,
  kek: Buffer,
  now = new Date(),
  opts?: { respectSyncInterval?: boolean; reconcileSecrets?: boolean },
) {
  const respect = opts?.respectSyncInterval ?? false;
  const routers = await tx<{ id: string; auto_heal: boolean; has_synced_pkg: boolean }[]>`
    SELECT r.id, r.auto_heal,
           EXISTS (SELECT 1 FROM router_ppp_profiles rp WHERE rp.router_id = r.id AND rp.selected_for_sync = true AND rp.package_id IS NOT NULL) AS has_synced_pkg
    FROM routers r
    WHERE r.tenant_id = ${tenantId}
      AND (
        NOT ${respect}::boolean
        OR r.last_polled_at IS NULL
        OR ${now}::timestamptz - r.last_polled_at >= make_interval(mins => r.sync_interval_minutes)
      )`;
  const results = [];
  for (const r of routers) {
    results.push(await pollRouterActiveSessions(tx, tenantId, r.id, kek, now));
    if (opts?.reconcileSecrets && r.auto_heal && r.has_synced_pkg) {
      try {
        await syncRouterUsersLive(tx, tenantId, r.id, null, kek);
      } catch {
        // Already recorded on router row / router_sync_runs
      }
    }
  }
  return results;
}

/**
 * Staff-initiated Disconnect or Session Clear:
 * Removes active PPPoE session from MikroTik via API, closes open_sessions row,
 * writes session history + bandwidth aggregate, updates client, and logs Activity Log.
 * Never blocks or disables the client account.
 */
export async function disconnectClientSession(
  tx: Tx,
  tenantId: string,
  actorId: string,
  kek: Buffer,
  opts: { sessionId?: number; clientId?: string; mode: "disconnect" | "session_clear" },
): Promise<{ ok: true; closedCount: number }> {
  const rows = opts.sessionId
    ? await tx<OpenSessionRow[]>`
        SELECT id::text, router_id, client_id, pppoe_username, host(assigned_ip) AS assigned_ip, mac_address,
               router_session_id, started_at, last_seen_at, upload_bytes::text, download_bytes::text
        FROM open_sessions
        WHERE tenant_id = ${tenantId} AND id = ${opts.sessionId}`
    : await tx<OpenSessionRow[]>`
        SELECT id::text, router_id, client_id, pppoe_username, host(assigned_ip) AS assigned_ip, mac_address,
               router_session_id, started_at, last_seen_at, upload_bytes::text, download_bytes::text
        FROM open_sessions
        WHERE tenant_id = ${tenantId} AND client_id = ${opts.clientId!}`;

  const reason: LogoutReasonKey =
    opts.mode === "session_clear" ? "session_cleared_by_staff" : "disconnected_by_staff";
  const now = new Date();

  if (rows.length === 0 && opts.mode === "session_clear" && opts.clientId) {
    // Session already gone from DB; clear client online flag & log activity
    await tx`
      UPDATE clients
      SET is_online = false, last_logout_at = ${now}, last_terminate_cause = ${reason}
      WHERE id = ${opts.clientId} AND tenant_id = ${tenantId}`;
    await appendActivity(tx, tenantId, {
      actorId,
      action: "session.clear",
      entity: "client",
      entityId: opts.clientId,
      diff: { mode: opts.mode, closedCount: 0 },
    });
    return { ok: true, closedCount: 0 };
  }

  if (rows.length === 0) {
    throw new Error("active_session_not_found");
  }

  for (const row of rows) {
    try {
      const conn = await getRouterConnectOpts(tx, tenantId, row.router_id, kek);
      await withRouterOs(conn, async (api) => {
        const actives = await api.command(["/ppp/active/print", `?name=${row.pppoe_username}`]);
        for (const a of actives) {
          if (a[".id"] && (!row.assigned_ip || !a["address"] || a["address"] === row.assigned_ip)) {
            await api.command(["/ppp/active/remove", `=.id=${a[".id"]}`]);
          }
        }
      });
    } catch (e) {
      // For session_clear, if session/router is already gone we still clear the stored row
      if (opts.mode !== "session_clear") throw e;
    }

    await closeOpenSession(tx, tenantId, row, reason, now);
    await appendActivity(tx, tenantId, {
      actorId,
      action: opts.mode === "session_clear" ? "session.clear" : "session.disconnect",
      entity: "client",
      entityId: row.client_id ?? row.pppoe_username,
      diff: {
        pppoeUsername: row.pppoe_username,
        routerId: row.router_id,
        assignedIp: row.assigned_ip,
        reason,
      },
    });
  }

  return { ok: true, closedCount: rows.length };
}
