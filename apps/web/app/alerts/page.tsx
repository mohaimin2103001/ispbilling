"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDateTime, formatNum, formatStatusLabel } from "../../lib/format";
import { t, type Lang } from "../../lib/i18n";

interface AlertSummary {
  activeAlerts: number;
  mikrotikAlerts: number;
  oltOnuAlerts: number;
  critical: number;
  acknowledgedToday: number;
}

interface OpenAlertRow {
  id: string;
  category: "mikrotik" | "olt";
  alertType: string;
  severity: "critical" | "warning" | "info";
  state: "active" | "acknowledged";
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
}

interface ResolvedAlertRow {
  id: string;
  category: "mikrotik" | "olt";
  alertType: string;
  severity: "critical" | "warning" | "info";
  deviceName: string;
  deviceIp: string | null;
  ponPort: string | null;
  onuLabel: string | null;
  reasonKey: string;
  reasonText: string;
  details: Record<string, unknown>;
  startedAt: string;
  resolvedAt: string;
  durationSeconds: number;
}

type FilterTab = "all" | "mikrotik" | "olt" | "critical" | "acknowledged";

function sevPillClass(severity: string): string {
  if (severity === "critical") return "pill red";
  if (severity === "warning") return "pill amber";
  return "pill blue";
}

function formatAgo(iso: string, lang: Lang): string {
  const diffMin = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
  if (diffMin < 1) return t(lang, "alertAgoJustNow");
  if (diffMin < 60) return `${formatNum(diffMin, lang)} ${t(lang, "alertAgoMin")}`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${formatNum(diffHr, lang)} ${t(lang, "alertAgoHr")}`;
  const diffDay = Math.floor(diffHr / 24);
  return `${formatNum(diffDay, lang)} ${t(lang, "alertAgoDay")}`;
}

function formatDuration(sec: number, lang: Lang): string {
  if (sec < 60) return `${formatNum(sec, lang)} ${t(lang, "alertDurSec")}`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${formatNum(min, lang)} ${t(lang, "alertDurMin")}`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0
    ? `${formatNum(hr, lang)} ${t(lang, "alertDurHr")} ${formatNum(remMin, lang)} ${t(lang, "alertDurMin")}`
    : `${formatNum(hr, lang)} ${t(lang, "alertDurHr")}`;
}

function localizedType(alertType: string, lang: Lang): string {
  const key = `alertType_${alertType}` as Parameters<typeof t>[1];
  const val = t(lang, key);
  return val === key ? alertType : val;
}

function localizedReason(a: { reasonKey: string; reasonText: string; details?: Record<string, unknown> }, lang: Lang): string {
  if (a.reasonKey === "auto_heal_restore" && a.details?.pppoeUsername) {
    const base = t(lang, "alertReason_auto_heal_restore");
    return `${base} (${String(a.details.pppoeUsername)})`;
  }
  const key = `alertReason_${a.reasonKey}` as Parameters<typeof t>[1];
  const mapped = t(lang, key);
  if (mapped !== key) return mapped;
  return lang === "bn" ? formatNum(a.reasonText, lang) : a.reasonText;
}

function formatOltValue(a: OpenAlertRow, lang: Lang): string {
  const d = a.details ?? {};
  if ((a.alertType === "weak_signal" || a.alertType === "below_minus_25") && d.rxPowerDbm != null) {
    return `${formatNum(Number(d.rxPowerDbm), lang)} dBm`;
  }
  if (a.alertType === "power_drop_3db" && d.dropDb != null) {
    return `${formatNum(Number(d.dropDb), lang)} dB ${t(lang, "alertInSevenDays")}`;
  }
  if (a.alertType === "fiber_cut" && d.offlineCount != null && d.totalOnPon != null) {
    return `${formatNum(Number(d.offlineCount), lang)}/${formatNum(Number(d.totalOnPon), lang)} ${t(lang, "alertOnusDownSuffix")}`;
  }
  return "—";
}

