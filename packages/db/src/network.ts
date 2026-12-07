import { decrypt } from "@isp/crypto";
import {
  convertOpticalPower,
  detectOltVendorProfile,
  detectOnuVendorFromMac,
  diagnoseOltDownCause,
  isWeakOpticalSignal,
} from "@isp/domain";
import {
  raiseOrUpdateNetworkAlert,
  resolveNetworkAlertByDedup,
  resolveOltConnectivityAlert,
} from "./alerts.js";
import { appendActivity, enqueue } from "./ledger.js";
import { unwrapDekFromMaster } from "./seed-helpers.js";
import { probeOltStaged } from "./snmp.js";
import type { Tx } from "./tenant.js";

/* ───────── Module 4: MikroTik & Sync ───────── */

export interface SyncUserError {
  clientId: string;
  pppoeUsername: string;
  reasonKey: string;
}

export async function runRouterUserSync(
  tx: Tx,
  tenantId: string,
  routerId: string,
  actorId: string | null,
  routerUsers: { username: string; online: boolean; profile: string }[],
) {
  const [router] = await tx<{ id: string; auto_heal: boolean }[]>`
    SELECT id, auto_heal FROM routers WHERE id = ${routerId} AND tenant_id = ${tenantId}`;
  if (!router) throw new Error("router not found");

  const [run] = await tx<{ id: string }[]>`
    INSERT INTO router_sync_runs (tenant_id, router_id, kind, status)
    VALUES (${tenantId}, ${routerId}, 'users', 'running') RETURNING id`;

  const selectedProfiles = await tx<{ profile_name: string }[]>`
    SELECT profile_name FROM router_ppp_profiles
    WHERE router_id = ${routerId} AND selected_for_sync = true`;
  const profileSet = new Set(selectedProfiles.map((p) => p.profile_name));
  const routerProfileRows = await tx<{ profile_name: string }[]>`
    SELECT profile_name FROM router_ppp_profiles WHERE router_id = ${routerId}`;
  const existingOnRouter = new Set(routerProfileRows.map((p) => p.profile_name));

  // Fetch non-trashed clients for this tenant/router
  const billingClients = await tx<{
    id: string;
    pppoe_username: string;
    status: string;
    is_blocked: boolean;
    is_inactive: boolean;
    is_mac_user: boolean;
    mikrotik_profile: string;
  }[]>`
    SELECT c.id, c.pppoe_username, c.status, c.is_blocked, c.is_inactive, c.is_mac_user, p.mikrotik_profile
    FROM clients c
    JOIN packages p ON p.id = c.package_id
    WHERE c.tenant_id = ${tenantId}
      AND c.deleted_at IS NULL
      AND (c.router_id IS NULL OR c.router_id = ${routerId})`;

  const routerMap = new Map(routerUsers.map((u) => [u.username.toLowerCase(), u]));
  const billingSet = new Set(billingClients.map((c) => c.pppoe_username.toLowerCase()));

  // Record unauthorized logins (on router, not in billing)
  for (const ru of routerUsers) {
    if (!billingSet.has(ru.username.toLowerCase())) {
      await tx`
        INSERT INTO unauthorized_logins (tenant_id, router_id, pppoe_username)
        VALUES (${tenantId}, ${routerId}, ${ru.username})
        ON CONFLICT (router_id, pppoe_username) DO UPDATE SET detected_at = now(), resolved = false`;
    }
  }

  let onlineUsers = 0;
  let offlineUsers = 0;
  let restoredCount = 0;
  const errors: SyncUserError[] = [];

  for (const c of billingClients) {
    if (profileSet.size > 0 && !profileSet.has(c.mikrotik_profile)) continue;

    // Profile rule: software package's profile name must exist on router
    if (existingOnRouter.size > 0 && !existingOnRouter.has(c.mikrotik_profile)) {
      errors.push({ clientId: c.id, pppoeUsername: c.pppoe_username, reasonKey: "profile_missing_on_router" });
      continue;
    }

    const onRouter = routerMap.get(c.pppoe_username.toLowerCase());
    if (onRouter) {
      if (onRouter.online) onlineUsers++;
      else offlineUsers++;
      await tx`UPDATE clients SET is_online = ${onRouter.online} WHERE id = ${c.id}`;
    } else if (router.auto_heal && !c.is_blocked && !c.is_inactive && c.status !== "inactive") {
      // Auto-heal: recreate missing secret on router (Trash is excluded by deleted_at IS NULL)
      await enqueue(tx, tenantId, "net.recreate_secret", {
        routerId,
        clientId: c.id,
        pppoeUsername: c.pppoe_username,
        profile: c.mikrotik_profile,
      });
      restoredCount++;
      offlineUsers++;
      await appendActivity(tx, tenantId, {
        actorId,
        action: "router.auto_heal_restore",
        entity: "client",
        entityId: c.id,
        diff: { routerId, pppoeUsername: c.pppoe_username, profile: c.mikrotik_profile },
      });
    } else {
      offlineUsers++;
    }
  }

  const totalUsers = onlineUsers + offlineUsers;
  await tx`
    UPDATE router_sync_runs
    SET status = 'done', total_users = ${totalUsers}, online_users = ${onlineUsers},
        offline_users = ${offlineUsers}, restored_count = ${restoredCount},
        errors = ${tx.json(errors as unknown as never)}, finished_at = now()
    WHERE id = ${run!.id}`;

  await tx`
    UPDATE routers
    SET last_sync_at = now(), last_sync_status = 'done', last_sync_error = NULL,
        total_users = ${totalUsers}, online_users = ${onlineUsers}, offline_users = ${offlineUsers}
    WHERE id = ${routerId}`;

  return {
    runId: run!.id,
    status: "done" as const,
    totalUsers,
    onlineUsers,
    offlineUsers,
    restoredCount,
    errors,
  };
}

