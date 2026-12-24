import { dhakaToday } from "@isp/domain";
import { appendActivity } from "./ledger.js";
import type { Tx } from "./tenant.js";

export type NetworkAlertCategory = "mikrotik" | "olt" | "area_down" | "bandwidth" | "security" | "command";
export type NetworkAlertSeverity = "critical" | "warning" | "info";
export type NetworkAlertState = "active" | "acknowledged" | "resolved";
export type NetworkAlertType =
  | "router_test_failed"
  | "router_sync_failed"
  | "router_unreachable"
  | "auto_heal_restore"
  | "olt_down"
  | "login_failed"
  | "weak_signal"
  | "too_strong_signal"
  | "power_drop_3db"
  | "below_minus_25"
  | "fiber_cut"
  | "power_off"
  | "area_down"
  | "abnormal_bandwidth"
  | "router_cpu_high"
  | "router_ram_high"
  | "wan_packet_loss"
  | "wan_latency_high"
  | "tunnel_down"
  | "mac_mismatch"
  | "command_failed";

export interface RaiseNetworkAlertInput {
  tenantId: string;
  category: NetworkAlertCategory;
  alertType: NetworkAlertType;
  severity: NetworkAlertSeverity;
  dedupKey?: string | null;
  routerId?: string | null;
  oltId?: string | null;
  onuId?: string | null;
  clientId?: string | null;
  deviceName: string;
  deviceIp?: string | null;
  ponPort?: string | null;
  onuLabel?: string | null;
  reasonKey: string;
  reasonText: string;
  details?: Record<string, unknown>;
}

export function classifyRouterErrorReason(
  reasonKey?: string | null,
  rawMessage?: string | null,
): { reasonKey: string; reasonText: string } {
  const msg = (rawMessage ?? "").trim();
  if (/timed?\s*out|ETIMEDOUT/i.test(msg) || reasonKey === "connection_timeout") {
    return { reasonKey: "connection_timeout", reasonText: "Connection timed out" };
  }
  if (
    reasonKey === "bad_credentials" ||
    /invalid user\s*name or password|authentication failed|password not set/i.test(msg)
  ) {
    return { reasonKey: "bad_credentials", reasonText: "Wrong username or password" };
  }
  if (reasonKey === "wrong_port" && /TLS|SSL/i.test(msg)) {
    return { reasonKey: "wrong_port", reasonText: msg };
  }
  if (reasonKey === "api_disabled" || reasonKey === "wrong_port" || /ECONNREFUSED/i.test(msg)) {
    return { reasonKey: "api_disabled", reasonText: "API port closed or API service disabled" };
  }
  if (reasonKey === "command_failed" && msg) {
    return { reasonKey: "command_failed", reasonText: msg };
  }
  return {
    reasonKey: "host_unreachable",
    reasonText: "Host unreachable",
  };
}