function routerStatusBadge(a: OpenAlertRow, lang: Lang): { label: string; cls: string } {
  const raw = String(a.details?.routerStatus ?? a.routerStatus ?? "").toLowerCase();
  if (raw === "unknown") return { label: t(lang, "alertStatusUnknown"), cls: "pill gray" };
  if (raw === "connected") return { label: t(lang, "alertStatusConnected"), cls: "pill blue" };
  if (a.alertType === "router_unreachable" || raw === "down" || raw === "offline") {
    return { label: t(lang, "alertStatusDown"), cls: sevPillClass(a.severity) };
  }
  return { label: t(lang, "alertStatusFailed"), cls: sevPillClass(a.severity) };
}

export default function AlertsPage() {
  const { lang, me } = useAppShell();
  const [summary, setSummary] = useState<AlertSummary>({
    activeAlerts: 0,
    mikrotikAlerts: 0,
    oltOnuAlerts: 0,
    critical: 0,
    acknowledgedToday: 0,
  });
  const [openAlerts, setOpenAlerts] = useState<OpenAlertRow[]>([]);
  const [resolvedAlerts, setResolvedAlerts] = useState<ResolvedAlertRow[]>([]);
  const [incidents, setIncidents] = useState<{
    id: string;
    scopeType: string;
    scopeName: string;
    state: "open" | "acknowledged" | "recovered";
    totalCount: number;
    downCount: number;
    probableCause: string | null;
    cutLocation: string | null;
    updatedAt: string;
  }[]>([]);
  const [abnormalBw, setAbnormalBw] = useState<{
    id: string;
    clientId: string;
    code: string;
    clientName: string;
    pppoeUsername: string;
    alertDate: string;
    todayBytes: string;
    baselineBytes: string;
    multiple: number;
    acknowledged: boolean;
  }[]>([]);
  const [tab, setTab] = useState<FilterTab>("all");
  const [ackingId, setAckingId] = useState<string | null>(null);
  const [tgConfigured, setTgConfigured] = useState<boolean | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const canAck = !me || me.role === "merchant" || me.permissions.includes("mikrotik.manage") || me.permissions.includes("olt.manage");

  const load = useCallback(() => {
    api<{ summary: AlertSummary; open: OpenAlertRow[]; resolved: ResolvedAlertRow[] }>("/v1/merchant/alerts")
      .then((res) => {
        setSummary(res.summary);
        setOpenAlerts(res.open);
        setResolvedAlerts(res.resolved);
        setErr(null);
      })
      .catch((e: Error) => setErr(e.message));
    api<{ items: typeof incidents }>("/v1/merchant/incidents/area-down").then((r) => setIncidents(r.items ?? [])).catch(() => {});
    api<{ items: typeof abnormalBw }>("/v1/merchant/alerts/abnormal-bandwidth").then((r) => setAbnormalBw(r.items ?? [])).catch(() => {});
    api<{ configured?: boolean }>("/v1/merchant/settings/telegram").then((r) => setTgConfigured(Boolean(r.configured))).catch(() => {});
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const acknowledge = async (id: string) => {
    setAckingId(id);
    setErr(null);
    try {
      await api(`/v1/merchant/alerts/${id}/acknowledge`, { method: "POST" });
      load();
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("alerts-updated"));
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setAckingId(null);
    }
  };

  const matchesTab = (a: OpenAlertRow) => {
    if (tab === "all") return true;
    if (tab === "mikrotik") return a.category === "mikrotik";
    if (tab === "olt") return a.category === "olt";
    if (tab === "critical") return a.severity === "critical";
    if (tab === "acknowledged") return a.state === "acknowledged";
    return true;
  };

  const mikrotikRows = openAlerts.filter((a) => a.category === "mikrotik" && matchesTab(a));
  const oltRows = openAlerts.filter((a) => a.category === "olt" && matchesTab(a));
  const openIncidentsCount = incidents.filter((i) => i.state === "open").length;
  const openBwCount = abnormalBw.filter((a) => !a.acknowledged).length;
  const totalActiveCount = summary.activeAlerts + openIncidentsCount + openBwCount;

  return (
    <Shell>
      <div className="toolbar" style={{ marginBottom: 14, alignItems: "center" }}>
        <h2 style={{ margin: 0 }}>{t(lang, "alertsTitle")}</h2>
        {tgConfigured !== null && (
          <Link href="/settings/?tab=telegram" className={`pill ${tgConfigured ? "green" : "amber"}`} style={{ textDecoration: "none" }}>
            {tgConfigured ? t(lang, "telegramConfiguredBadge") : t(lang, "telegramNotConfiguredBadge")}
          </Link>
        )}
        <div style={{ marginLeft: "auto", display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className="sc-btn primary"
            onClick={async () => {
              setNotice(null);
              const r = await api<{ checkedBuckets: number; triggeredCount: number; telegramConfigured: boolean }>("/v1/merchant/incidents/area-down/evaluate", { method: "POST" });
              setNotice(`${t(lang, "evaluateNowBtn")}: ${formatNum(r.triggeredCount, lang)} · ${r.telegramConfigured ? t(lang, "telegramConfiguredBadge") : t(lang, "telegramSkippedNotConfiguredNote")}`);
              load();
            }}
          >
            {t(lang, "evaluateNowBtn")}
          </button>
          <Link className="sc-btn" href="/settings/?tab=telegram">{t(lang, "telegramSettingsTitle")}</Link>
          <Link className="sc-btn" href="/olt/">{t(lang, "olt")}</Link>
          <Link className="sc-btn" href="/network-diagram/">{t(lang, "networkDiagramNav")}</Link>
          <Link className="sc-btn" href="/mikrotik/">{t(lang, "mikrotik")}</Link>
        </div>
      </div>

      {notice && <div className="notice" style={{ marginBottom: 12 }}>{notice}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      {/* Part 1: 5 Summary Cards */}
      <div className="stats" style={{ marginBottom: 16 }}>
        <div className="stat clickable" onClick={() => setTab("all")}>
          <div className="k">{t(lang, "alertActiveCard")}</div>
          <div className="v" style={{ color: totalActiveCount > 0 ? "var(--red)" : "var(--green-600)" }}>
            {formatNum(totalActiveCount, lang)}
          </div>
        </div>
        <div className="stat clickable" onClick={() => setTab("mikrotik")}>
          <div className="k">{t(lang, "alertMikrotikCard")}</div>
          <div className="v" style={{ color: summary.mikrotikAlerts > 0 ? "var(--amber)" : "var(--green-600)" }}>
            {formatNum(summary.mikrotikAlerts, lang)}
          </div>
        </div>
        <div className="stat clickable" onClick={() => setTab("olt")}>
          <div className="k">{t(lang, "alertOltOnuCard")}</div>
          <div className="v" style={{ color: summary.oltOnuAlerts > 0 ? "var(--amber)" : "var(--green-600)" }}>
            {formatNum(summary.oltOnuAlerts, lang)}
          </div>
        </div>
        <div className="stat clickable" onClick={() => setTab("critical")}>
          <div className="k">{t(lang, "alertCriticalCard")}</div>
          <div className="v" style={{ color: summary.critical > 0 ? "var(--red)" : "var(--green-600)" }}>
            {formatNum(summary.critical, lang)}
          </div>
        </div>
        <div className="stat clickable" onClick={() => setTab("acknowledged")}>
          <div className="k">{t(lang, "alertAckTodayCard")}</div>
          <div className="v">{formatNum(summary.acknowledgedToday, lang)}</div>
        </div>
      </div>

      {/* Part 1: Filter Tabs */}
      <div className="toolbar" style={{ marginBottom: 14 }}>
        {(["all", "mikrotik", "olt", "critical", "acknowledged"] as FilterTab[]).map((k) => {
          const labelKey =
            k === "all" ? "alertTabAll"
              : k === "mikrotik" ? "alertTabMikrotik"
                : k === "olt" ? "alertTabOlt"
                  : k === "critical" ? "alertTabCritical"
                    : "alertTabAck";
          return (
            <button
              key={k}
              type="button"
              className={`sc-btn ${tab === k ? "primary" : ""}`}
              onClick={() => setTab(k)}
            >
              {t(lang, labelKey)}
            </button>
          );
        })}
      </div>

      {openAlerts.length === 0 && openIncidentsCount === 0 && openBwCount === 0 && (
        <div className="banner" style={{ marginBottom: 16 }}>{t(lang, "allHealthyMsg")}</div>
      )}

      {/* Part 1.5: Area Down Incident Board & Abnormal Bandwidth (3x) */}
      {incidents.length > 0 && (
        <div className="card" style={{ marginBottom: 16 }}>
          <h3>{t(lang, "areaDownIncidentsTitle")} ({formatNum(incidents.length, lang)})</h3>
          <div className="table-wrap" style={{ marginTop: 10 }}>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "areaLabel")}</th>
                  <th>Down / Total</th>
                  <th>{t(lang, "probableCauseCol")}</th>
                  <th>{t(lang, "cutLocationCol")}</th>
                  <th>{t(lang, "statusCol")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {incidents.map((inc) => (
                  <tr key={inc.id}>
                    <td><strong>{inc.scopeName}</strong> ({inc.scopeType})</td>
                    <td>{formatNum(inc.downCount, lang)} / {formatNum(inc.totalCount, lang)}</td>
                    <td>{inc.probableCause ?? "—"}</td>
                    <td>{inc.cutLocation ?? "—"}</td>
                    <td><span className={`pill ${inc.state === "recovered" ? "green" : inc.state === "acknowledged" ? "gray" : "red"}`}>{formatStatusLabel(inc.state, lang)}</span></td>
                    <td>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        {inc.state === "open" && canAck && (
                          <button
                            type="button"
                            className="sc-btn"
                            onClick={async () => {
                              await api(`/v1/merchant/incidents/area-down/${inc.id}/acknowledge`, { method: "POST" });
                              load();
                            }}
                          >
                            {t(lang, "ackBtn")}
                          </button>
                        )}
                        {inc.state !== "recovered" && canAck && (
                          <button
                            type="button"
                            className="sc-btn"
                            onClick={async () => {
                              const r = await api<{ telegramConfigured?: boolean }>(`/v1/merchant/incidents/area-down/${inc.id}/recover`, { method: "POST" });
                              setNotice(r.telegramConfigured ? t(lang, "tgRecoveryAlertsCheck") + " ✓" : t(lang, "telegramSkippedNotConfiguredNote"));
                              load();
                            }}
                          >
                            {t(lang, "markRecoveredBtn")}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {abnormalBw.length > 0 && (
        <div className="card" style={{ marginBottom: 16 }}>
          <h3>{t(lang, "abnormalBwTitle")} ({formatNum(abnormalBw.length, lang)})</h3>
          <div className="table-wrap" style={{ marginTop: 10 }}>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "dateCol")}</th>
                  <th>{t(lang, "clientNameCol")}</th>
                  <th>PPPoE</th>
                  <th>{t(lang, "bwTotalUsage")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {abnormalBw.map((ab) => (
                  <tr key={ab.id}>
                    <td>{ab.alertDate}</td>
                    <td><Link href={`/clients/profile/?id=${ab.clientId}`}><strong>{ab.clientName}</strong> ({ab.code})</Link></td>
                    <td><code>{ab.pppoeUsername}</code></td>
                    <td>{formatNum(Number(ab.multiple.toFixed(1)), lang)}× ({formatNum(Math.round(Number(ab.todayBytes) / (1024 ** 3)), lang)} GB)</td>
                    <td>
                      {!ab.acknowledged && canAck ? (
                        <button
                          type="button"
                          className="sc-btn"
                          onClick={async () => {
                            await api(`/v1/merchant/alerts/abnormal-bandwidth/${ab.id}/acknowledge`, { method: "POST" });
                            load();
                          }}
                        >
                          {t(lang, "ackBtn")}
                        </button>
                      ) : (
                        <span className="pill gray">{t(lang, "alertStateAck")}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Part 2: MikroTik Router Alerts */}
      <div className="card" style={{ marginBottom: 16 }}>
        <h3>{t(lang, "routerStatusAlertsTitle")} ({formatNum(mikrotikRows.length, lang)})</h3>
        <div className="table-wrap" style={{ marginTop: 10 }}>
          <table>
            <thead>
              <tr>
                <th>{t(lang, "alertRouterNameCol")}</th>
                <th>IP</th>
                <th>{t(lang, "alertStatusCol")}</th>
                <th>{t(lang, "alertReasonCol")}</th>
                <th>{t(lang, "alertSinceCol")}</th>
                <th>{t(lang, "alertStateCol")}</th>
                <th>{t(lang, "alertActionsCol")}</th>
              </tr>
            </thead>
            <tbody>
              {mikrotikRows.map((a) => {
                const st = routerStatusBadge(a, lang);
                return (
                  <tr key={a.id}>
                    <td>
                      <strong>{a.deviceName}</strong>
                      <div><span className={sevPillClass(a.severity)} style={{ marginTop: 4 }}>{localizedType(a.alertType, lang)}</span></div>
                    </td>
                    <td><code>{a.deviceIp ?? "—"}</code></td>
                    <td><span className={st.cls}>{st.label}</span></td>
                    <td>{localizedReason(a, lang)}</td>
                    <td style={{ fontSize: 12.5 }}>
                      <div>{formatDateTime(a.startedAt, lang)}</div>
                      <div style={{ color: "var(--muted)" }}>{formatAgo(a.startedAt, lang)}</div>
                    </td>
                    <td>
                      {a.state === "acknowledged" ? (
                        <div>
                          <span className="pill gray">{t(lang, "alertStateAck")}</span>
                          <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 4 }}>
                            {t(lang, "alertAcknowledgedBy")} {a.acknowledgedByName ?? "—"}
                            {a.acknowledgedAt ? ` · ${formatDateTime(a.acknowledgedAt, lang)}` : ""}
                          </div>
                        </div>
                      ) : (
                        <span className={sevPillClass(a.severity)}>{t(lang, "alertStateActive")}</span>
                      )}
                    </td>
                    <td>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        {a.state === "active" && canAck && (
                          <button
                            type="button"
                            className="sc-btn"
                            disabled={ackingId === a.id}
                            onClick={() => acknowledge(a.id)}
                          >
                            {t(lang, "alertAckBtn")}
                          </button>
                        )}
                        {a.routerId && (
                          <Link className="sc-btn" href={`/mikrotik/?routerId=${encodeURIComponent(a.routerId)}`}>
                            {t(lang, "alertViewRouterBtn")}
                          </Link>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {mikrotikRows.length === 0 && (
                <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Part 3: OLT / ONU Alerts */}
      <div className="card" style={{ marginBottom: 16 }}>
        <h3>{t(lang, "oltSignalAlertsTitle")} ({formatNum(oltRows.length, lang)})</h3>
        <div className="table-wrap" style={{ marginTop: 10 }}>
          <table>
            <thead>
              <tr>
                <th>OLT</th>
                <th>PON / ONU</th>
                <th>PPPoE</th>
                <th>{t(lang, "alertTypeCol")}</th>
                <th>{t(lang, "alertValueCol")}</th>
                <th>{t(lang, "alertSinceCol")}</th>
                <th>{t(lang, "alertStateCol")}</th>
                <th>{t(lang, "alertActionsCol")}</th>
              </tr>
            </thead>
            <tbody>
              {oltRows.map((a) => (
                <tr key={a.id}>
                  <td>
                    <strong>{a.deviceName}</strong>
                    {a.deviceIp && <div style={{ fontSize: 12, color: "var(--muted)" }}><code>{a.deviceIp}</code></div>}
                  </td>
                  <td>
                    <code>{a.ponPort ?? "—"}</code>
                    {a.onuLabel ? ` · ${a.onuLabel}` : ""}
                  </td>
                  <td>
                    {a.clientId && a.pppoeUsername ? (
                      <Link href={`/clients/profile/?id=${encodeURIComponent(a.clientId)}`} style={{ fontWeight: 700 }}>
                        {a.pppoeUsername}
                      </Link>
                    ) : "—"}
                  </td>
                  <td>
                    <span className={sevPillClass(a.severity)}>{localizedType(a.alertType, lang)}</span>
                    <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 4 }}>{localizedReason(a, lang)}</div>
                  </td>
                  <td><strong>{formatOltValue(a, lang)}</strong></td>
                  <td style={{ fontSize: 12.5 }}>
                    <div>{formatDateTime(a.startedAt, lang)}</div>
                    <div style={{ color: "var(--muted)" }}>{formatAgo(a.startedAt, lang)}</div>
                  </td>
                  <td>
                    {a.state === "acknowledged" ? (
                      <div>
                        <span className="pill gray">{t(lang, "alertStateAck")}</span>
                        <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 4 }}>
                          {t(lang, "alertAcknowledgedBy")} {a.acknowledgedByName ?? "—"}
                          {a.acknowledgedAt ? ` · ${formatDateTime(a.acknowledgedAt, lang)}` : ""}
                        </div>
                      </div>
                    ) : (
                      <span className={sevPillClass(a.severity)}>{t(lang, "alertStateActive")}</span>
                    )}
                  </td>
                  <td>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {a.state === "active" && canAck && (
                        <button
                          type="button"
                          className="sc-btn"
                          disabled={ackingId === a.id}
                          onClick={() => acknowledge(a.id)}
                        >
                          {t(lang, "alertAckBtn")}
                        </button>
                      )}
                      {a.oltId && (
                        <Link
                          className="sc-btn"
                          href={a.onuId
                            ? `/olt/?oltId=${encodeURIComponent(a.oltId)}&onuId=${encodeURIComponent(a.onuId)}`
                            : `/olt/?oltId=${encodeURIComponent(a.oltId)}`}
                        >
                          {t(lang, "alertViewOnuBtn")}
                        </Link>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {oltRows.length === 0 && (
                <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Part 4: Resolved History */}
      <div className="card">
        <h3>{t(lang, "alertResolvedTitle")} ({formatNum(resolvedAlerts.length, lang)})</h3>
        <div className="table-wrap" style={{ marginTop: 10 }}>
          <table>
            <thead>
              <tr>
                <th>{t(lang, "alertDeviceCol")}</th>
                <th>{t(lang, "alertTypeCol")}</th>
                <th>{t(lang, "alertReasonCol")}</th>
                <th>{t(lang, "alertStartedCol")}</th>
                <th>{t(lang, "alertResolvedCol")}</th>
                <th>{t(lang, "alertDurationCol")}</th>
              </tr>
            </thead>
            <tbody>
              {resolvedAlerts.map((a) => (
                <tr key={a.id}>
                  <td>
                    <strong>{a.deviceName}</strong>
                    {a.ponPort ? <span style={{ color: "var(--muted)", marginLeft: 6 }}><code>{a.ponPort}</code></span> : null}
                    {a.onuLabel ? <span style={{ color: "var(--muted)", marginLeft: 6 }}>{a.onuLabel}</span> : null}
                  </td>
                  <td><span className={sevPillClass(a.severity)}>{localizedType(a.alertType, lang)}</span></td>
                  <td>{localizedReason(a, lang)}</td>
                  <td style={{ fontSize: 12.5 }}>{formatDateTime(a.startedAt, lang)}</td>
                  <td style={{ fontSize: 12.5 }}>{formatDateTime(a.resolvedAt, lang)}</td>
                  <td><span className="pill gray">{formatDuration(a.durationSeconds, lang)}</span></td>
                </tr>
              ))}
              {resolvedAlerts.length === 0 && (
                <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "alertNoResolved")}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </Shell>
  );
}