/* ───────── Module 5: OLT / ONU Sync & Rollup ───────── */

export interface RawOnuReading {
  ponPort: string;
  onuIndex: number;
  macAddress?: string | null;
  serialNumber?: string | null;
  vlan?: number | null;
  ipAddress?: string | null;
  status: "online" | "offline" | "los" | "dying_gasp";
  rawRxPower?: number | null;
  rawTxPower?: number | null;
  distanceMeters?: number | null;
}

export async function syncOltOnus(
  tx: Tx,
  tenantId: string,
  oltId: string,
  oltReachable: boolean,
  readings: RawOnuReading[],
) {
  const [olt] = await tx<{ id: string; name: string; host: string; sys_object_id: string | null }[]>`
    SELECT id, name, host, sys_object_id FROM olts WHERE id = ${oltId} AND tenant_id = ${tenantId}`;
  if (!olt) throw new Error("OLT not found");

  const profile = detectOltVendorProfile(olt.sys_object_id);
  if (!oltReachable) {
    // Never wipe existing ONUs when OLT is unreachable; record olt_down alert cleanly
    await tx`UPDATE olts SET status = 'offline', last_sync_at = now(), last_sync_status = 'failed' WHERE id = ${oltId}`;
    await tx`
      INSERT INTO olt_alerts (tenant_id, olt_id, alert_type, message_key, details)
      VALUES (${tenantId}, ${oltId}, 'olt_down', 'olt_pop_down', '{}'::jsonb)`;
    await raiseOrUpdateNetworkAlert(tx, {
      tenantId,
      category: "olt",
      alertType: "olt_down",
      severity: "critical",
      dedupKey: `olt:${oltId}:connectivity`,
      oltId,
      deviceName: olt.name,
      deviceIp: olt.host,
      reasonKey: "olt_pop_down",
      reasonText: "OLT unreachable / POP down",
      details: {},
    });
    return { brand: profile.brand, synced: 0, found: 0, newCount: 0, goneCount: 0, syncedAt: new Date().toISOString(), diagnosis: "olt_pop_down" };
  }

  await resolveOltConnectivityAlert(tx, tenantId, oltId);

  const prevOnus = await tx<{ id: string; pon_port: string; onu_index: number }[]>`
    SELECT id, pon_port, onu_index FROM olt_onus WHERE olt_id = ${oltId}`;
  const prevKeys = new Set(prevOnus.map((u) => `${u.pon_port}|${u.onu_index}`));
  const nextKeys = new Set(readings.map((r) => `${r.ponPort}|${r.onuIndex}`));
  let newCount = 0;
  for (const k of nextKeys) {
    if (!prevKeys.has(k)) newCount++;
  }
  let goneCount = 0;
  for (const k of prevKeys) {
    if (readings.length > 0 && !nextKeys.has(k)) goneCount++;
  }

  // Group by PON port for fiber-cut correlation
  const ponGroups = new Map<string, RawOnuReading[]>();
  for (const r of readings) {
    const arr = ponGroups.get(r.ponPort) ?? [];
    arr.push(r);
    ponGroups.set(r.ponPort, arr);
  }

  const clientsWithMac = await tx<{ id: string; mac_address: string | null }[]>`
    SELECT id, mac_address FROM clients WHERE tenant_id = ${tenantId} AND deleted_at IS NULL AND mac_address IS NOT NULL`;
  const macToClient = new Map(
    clientsWithMac
      .filter((c) => c.mac_address)
      .map((c) => [c.mac_address!.replace(/[^0-9a-fA-F]/g, "").toLowerCase(), c.id]),
  );

  let synced = 0;
  const alertedFiberPons = new Set<string>();
  for (const r of readings) {
    const rx = convertOpticalPower(r.rawRxPower, profile);
    const txPwr = convertOpticalPower(r.rawTxPower, profile);
    const weak = isWeakOpticalSignal(r.status, rx);
    const vendor = detectOnuVendorFromMac(r.macAddress ?? r.serialNumber);

    const ponList = ponGroups.get(r.ponPort) ?? [];
    const offlineNoGasp = ponList.filter((x) => x.status === "offline" || x.status === "los");
    const distances = offlineNoGasp.map((x) => x.distanceMeters).filter((d): d is number => typeof d === "number");
    const nearestDist = distances.length ? Math.min(...distances) : null;

    const diag =
      r.status === "online"
        ? null
        : diagnoseOltDownCause({
            oltReachable: true,
            onuStatus: r.status,
            totalOnusOnPon: ponList.length,
            offlineNoDyingGaspOnPon: offlineNoGasp.length,
            nearestOfflineDistanceMeters: nearestDist,
          });

    const normMac = r.macAddress ? r.macAddress.replace(/[^0-9a-fA-F]/g, "").toLowerCase() : "";
    const autoClientId = normMac ? (macToClient.get(normMac) ?? null) : null;

    const [onu] = await tx<{ id: string; client_id: string | null }[]>`
      INSERT INTO olt_onus (
        tenant_id, olt_id, pon_port, onu_index, mac_address, serial_number, vendor, vlan, ip_address,
        status, rx_power_dbm, tx_power_dbm, weak_signal, distance_meters,
        last_down_cause, client_id, last_seen_at, updated_at
      )
      VALUES (
        ${tenantId}, ${oltId}, ${r.ponPort}, ${r.onuIndex}, ${r.macAddress ?? null}, ${r.serialNumber ?? null},
        ${vendor}, ${r.vlan ?? null}, ${r.ipAddress ?? null},
        ${r.status}, ${rx}, ${txPwr}, ${weak}, ${r.distanceMeters ?? null},
        ${diag ? diag.causeKey : null}, ${autoClientId}, ${r.status === "online" ? new Date() : null}, now()
      )
      ON CONFLICT (olt_id, pon_port, onu_index) DO UPDATE SET
        mac_address = COALESCE(EXCLUDED.mac_address, olt_onus.mac_address),
        serial_number = COALESCE(EXCLUDED.serial_number, olt_onus.serial_number),
        vendor = CASE WHEN EXCLUDED.vendor <> 'Unknown' THEN EXCLUDED.vendor ELSE COALESCE(olt_onus.vendor, EXCLUDED.vendor) END,
        vlan = COALESCE(EXCLUDED.vlan, olt_onus.vlan),
        ip_address = COALESCE(EXCLUDED.ip_address, olt_onus.ip_address),
        client_id = COALESCE(olt_onus.client_id, EXCLUDED.client_id),
        status = EXCLUDED.status,
        rx_power_dbm = EXCLUDED.rx_power_dbm,
        tx_power_dbm = EXCLUDED.tx_power_dbm,
        weak_signal = EXCLUDED.weak_signal,
        distance_meters = COALESCE(EXCLUDED.distance_meters, olt_onus.distance_meters),
        last_down_cause = EXCLUDED.last_down_cause,
        last_seen_at = COALESCE(EXCLUDED.last_seen_at, olt_onus.last_seen_at),
        updated_at = now()
      RETURNING id, client_id`;

    const onuLabel = r.serialNumber ?? r.macAddress ?? `ONU-${r.onuIndex}`;
    const linkedClientId = onu!.client_id ?? autoClientId;

    if (rx !== null) {
      const [histAvg] = await tx<{ avg_rx: number | null }[]>`
        SELECT AVG(rx_power_dbm) AS avg_rx
        FROM olt_optical_history
        WHERE onu_id = ${onu!.id} AND rx_power_dbm IS NOT NULL AND recorded_at >= now() - interval '7 days'`;
      const avg7d = histAvg?.avg_rx !== null && histAvg?.avg_rx !== undefined ? Math.round(Number(histAvg.avg_rx) * 100) / 100 : null;
      const dropDb = avg7d !== null ? Math.round((avg7d - rx) * 100) / 100 : null;
      const watchlist = (dropDb !== null && dropDb >= 3) || (r.status === "online" && rx < -25);
      await tx`UPDATE olt_onus SET watchlist = ${watchlist} WHERE id = ${onu!.id}`;

      if (dropDb !== null && dropDb >= 3) {
        await tx`
          INSERT INTO olt_alerts (tenant_id, olt_id, onu_id, alert_type, message_key, details)
          VALUES (${tenantId}, ${oltId}, ${onu!.id}, 'power_drop_3db', 'onu_power_drop_3db', ${tx.json({ avg7d, currentRx: rx, dropDb } as unknown as never)})`;
        await raiseOrUpdateNetworkAlert(tx, {
          tenantId,
          category: "olt",
          alertType: "power_drop_3db",
          severity: "warning",
          dedupKey: `onu:${onu!.id}:degradation`,
          oltId,
          onuId: onu!.id,
          clientId: linkedClientId,
          deviceName: olt.name,
          deviceIp: olt.host,
          ponPort: r.ponPort,
          onuLabel,
          reasonKey: "onu_power_drop_3db",
          reasonText: `Optical signal dropped by ${dropDb} dB over 7 days`,
          details: { avg7d, currentRx: rx, dropDb, watchlist: true },
        });
      } else if (r.status === "online" && rx < -25 && rx >= -27) {
        await tx`
          INSERT INTO olt_alerts (tenant_id, olt_id, onu_id, alert_type, message_key, details)
          VALUES (${tenantId}, ${oltId}, ${onu!.id}, 'below_minus_25', 'onu_below_minus_25', ${tx.json({ rxPowerDbm: rx } as unknown as never)})`;
        await raiseOrUpdateNetworkAlert(tx, {
          tenantId,
          category: "olt",
          alertType: "below_minus_25",
          severity: "warning",
          dedupKey: `onu:${onu!.id}:degradation`,
          oltId,
          onuId: onu!.id,
          clientId: linkedClientId,
          deviceName: olt.name,
          deviceIp: olt.host,
          ponPort: r.ponPort,
          onuLabel,
          reasonKey: "onu_below_minus_25",
          reasonText: `Optical signal trending below -25 dBm (${rx} dBm)`,
          details: { rxPowerDbm: rx, watchlist: true },
        });
      } else if (r.status === "online" && rx >= -25 && (dropDb === null || dropDb < 3)) {
        await resolveNetworkAlertByDedup(tx, tenantId, `onu:${onu!.id}:degradation`);
      }
    }

    if (rx !== null || txPwr !== null) {
      await tx`
        INSERT INTO olt_optical_history (tenant_id, onu_id, granularity, rx_power_dbm, tx_power_dbm)
        VALUES (${tenantId}, ${onu!.id}, 'raw', ${rx}, ${txPwr})`;
    }
    if (weak && rx !== null) {
      const weakSeverity = rx < -30 ? "critical" : "warning";
      await tx`
        INSERT INTO olt_alerts (tenant_id, olt_id, onu_id, alert_type, message_key, details)
        VALUES (${tenantId}, ${oltId}, ${onu!.id}, 'weak_signal', 'onu_weak_signal', ${tx.json({ rxPowerDbm: rx } as unknown as never)})`;
      await raiseOrUpdateNetworkAlert(tx, {
        tenantId,
        category: "olt",
        alertType: "weak_signal",
        severity: weakSeverity,
        dedupKey: `onu:${onu!.id}:weak_signal`,
        oltId,
        onuId: onu!.id,
        clientId: linkedClientId,
        deviceName: olt.name,
        deviceIp: olt.host,
        ponPort: r.ponPort,
        onuLabel,
        reasonKey: rx < -30 ? "onu_weak_signal_critical" : "onu_weak_signal",
        reasonText: rx < -30 ? `Critical weak optical signal (${rx} dBm)` : `Weak optical signal (${rx} dBm)`,
        details: { rxPowerDbm: rx },
      });
    } else if (r.status === "online" && rx !== null && rx >= -27) {
      await resolveNetworkAlertByDedup(tx, tenantId, `onu:${onu!.id}:weak_signal`);
    }

    if (r.status === "dying_gasp") {
      await raiseOrUpdateNetworkAlert(tx, {
        tenantId,
        category: "olt",
        alertType: "power_off",
        severity: "warning",
        dedupKey: `onu:${onu!.id}:power_off`,
        oltId,
        onuId: onu!.id,
        clientId: linkedClientId,
        deviceName: olt.name,
        deviceIp: olt.host,
        ponPort: r.ponPort,
        onuLabel,
        reasonKey: "onu_power_off",
        reasonText: "ONU reported dying-gasp power off",
        details: { ponPort: r.ponPort },
      });
    } else if (r.status === "online") {
      await resolveNetworkAlertByDedup(tx, tenantId, `onu:${onu!.id}:power_off`);
    }

    if (diag?.causeKey === "fiber_cut" && !alertedFiberPons.has(r.ponPort)) {
      alertedFiberPons.add(r.ponPort);
      await tx`
        INSERT INTO olt_alerts (tenant_id, olt_id, onu_id, alert_type, message_key, details)
        VALUES (${tenantId}, ${oltId}, ${onu!.id}, 'fiber_cut', 'pon_fiber_cut', ${tx.json({ ponPort: r.ponPort, offlineCount: offlineNoGasp.length, totalOnPon: ponList.length, cutLocationHintMeters: diag.cutLocationHintMeters ?? null } as unknown as never)})`;
      await raiseOrUpdateNetworkAlert(tx, {
        tenantId,
        category: "olt",
        alertType: "fiber_cut",
        severity: "critical",
        dedupKey: `pon:${oltId}:${r.ponPort}:fiber_cut`,
        oltId,
        onuId: null,
        clientId: null,
        deviceName: olt.name,
        deviceIp: olt.host,
        ponPort: r.ponPort,
        onuLabel: `${offlineNoGasp.length} / ${ponList.length} ONUs`,
        reasonKey: "pon_fiber_cut",
        reasonText: `Fiber cut on ${r.ponPort}: ${offlineNoGasp.length} of ${ponList.length} ONUs offline`,
        details: {
          ponPort: r.ponPort,
          offlineCount: offlineNoGasp.length,
          totalOnPon: ponList.length,
          cutLocationHintMeters: diag.cutLocationHintMeters ?? null,
        },
      });
    }
    synced++;
  }

  for (const ponPort of ponGroups.keys()) {
    if (!alertedFiberPons.has(ponPort)) {
      await resolveNetworkAlertByDedup(tx, tenantId, `pon:${oltId}:${ponPort}:fiber_cut`);
    }
  }

  await tx`
    UPDATE olts
    SET status = 'online', brand = ${profile.brand}, pon_type = ${profile.ponType},
        consecutive_auth_failures = 0, last_sync_at = now(), last_sync_status = 'done', last_sync_error = NULL
    WHERE id = ${oltId}`;
  return { brand: profile.brand, synced, found: readings.length, newCount, goneCount, syncedAt: new Date().toISOString() };
}

