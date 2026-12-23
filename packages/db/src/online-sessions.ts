import { decrypt } from "@isp/crypto";
import { dhakaToday, lookupBangladeshMacVendor, normalizeMac } from "@isp/domain";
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
  let dhcpLeases: Record<string, string>[] = [];
  let pppIfaces: Record<string, string>[] = [];
  const clients = await tx<{
    id: string;
    name: string;
    pppoe_username: string | null;
    status: string;
    is_blocked: boolean;
    is_inactive: boolean;
    mac_address: string | null;
    mac_bound: boolean;
    mac_bind_mode: string;
    is_mac_user: boolean;
    router_id: string | null;
  }[]>`
    SELECT id, name, pppoe_username, status, is_blocked, is_inactive, mac_address, mac_bound, mac_bind_mode,
           COALESCE(is_mac_user, false) AS is_mac_user, router_id
    FROM clients
    WHERE tenant_id = ${tenantId} AND deleted_at IS NULL`;
  const clientByName = new Map(
    clients.filter((c) => Boolean(c.pppoe_username)).map((c) => [c.pppoe_username!.toLowerCase(), c]),
  );

  let cpuLoad: number | null = null;
  let memUsedBytes: number | null = null;
  let memTotalBytes: number | null = null;
  let wanLatencyMs: number | null = null;
  let wanLossPct: number | null = null;
  let wanJitterMs: number | null = null;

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
      let leases: Record<string, string>[] = [];
      try {
        leases = await api.command(["/ip/dhcp-server/lease/print"]);
      } catch {
        leases = [];
      }
      let ifaces: Record<string, string>[] = [];
      try {
        ifaces = await api.command(["/interface/print", "?type=pppoe-in"]);
      } catch {
        ifaces = [];
      }
      // Best-effort §6.3 CPU/RAM & §6.4 WAN ping telemetry
      try {
        const sysRes = await api.command(["/system/resource/print"]);
        if (sysRes[0]) {
          const c = Number(sysRes[0]["cpu-load"]);
          const free = Number(sysRes[0]["free-memory"]);
          const total = Number(sysRes[0]["total-memory"]);
          if (Number.isFinite(c)) cpuLoad = Math.round(c);
          if (Number.isFinite(total) && total > 0) {
            memTotalBytes = Math.round(total);
            if (Number.isFinite(free)) memUsedBytes = Math.max(0, Math.round(total - free));
          }
        }
      } catch { /* ignore unsupported routers */ }
      try {
        const [rCfg] = await tx<{ wan_ping_target: string | null }[]>`
          SELECT wan_ping_target FROM routers WHERE id = ${routerId}`;
        const pingTarget = rCfg?.wan_ping_target || "8.8.8.8";
        const pingRows = await api.command(["/ping", `=address=${pingTarget}`, "=count=3"]);
        if (pingRows.length > 0) {
          const times = pingRows
            .map((p) => {
              const raw = (p["time"] ?? "").replace(/ms$/i, "").trim();
              const num = Number(raw);
              return Number.isFinite(num) ? num : null;
            })
            .filter((v): v is number => v !== null);
          const sent = pingRows.length;
          const received = times.length;
          wanLossPct = Math.round(((sent - received) / sent) * 10000) / 100;
          if (times.length > 0) {
            wanLatencyMs = Math.round((times.reduce((s, x) => s + x, 0) / times.length) * 100) / 100;
            const minT = Math.min(...times);
            const maxT = Math.max(...times);
            wanJitterMs = Math.round((maxT - minT) * 100) / 100;
          }
        }
      } catch { /* ignore if ping restricted */ }
      return { list: list.filter((a) => !kickIds.includes(a[".id"] ?? "")), logs, leases, ifaces };
    });
    actives = res.list;
    pppLogs = res.logs;
    dhcpLeases = res.leases;
    pppIfaces = res.ifaces;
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
        status = 'connected', last_seen = ${now},
        cpu_load = COALESCE(${cpuLoad}, cpu_load),
        memory_used_bytes = COALESCE(${memUsedBytes}, memory_used_bytes),
        memory_total_bytes = COALESCE(${memTotalBytes}, memory_total_bytes),
        wan_latency_ms = COALESCE(${wanLatencyMs}, wan_latency_ms),
        wan_loss_percent = COALESCE(${wanLossPct}, wan_loss_percent),
        wan_jitter_ms = COALESCE(${wanJitterMs}, wan_jitter_ms),
        resource_updated_at = CASE WHEN ${cpuLoad !== null || wanLatencyMs !== null} THEN ${now} ELSE resource_updated_at END
    WHERE id = ${routerId}`;
  if (cpuLoad !== null || memTotalBytes !== null || wanLatencyMs !== null || wanLossPct !== null) {
    await tx`
      INSERT INTO router_health_samples (
        tenant_id, router_id, cpu_load, memory_used_bytes, memory_total_bytes, latency_ms, packet_loss_pct, jitter_ms, sampled_at
      )
      VALUES (
        ${tenantId}, ${routerId}, ${cpuLoad}, ${memUsedBytes}, ${memTotalBytes}, ${wanLatencyMs}, ${wanLossPct}, ${wanJitterMs}, ${now}
      )`;
    const [mp] = await tx<{ alert_thresholds: Record<string, number> | null }[]>`
      SELECT alert_thresholds FROM merchant_profiles WHERE tenant_id = ${tenantId} LIMIT 1`;
    const thr = mp?.alert_thresholds ?? {};
    const cpuLim = Number(thr["cpu_pct"] ?? 85);
    const ramLim = Number(thr["ram_pct"] ?? 90);
    const lossLim = Number(thr["wan_loss_pct"] ?? 20);
    if (cpuLoad !== null && cpuLoad > cpuLim) {
      await raiseOrUpdateNetworkAlert(tx, {
        tenantId, category: "mikrotik", alertType: "router_cpu_high", severity: "warning",
        dedupKey: `router:${routerId}:cpu`, routerId, deviceName: routerMeta.name, deviceIp: routerMeta.host,
        reasonKey: "router_cpu_high", reasonText: `Router CPU high (${cpuLoad}% > ${cpuLim}%)`, details: { cpuLoad, threshold: cpuLim },
      });
    }
    if (memUsedBytes !== null && memTotalBytes && (memUsedBytes / memTotalBytes) * 100 > ramLim) {
      const ramPct = Math.round((memUsedBytes / memTotalBytes) * 100);
      await raiseOrUpdateNetworkAlert(tx, {
        tenantId, category: "mikrotik", alertType: "router_ram_high", severity: "warning",
        dedupKey: `router:${routerId}:ram`, routerId, deviceName: routerMeta.name, deviceIp: routerMeta.host,
        reasonKey: "router_ram_high", reasonText: `Router RAM high (${ramPct}% > ${ramLim}%)`, details: { ramPct, threshold: ramLim },
      });
    }
    if (wanLossPct !== null && wanLossPct > lossLim) {
      await raiseOrUpdateNetworkAlert(tx, {
        tenantId, category: "mikrotik", alertType: "wan_packet_loss", severity: "warning",
        dedupKey: `router:${routerId}:wan_loss`, routerId, deviceName: routerMeta.name, deviceIp: routerMeta.host,
        reasonKey: "wan_packet_loss", reasonText: `WAN packet loss ${wanLossPct}% (> ${lossLim}%)`, details: { wanLossPct, wanLatencyMs },
      });
    }
  }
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

  const ifaceByUname = new Map<string, { rx: string; tx: string }>();
  for (const inf of pppIfaces) {
    const rawName = (inf["name"] ?? "").trim();
    const m = rawName.match(/^<pppoe-(.+)>$/i);
    const unameKey = (m ? m[1]! : rawName).toLowerCase();
    const rx = (inf["rx-byte"] ?? "0").replace(/[^\d]/g, "") || "0";
    const txB = (inf["tx-byte"] ?? "0").replace(/[^\d]/g, "") || "0";
    if (unameKey) ifaceByUname.set(unameKey, { rx, tx: txB });
  }

  for (const a of actives) {
    const uname = (a["name"] ?? "").trim();
    const ip = (a["address"] ?? "").trim();
    if (!uname || !ip) continue;
    const key = `${uname.toLowerCase()}|${ip}`;
    seenKeys.add(key);

    const cl = clientByName.get(uname.toLowerCase());
    const mac = a["caller-id"] ?? null;
    const routerSessionId = a[".id"] ?? null;
    const infCounters = ifaceByUname.get(uname.toLowerCase());
    let upBytesStr = parseExactBytes(a, ["bytes-in", "rx-byte", "upload-bytes"]);
    let downBytesStr = parseExactBytes(a, ["bytes-out", "tx-byte", "download-bytes"]);
    if (upBytesStr === "0" && infCounters?.rx) upBytesStr = infCounters.rx;
    if (downBytesStr === "0" && infCounters?.tx) downBytesStr = infCounters.tx;
    const upNum = Number(upBytesStr);
    const downNum = Number(downBytesStr);

    const prev = existingByKey.get(key);
    if (prev) {
      const prevSyncedUp = Number(prev.synced_upload_bytes ?? 0);
      const prevSyncedDown = Number(prev.synced_download_bytes ?? 0);
      const sessionChanged = Boolean(prev.router_session_id && routerSessionId && prev.router_session_id !== routerSessionId);
      const resetUp = sessionChanged || upNum < prevSyncedUp;
      const resetDown = sessionChanged || downNum < prevSyncedDown;
      const deltaUp = resetUp ? upNum : Math.max(0, upNum - prevSyncedUp);
      const deltaDown = resetDown ? downNum : Math.max(0, downNum - prevSyncedDown);
      const elapsedSec = (now.getTime() - new Date(prev.last_seen_at).getTime()) / 1000;
      const txBps = elapsedSec >= 1 ? Math.round((deltaUp * 8) / elapsedSec) : null;
      const rxBps = elapsedSec >= 1 ? Math.round((deltaDown * 8) / elapsedSec) : null;

      await tx`
        UPDATE open_sessions
        SET last_seen_at = ${now},
            client_id = COALESCE(${cl?.id ?? null}, client_id),
            mac_address = COALESCE(${mac}, mac_address),
            router_session_id = COALESCE(${routerSessionId}, router_session_id),
            upload_bytes = CASE WHEN ${resetUp} THEN upload_bytes + ${deltaUp} ELSE GREATEST(upload_bytes, ${upBytesStr}::bigint) END,
            download_bytes = CASE WHEN ${resetDown} THEN download_bytes + ${deltaDown} ELSE GREATEST(download_bytes, ${downBytesStr}::bigint) END,
            synced_upload_bytes = ${upNum},
            synced_download_bytes = ${downNum},
            rx_bps = COALESCE(${rxBps}, rx_bps),
            tx_bps = COALESCE(${txBps}, tx_bps)
        WHERE id = ${prev.id}`;
      if (cl?.id) {
        await flushClientDailyBandwidth(tx, tenantId, cl.id, today, deltaUp, deltaDown, resetUp || resetDown ? 1 : 0);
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
      const normMac = normalizeMac(mac);
      const macVendor = normMac ? lookupBangladeshMacVendor(normMac) : null;
      await tx`
        UPDATE clients
        SET is_online = true,
            last_seen_at = ${now},
            last_caller_id_mac = COALESCE(${normMac}, last_caller_id_mac),
            router_mac_vendor = COALESCE(${macVendor}, router_mac_vendor)
        WHERE id = ${cl.id}`;
      const boundNorm = normalizeMac(cl.mac_address);
      if (cl.mac_bound && boundNorm && normMac && normMac !== boundNorm && cl.mac_bind_mode === "warn") {
        await raiseOrUpdateNetworkAlert(tx, {
          tenantId,
          category: "security",
          alertType: "mac_mismatch",
          severity: "warning",
          dedupKey: `client:${cl.id}:mac_mismatch`,
          routerId,
          clientId: cl.id,
          deviceName: cl.name,
          deviceIp: ip,
          reasonKey: "mac_mismatch",
          reasonText: `Login from another router MAC (${normMac}, bound ${boundNorm})`,
          details: { clientId: cl.id, pppoeUsername: cl.pppoe_username, seenMac: normMac, boundMac: boundNorm, vendor: macVendor },
        });
      }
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

  // Update MAC client online status from live DHCP Server leases on this router
  const boundMacs = new Set<string>();
  for (const l of dhcpLeases) {
    const st = (l["status"] ?? "").toLowerCase();
    const disabled = (l["disabled"] ?? "false").toLowerCase() === "true";
    if (st === "bound" && !disabled) {
      const m = normalizeMac(l["mac-address"]);
      if (m) boundMacs.add(m);
    }
  }
  for (const mc of clients) {
    if (!mc.is_mac_user || mc.router_id !== routerId) continue;
    const norm = normalizeMac(mc.mac_address);
    const online = Boolean(norm && boundMacs.has(norm));
    await tx`
      UPDATE clients
      SET is_online = ${online},
          last_seen_at = CASE WHEN ${online} THEN ${now} ELSE last_seen_at END
      WHERE id = ${mc.id}`;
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
        -- A router that was down is tried again soon, so a short outage does not show as "Failed" for the whole interval.
        OR (r.poll_reachable IS FALSE AND ${now}::timestamptz - r.last_polled_at >= interval '2 minutes')
      )`;
  const results = [];
  for (const r of routers) {
    const polled = await pollRouterActiveSessions(tx, tenantId, r.id, kek, now);
    results.push(polled);
    if (polled.ok && opts?.reconcileSecrets && r.auto_heal && r.has_synced_pkg) {
      try {
        await syncRouterUsersLive(tx, tenantId, r.id, null, kek, { importNew: false });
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

/**
 * Sample live traffic directly from MikroTik `/interface/monitor-traffic` + `/interface/print`
 * for an active client session and persist into `open_sessions` so SSE live-stream has real bps & bytes.
 */
export async function sampleClientLiveTraffic(
  tx: Tx,
  tenantId: string,
  clientId: string,
  kek: Buffer,
): Promise<void> {
  const rows = await tx<{
    id: string;
    router_id: string;
    pppoe_username: string;
    upload_bytes: string;
    download_bytes: string;
  }[]>`
    SELECT os.id::text, os.router_id, os.pppoe_username,
           os.upload_bytes::text, os.download_bytes::text
    FROM open_sessions os
    JOIN routers r ON r.id = os.router_id
    WHERE os.tenant_id = ${tenantId}
      AND os.client_id = ${clientId}::uuid
      AND r.poll_reachable IS DISTINCT FROM FALSE`;
  if (rows.length === 0) return;

  for (const row of rows) {
    try {
      const conn = await getRouterConnectOpts(tx, tenantId, row.router_id, kek);
      const ifaceName = `<pppoe-${row.pppoe_username}>`;
      const sample = await withRouterOs(conn, async (api) => {
        const mon = await api.command(["/interface/monitor-traffic", `=interface=${ifaceName}`, "=once="]).catch(() => []);
        const inf = await api.command(["/interface/print", `?name=${ifaceName}`]).catch(() => []);
        return { mon: mon[0] ?? null, inf: inf[0] ?? null };
      });
      const txBps = sample.mon ? Math.round(Number(sample.mon["rx-bits-per-second"] ?? 0)) : null;
      const rxBps = sample.mon ? Math.round(Number(sample.mon["tx-bits-per-second"] ?? 0)) : null;
      const upBytesStr = sample.inf ? ((sample.inf["rx-byte"] ?? "0").replace(/[^\d]/g, "") || "0") : null;
      const downBytesStr = sample.inf ? ((sample.inf["tx-byte"] ?? "0").replace(/[^\d]/g, "") || "0") : null;

      await tx`
        UPDATE open_sessions
        SET last_seen_at = now(),
            rx_bps = COALESCE(${rxBps !== null && Number.isFinite(rxBps) ? rxBps : null}::bigint, rx_bps),
            tx_bps = COALESCE(${txBps !== null && Number.isFinite(txBps) ? txBps : null}::bigint, tx_bps),
            upload_bytes = CASE WHEN ${upBytesStr !== null} THEN GREATEST(upload_bytes, ${upBytesStr ?? "0"}::bigint) ELSE upload_bytes END,
            download_bytes = CASE WHEN ${downBytesStr !== null} THEN GREATEST(download_bytes, ${downBytesStr ?? "0"}::bigint) ELSE download_bytes END
        WHERE id = ${row.id}::bigint`;
    } catch {
      // Ignore transient router poll errors during SSE stream
    }
  }
}