export async function raiseOrUpdateNetworkAlert(tx: Tx, input: RaiseNetworkAlertInput): Promise<string> {
  const detailsJson = tx.json((input.details ?? {}) as unknown as never);
  if (input.dedupKey) {
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO network_alerts (
        tenant_id, category, alert_type, severity, state, dedup_key,
        router_id, olt_id, onu_id, client_id,
        device_name, device_ip, pon_port, onu_label,
        reason_key, reason_text, details, started_at, last_seen_at
      )
      VALUES (
        ${input.tenantId}, ${input.category}, ${input.alertType}, ${input.severity}, 'active', ${input.dedupKey},
        ${input.routerId ?? null}, ${input.oltId ?? null}, ${input.onuId ?? null}, ${input.clientId ?? null},
        ${input.deviceName}, ${input.deviceIp ?? null}, ${input.ponPort ?? null}, ${input.onuLabel ?? null},
        ${input.reasonKey}, ${input.reasonText}, ${detailsJson}, now(), now()
      )
      ON CONFLICT (tenant_id, dedup_key) WHERE dedup_key IS NOT NULL AND state IN ('active', 'acknowledged')
      DO UPDATE SET
        alert_type = EXCLUDED.alert_type,
        severity = EXCLUDED.severity,
        router_id = COALESCE(EXCLUDED.router_id, network_alerts.router_id),
        olt_id = COALESCE(EXCLUDED.olt_id, network_alerts.olt_id),
        onu_id = COALESCE(EXCLUDED.onu_id, network_alerts.onu_id),
        client_id = COALESCE(EXCLUDED.client_id, network_alerts.client_id),
        device_name = EXCLUDED.device_name,
        device_ip = COALESCE(EXCLUDED.device_ip, network_alerts.device_ip),
        pon_port = COALESCE(EXCLUDED.pon_port, network_alerts.pon_port),
        onu_label = COALESCE(EXCLUDED.onu_label, network_alerts.onu_label),
        reason_key = EXCLUDED.reason_key,
        reason_text = EXCLUDED.reason_text,
        details = EXCLUDED.details,
        last_seen_at = now()
      RETURNING id`;
    return row!.id;
  }

  const [row] = await tx<{ id: string }[]>`
    INSERT INTO network_alerts (
      tenant_id, category, alert_type, severity, state, dedup_key,
      router_id, olt_id, onu_id, client_id,
      device_name, device_ip, pon_port, onu_label,
      reason_key, reason_text, details, started_at, last_seen_at
    )
    VALUES (
      ${input.tenantId}, ${input.category}, ${input.alertType}, ${input.severity}, 'active', NULL,
      ${input.routerId ?? null}, ${input.oltId ?? null}, ${input.onuId ?? null}, ${input.clientId ?? null},
      ${input.deviceName}, ${input.deviceIp ?? null}, ${input.ponPort ?? null}, ${input.onuLabel ?? null},
      ${input.reasonKey}, ${input.reasonText}, ${detailsJson}, now(), now()
    )
    RETURNING id`;
  return row!.id;
}

export async function resolveNetworkAlertByDedup(tx: Tx, tenantId: string, dedupKey: string): Promise<number> {
  const res = await tx`
    UPDATE network_alerts
    SET state = 'resolved',
        resolved_at = now(),
        last_seen_at = now()
    WHERE tenant_id = ${tenantId}
      AND dedup_key = ${dedupKey}
      AND state IN ('active', 'acknowledged')`;
  return res.count;
}

export async function resolveRouterConnectivityAlert(tx: Tx, tenantId: string, routerId: string): Promise<number> {
  return resolveNetworkAlertByDedup(tx, tenantId, `router:${routerId}:down`);
}

export async function resolveOltConnectivityAlert(tx: Tx, tenantId: string, oltId: string): Promise<number> {
  return resolveNetworkAlertByDedup(tx, tenantId, `olt:${oltId}:connectivity`);
}

export async function acknowledgeNetworkAlert(
  tx: Tx,
  tenantId: string,
  alertId: string,
  actorId: string | null,
  actorName: string | null,
) {
  const [cur] = await tx<{
    id: string;
    category: string;
    alert_type: string;
    device_name: string;
    state: NetworkAlertState;
  }[]>`
    SELECT id, category, alert_type, device_name, state
    FROM network_alerts
    WHERE id = ${alertId} AND tenant_id = ${tenantId}`;
  if (!cur) throw new Error("alert_not_found");
  if (cur.state === "resolved") throw new Error("already_resolved");

  if (cur.state === "active") {
    await tx`
      UPDATE network_alerts
      SET state = 'acknowledged',
          acknowledged_by = ${actorId},
          acknowledged_by_name = ${actorName ?? "Staff"},
          acknowledged_at = now()
      WHERE id = ${alertId} AND tenant_id = ${tenantId}`;

    await appendActivity(tx, tenantId, {
      actorId,
      action: "alert.acknowledged",
      entity: "network_alert",
      entityId: alertId,
      diff: { category: cur.category, alertType: cur.alert_type, deviceName: cur.device_name },
    });
  }

  const [updated] = await tx<Record<string, unknown>[]>`
    SELECT id, category, alert_type AS "alertType", severity, state,
           acknowledged_by AS "acknowledgedBy", acknowledged_by_name AS "acknowledgedByName",
           acknowledged_at AS "acknowledgedAt"
    FROM network_alerts
    WHERE id = ${alertId}`;
  return updated!;
}

export interface NetworkAlertSummary {
  activeAlerts: number;
  mikrotikAlerts: number;
  oltOnuAlerts: number;
  critical: number;
  acknowledgedToday: number;
}

export async function getNetworkAlertsSummary(tx: Tx, tenantId: string, branchScope: string | null = null): Promise<NetworkAlertSummary> {
  const todayStart = new Date(`${dhakaToday()}T00:00:00+06:00`);
  const [row] = await tx<{
    active_alerts: string;
    mikrotik_alerts: string;
    olt_alerts: string;
    critical_alerts: string;
    ack_today: string;
  }[]>`
    SELECT
      COUNT(*) FILTER (WHERE na.state = 'active')::text AS active_alerts,
      COUNT(*) FILTER (WHERE na.state IN ('active', 'acknowledged') AND na.category = 'mikrotik')::text AS mikrotik_alerts,
      COUNT(*) FILTER (WHERE na.state IN ('active', 'acknowledged') AND na.category = 'olt')::text AS olt_alerts,
      COUNT(*) FILTER (WHERE na.state IN ('active', 'acknowledged') AND na.severity = 'critical')::text AS critical_alerts,
      COUNT(*) FILTER (WHERE na.state = 'acknowledged' AND na.acknowledged_at >= ${todayStart})::text AS ack_today
    FROM network_alerts na
    LEFT JOIN routers r ON r.id = na.router_id
    LEFT JOIN olts o ON o.id = na.olt_id
    LEFT JOIN clients cl ON cl.id = na.client_id
    WHERE na.tenant_id = ${tenantId}
      AND (
        ${branchScope}::uuid IS NULL
        OR r.branch_id = ${branchScope}
        OR o.branch_id = ${branchScope}
        OR cl.branch_id = ${branchScope}
        OR (na.router_id IS NULL AND na.olt_id IS NULL AND na.client_id IS NULL)
      )`;

  return {
    activeAlerts: Number(row?.active_alerts ?? 0),
    mikrotikAlerts: Number(row?.mikrotik_alerts ?? 0),
    oltOnuAlerts: Number(row?.olt_alerts ?? 0),
    critical: Number(row?.critical_alerts ?? 0),
    acknowledgedToday: Number(row?.ack_today ?? 0),
  };
}

export async function listNetworkAlerts(tx: Tx, tenantId: string, branchScope: string | null = null) {
  const summary = await getNetworkAlertsSummary(tx, tenantId, branchScope);

  const open = await tx<{
    id: string;
    category: NetworkAlertCategory;
    alertType: NetworkAlertType;
    severity: NetworkAlertSeverity;
    state: NetworkAlertState;
    routerId: string | null;
    oltId: string | null;
    onuId: string | null;
    clientId: string | null;
    deviceName: string;
    deviceIp: string | null;
    routerStatus: string | null;
    ponPort: string | null;
    onuLabel: string | null;
    pppoeUsername: string | null;
    clientName: string | null;
    reasonKey: string;
    reasonText: string;
    details: Record<string, unknown>;
    startedAt: string;
    lastSeenAt: string;
    acknowledgedBy: string | null;
    acknowledgedByName: string | null;
    acknowledgedAt: string | null;
  }[]>`
    SELECT
      na.id, na.category, na.alert_type AS "alertType", na.severity, na.state,
      na.router_id AS "routerId", na.olt_id AS "oltId", na.onu_id AS "onuId",
      COALESCE(na.client_id, u.client_id) AS "clientId",
      COALESCE(r.name, o.name, na.device_name) AS "deviceName",
      COALESCE(r.host, o.host, na.device_ip) AS "deviceIp",
      r.status AS "routerStatus",
      COALESCE(u.pon_port, na.pon_port) AS "ponPort",
      COALESCE(u.serial_number, u.mac_address, na.onu_label) AS "onuLabel",
      cl.pppoe_username::text AS "pppoeUsername",
      cl.name AS "clientName",
      na.reason_key AS "reasonKey", na.reason_text AS "reasonText",
      na.details,
      na.started_at AS "startedAt", na.last_seen_at AS "lastSeenAt",
      na.acknowledged_by AS "acknowledgedBy", na.acknowledged_by_name AS "acknowledgedByName",
      na.acknowledged_at AS "acknowledgedAt"
    FROM network_alerts na
    LEFT JOIN routers r ON r.id = na.router_id
    LEFT JOIN olts o ON o.id = na.olt_id
    LEFT JOIN olt_onus u ON u.id = na.onu_id
    LEFT JOIN clients cl ON cl.id = COALESCE(na.client_id, u.client_id)
    WHERE na.tenant_id = ${tenantId}
      AND na.state IN ('active', 'acknowledged')
      AND (
        ${branchScope}::uuid IS NULL
        OR r.branch_id = ${branchScope}
        OR o.branch_id = ${branchScope}
        OR cl.branch_id = ${branchScope}
        OR (na.router_id IS NULL AND na.olt_id IS NULL AND na.client_id IS NULL)
      )
    ORDER BY
      CASE na.severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,
      na.started_at DESC
    LIMIT 5000`;

  const resolved = await tx<{
    id: string;
    category: NetworkAlertCategory;
    alertType: NetworkAlertType;
    severity: NetworkAlertSeverity;
    state: NetworkAlertState;
    routerId: string | null;
    oltId: string | null;
    onuId: string | null;
    clientId: string | null;
    deviceName: string;
    deviceIp: string | null;
    ponPort: string | null;
    onuLabel: string | null;
    pppoeUsername: string | null;
    reasonKey: string;
    reasonText: string;
    details: Record<string, unknown>;
    startedAt: string;
    resolvedAt: string;
    durationSeconds: number;
    acknowledgedByName: string | null;
    acknowledgedAt: string | null;
  }[]>`
    SELECT
      na.id, na.category, na.alert_type AS "alertType", na.severity, na.state,
      na.router_id AS "routerId", na.olt_id AS "oltId", na.onu_id AS "onuId",
      COALESCE(na.client_id, u.client_id) AS "clientId",
      COALESCE(r.name, o.name, na.device_name) AS "deviceName",
      COALESCE(r.host, o.host, na.device_ip) AS "deviceIp",
      COALESCE(u.pon_port, na.pon_port) AS "ponPort",
      COALESCE(u.serial_number, u.mac_address, na.onu_label) AS "onuLabel",
      cl.pppoe_username::text AS "pppoeUsername",
      na.reason_key AS "reasonKey", na.reason_text AS "reasonText",
      na.details,
      na.started_at AS "startedAt", na.resolved_at AS "resolvedAt",
      GREATEST(0, EXTRACT(EPOCH FROM (na.resolved_at - na.started_at)))::int AS "durationSeconds",
      na.acknowledged_by_name AS "acknowledgedByName",
      na.acknowledged_at AS "acknowledgedAt"
    FROM network_alerts na
    LEFT JOIN routers r ON r.id = na.router_id
    LEFT JOIN olts o ON o.id = na.olt_id
    LEFT JOIN olt_onus u ON u.id = na.onu_id
    LEFT JOIN clients cl ON cl.id = COALESCE(na.client_id, u.client_id)
    WHERE na.tenant_id = ${tenantId}
      AND na.state = 'resolved'
      AND (
        ${branchScope}::uuid IS NULL
        OR r.branch_id = ${branchScope}
        OR o.branch_id = ${branchScope}
        OR cl.branch_id = ${branchScope}
        OR (na.router_id IS NULL AND na.olt_id IS NULL AND na.client_id IS NULL)
      )
    ORDER BY na.resolved_at DESC
    LIMIT 5000`;

  return { summary, open, resolved };
}