/** Rollup raw optical history > 7 days into hourly averages, and purge hourly > 30 days. */
export async function rollupOpticalHistory(tx: Tx, tenantId: string) {
  await tx`
    INSERT INTO olt_optical_history (tenant_id, onu_id, granularity, rx_power_dbm, tx_power_dbm, recorded_at)
    SELECT tenant_id, onu_id, 'hourly', AVG(rx_power_dbm), AVG(tx_power_dbm), date_trunc('hour', recorded_at)
    FROM olt_optical_history
    WHERE tenant_id = ${tenantId} AND granularity = 'raw' AND recorded_at < now() - interval '7 days'
    GROUP BY tenant_id, onu_id, date_trunc('hour', recorded_at)`;
  await tx`
    DELETE FROM olt_optical_history
    WHERE tenant_id = ${tenantId} AND granularity = 'raw' AND recorded_at < now() - interval '7 days'`;
  await tx`
    DELETE FROM olt_optical_history
    WHERE tenant_id = ${tenantId} AND granularity = 'hourly' AND recorded_at < now() - interval '30 days'`;
}

/**
 * Scheduled OLT poll: skips OLTs locked by repeated credential failures (consecutive_auth_failures >= 1),
 * preserves existing ONUs if unreachable, and raises OLT-down / login-failed alerts.
 */
