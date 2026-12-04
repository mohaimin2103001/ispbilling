import {
  convertOpticalPower,
  detectOltVendorProfile,
  diagnoseOltDownCause,
  isWeakOpticalSignal,
} from "@isp/domain";
import { appendActivity, enqueue } from "./ledger.js";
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
  const [olt] = await tx<{ id: string; sys_object_id: string | null }[]>`
    SELECT id, sys_object_id FROM olts WHERE id = ${oltId} AND tenant_id = ${tenantId}`;
  if (!olt) throw new Error("OLT not found");

  const profile = detectOltVendorProfile(olt.sys_object_id);
  if (!oltReachable) {
    await tx`UPDATE olts SET status = 'offline', last_sync_at = now() WHERE id = ${oltId}`;
    await tx`
      INSERT INTO olt_alerts (tenant_id, olt_id, alert_type, message_key, details)
      VALUES (${tenantId}, ${oltId}, 'olt_down', 'olt_pop_down', '{}'::jsonb)`;
    return { brand: profile.brand, synced: 0, diagnosis: "olt_pop_down" };
  }

  // Group by PON port for fiber-cut correlation
  const ponGroups = new Map<string, RawOnuReading[]>();
  for (const r of readings) {
    const arr = ponGroups.get(r.ponPort) ?? [];
    arr.push(r);
    ponGroups.set(r.ponPort, arr);
  }

  let synced = 0;
  for (const r of readings) {
    const rx = convertOpticalPower(r.rawRxPower, profile);
    const txPwr = convertOpticalPower(r.rawTxPower, profile);
    const weak = isWeakOpticalSignal(r.status, rx);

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

    const [onu] = await tx<{ id: string }[]>`
      INSERT INTO olt_onus (
        tenant_id, olt_id, pon_port, onu_index, mac_address, serial_number,
        status, rx_power_dbm, tx_power_dbm, weak_signal, distance_meters,
        last_down_cause, last_seen_at, updated_at
      )
      VALUES (
        ${tenantId}, ${oltId}, ${r.ponPort}, ${r.onuIndex}, ${r.macAddress ?? null}, ${r.serialNumber ?? null},
        ${r.status}, ${rx}, ${txPwr}, ${weak}, ${r.distanceMeters ?? null},
        ${diag ? diag.causeKey : null}, ${r.status === "online" ? new Date() : null}, now()
      )
      ON CONFLICT (olt_id, pon_port, onu_index) DO UPDATE SET
        mac_address = COALESCE(EXCLUDED.mac_address, olt_onus.mac_address),
        serial_number = COALESCE(EXCLUDED.serial_number, olt_onus.serial_number),
        status = EXCLUDED.status,
        rx_power_dbm = EXCLUDED.rx_power_dbm,
        tx_power_dbm = EXCLUDED.tx_power_dbm,
        weak_signal = EXCLUDED.weak_signal,
        distance_meters = COALESCE(EXCLUDED.distance_meters, olt_onus.distance_meters),
        last_down_cause = EXCLUDED.last_down_cause,
        last_seen_at = COALESCE(EXCLUDED.last_seen_at, olt_onus.last_seen_at),
        updated_at = now()
      RETURNING id`;

    if (rx !== null || txPwr !== null) {
      await tx`
        INSERT INTO olt_optical_history (tenant_id, onu_id, granularity, rx_power_dbm, tx_power_dbm)
        VALUES (${tenantId}, ${onu!.id}, 'raw', ${rx}, ${txPwr})`;
    }
    if (weak) {
      await tx`
        INSERT INTO olt_alerts (tenant_id, olt_id, onu_id, alert_type, message_key, details)
        VALUES (${tenantId}, ${oltId}, ${onu!.id}, 'weak_signal', 'onu_weak_signal', ${tx.json({ rxPowerDbm: rx } as unknown as never)})`;
    }
    synced++;
  }

  await tx`UPDATE olts SET status = 'online', brand = ${profile.brand}, pon_type = ${profile.ponType}, last_sync_at = now() WHERE id = ${oltId}`;
  return { brand: profile.brand, synced };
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

/* ───────── Module 7: IP Log Server ───────── */

export async function archiveOldIpLogs(tx: Tx, tenantId: string, olderThanDays = 90) {
  const moved = await tx`
    WITH moved AS (
      DELETE FROM ip_sessions
      WHERE tenant_id = ${tenantId} AND ended_at IS NOT NULL AND ended_at < now() - make_interval(days => ${olderThanDays})
      RETURNING *
    )
    INSERT INTO ip_sessions_archive SELECT * FROM moved`;
  return moved.count;
}