export async function pollTenantOlts(tx: Tx, tenantId: string, kek: Buffer) {
  const olts = await tx<{
    id: string;
    name: string;
    host: string;
    snmp_port: number;
    connection_method: "auto" | "snmp" | "telnet";
    username: string | null;
    snmp_community_enc: Buffer | null;
    password_enc: Buffer | null;
  }[]>`
    SELECT id, name, host, snmp_port, connection_method, username, snmp_community_enc, password_enc
    FROM olts
    WHERE tenant_id = ${tenantId} AND consecutive_auth_failures = 0`;
  if (olts.length === 0) return [];
  const dek = await unwrapDekFromMaster(tx, tenantId, kek);
  const results = [];
  for (const o of olts) {
    const community = o.snmp_community_enc ? decrypt(o.snmp_community_enc, dek).toString("utf8") : "public";
    const password = o.password_enc ? decrypt(o.password_enc, dek).toString("utf8") : undefined;
    const probe = await probeOltStaged({
      host: o.host,
      port: o.snmp_port,
      method: o.connection_method ?? "auto",
      username: o.username ?? undefined,
      password,
      community,
      timeoutMs: 2500,
    });
    if (probe.ok) {
      await tx`
        UPDATE olts
        SET status = 'online', sys_object_id = COALESCE(${probe.sysObjectId}, sys_object_id),
            sys_descr = COALESCE(${probe.sysDescr}, sys_descr),
            brand = ${probe.brand}, pon_type = ${probe.ponType},
            consecutive_auth_failures = 0, last_sync_at = now(), last_sync_status = 'done', last_sync_error = NULL
        WHERE id = ${o.id}`;
      await resolveOltConnectivityAlert(tx, tenantId, o.id);
      results.push({ id: o.id, ok: true });
    } else if (probe.reasonKey === "bad_credentials") {
      await tx`
        UPDATE olts
        SET status = 'failed', consecutive_auth_failures = consecutive_auth_failures + 1,
            last_sync_at = now(), last_sync_status = 'failed', last_sync_error = ${probe.detail ?? "Login failed"}
        WHERE id = ${o.id}`;
      await tx`
        INSERT INTO olt_alerts (tenant_id, olt_id, alert_type, message_key, details)
        VALUES (${tenantId}, ${o.id}, 'login_failed', 'olt_login_failed', ${tx.json({ error: probe.detail } as unknown as never)})`;
      await raiseOrUpdateNetworkAlert(tx, {
        tenantId,
        category: "olt",
        alertType: "login_failed",
        severity: "critical",
        dedupKey: `olt:${o.id}:connectivity`,
        oltId: o.id,
        deviceName: o.name,
        deviceIp: o.host,
        reasonKey: "olt_login_failed",
        reasonText: probe.detail ?? "OLT login failed (invalid credentials or SNMP community)",
        details: { error: probe.detail ?? "Login failed" },
      });
      results.push({ id: o.id, ok: false, reasonKey: "bad_credentials" });
    } else {
      await tx`
        UPDATE olts
        SET status = 'offline', last_sync_at = now(), last_sync_status = 'failed', last_sync_error = ${probe.detail ?? "Unreachable"}
        WHERE id = ${o.id}`;
      await tx`
        INSERT INTO olt_alerts (tenant_id, olt_id, alert_type, message_key, details)
        VALUES (${tenantId}, ${o.id}, 'olt_down', 'olt_pop_down', '{}'::jsonb)`;
      await raiseOrUpdateNetworkAlert(tx, {
        tenantId,
        category: "olt",
        alertType: "olt_down",
        severity: "critical",
        dedupKey: `olt:${o.id}:connectivity`,
        oltId: o.id,
        deviceName: o.name,
        deviceIp: o.host,
        reasonKey: "olt_pop_down",
        reasonText: probe.detail ?? "OLT unreachable / POP down",
        details: { error: probe.detail ?? "Unreachable" },
      });
      results.push({ id: o.id, ok: false, reasonKey: "unreachable" });
    }
  }
  return results;
}

/* ───────── Module 7: IP Log Server ───────── */

export async function archiveOldIpLogs(tx: Tx, tenantId: string, olderThanDays = 90) {
  const moved = await tx`
    WITH moved AS (
      DELETE FROM ip_sessions
      WHERE tenant_id = ${tenantId} AND ended_at IS NOT NULL AND ended_at < now() - make_interval(days => ${olderThanDays})
      RETURNING id, tenant_id, router_id, client_id, pppoe_username, assigned_ip, mac_address,
                started_at, ended_at, terminate_cause, last_seen_at, upload_bytes, download_bytes,
                public_ip, public_ip_mode, router_name, olt_id, olt_name, pon_port
    )
    INSERT INTO ip_sessions_archive (
      id, tenant_id, router_id, client_id, pppoe_username, assigned_ip, mac_address,
      started_at, ended_at, terminate_cause, last_seen_at, upload_bytes, download_bytes,
      public_ip, public_ip_mode, router_name, olt_id, olt_name, pon_port
    )
    SELECT id, tenant_id, router_id, client_id, pppoe_username, assigned_ip, mac_address,
           started_at, ended_at, terminate_cause, last_seen_at, upload_bytes, download_bytes,
           public_ip, public_ip_mode, router_name, olt_id, olt_name, pon_port
    FROM moved`;
  if (moved.count > 0) {
    await appendActivity(tx, tenantId, {
      actorId: null,
      action: "iplog.archived",
      entity: "ip_log",
      diff: { movedCount: moved.count, olderThanDays },
    });
  }
  return moved.count;
}
