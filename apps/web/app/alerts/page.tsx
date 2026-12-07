"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatNum, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";

interface OltAlertRow {
  id: string;
  oltName?: string;
  onuSerial?: string;
  ponPort?: string;
  clientName?: string | null;
  pppoeUsername?: string | null;
  alertType: string;
  rxPowerDbm?: number | null;
}

interface RouterRow {
  id: string;
  name: string;
  host: string;
  status: string;
  lastError?: string | null;
}

interface RouterAlertRow {
  id: string;
  routerName: string;
  alertType: string;
  message: string;
  createdAt: string;
}

export default function AlertsPage() {
  const { lang } = useAppShell();
  const [oltAlerts, setOltAlerts] = useState<OltAlertRow[]>([]);
  const [routers, setRouters] = useState<RouterRow[]>([]);
  const [routerAlerts, setRouterAlerts] = useState<RouterAlertRow[]>([]);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([
      api<{ items: OltAlertRow[] }>("/v1/merchant/olts/alerts").then((r) => setOltAlerts(r.items)).catch(() => {}),
      api<{ items: RouterRow[] }>("/v1/merchant/routers").then((r) => setRouters(r.items.filter((x) => x.status === "failed" || x.status === "offline"))).catch(() => {}),
      api<{ items: RouterAlertRow[] }>("/v1/merchant/routers/alerts").then((r) => setRouterAlerts(r.items)).catch(() => {}),
    ]).catch((e: Error) => setErr(e.message));
  }, []);

  return (
    <Shell>
      <div className="toolbar" style={{ marginBottom: 14 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "alertsTitle")}</h2>
        <div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
          <Link className="sc-btn" href="/olt/">{t(lang, "olt")}</Link>
          <Link className="sc-btn" href="/network-diagram/">{t(lang, "networkDiagramNav")}</Link>
          <Link className="sc-btn" href="/mikrotik/">{t(lang, "mikrotik")}</Link>
        </div>
      </div>

      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      <div className="stats" style={{ marginBottom: 16 }}>
        <div className="stat">
          <div className="k">{t(lang, "oltSignalAlertsTitle")}</div>
          <div className="v" style={{ color: oltAlerts.length > 0 ? "var(--red)" : "var(--green-600)" }}>
            {formatNum(oltAlerts.length, lang)}
          </div>
        </div>
        <div className="stat">
          <div className="k">{t(lang, "routerStatusAlertsTitle")}</div>
          <div className="v" style={{ color: routers.length > 0 ? "var(--amber, #d97706)" : "var(--green-600)" }}>
            {formatNum(routers.length, lang)}
          </div>
        </div>
      </div>

      {oltAlerts.length === 0 && routers.length === 0 && routerAlerts.length === 0 && (
        <div className="banner" style={{ marginBottom: 16 }}>{t(lang, "allHealthyMsg")}</div>
      )}

      <div className="grid-2">
        <div className="card">
          <h3>{t(lang, "oltSignalAlertsTitle")}</h3>
          <div className="table-wrap" style={{ marginTop: 10 }}>
            <table>
              <thead>
                <tr>
                  <th>OLT</th>
                  <th>PON / ONU</th>
                  <th>PPPoE</th>
                  <th>{t(lang, "statusCol")}</th>
                </tr>
              </thead>
              <tbody>
                {oltAlerts.map((a) => (
                  <tr key={a.id}>
                    <td>{a.oltName ?? "—"}</td>
                    <td><code>{a.ponPort ?? "—"}</code> · {a.onuSerial ?? "—"}</td>
                    <td>{a.pppoeUsername ?? a.clientName ?? "—"}</td>
                    <td><span className="pill red">{a.alertType}{a.rxPowerDbm != null ? ` (${a.rxPowerDbm} dBm)` : ""}</span></td>
                  </tr>
                ))}
                {oltAlerts.length === 0 && <tr><td colSpan={4} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </div>
        </div>

        <div className="card">
          <h3>{t(lang, "routerStatusAlertsTitle")}</h3>
          <div className="table-wrap" style={{ marginTop: 10 }}>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "nameCol")}</th>
                  <th>IP</th>
                  <th>{t(lang, "statusCol")}</th>
                </tr>
              </thead>
              <tbody>
                {routers.map((r) => (
                  <tr key={r.id}>
                    <td>{r.name}</td>
                    <td><code>{r.host}</code></td>
                    <td><span className="pill red">{formatStatusLabel(r.status, lang)}</span></td>
                  </tr>
                ))}
                {routers.length === 0 && <tr><td colSpan={3} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {routerAlerts.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <h3>{t(lang, "autoHealAlertsTitle")}</h3>
          <div className="table-wrap" style={{ marginTop: 10 }}>
            <table>
              <thead>
                <tr><th>MikroTik</th><th>{t(lang, "typeCol")}</th><th>{t(lang, "statusCol")}</th><th>{t(lang, "dateCol")}</th></tr>
              </thead>
              <tbody>
                {routerAlerts.map((a) => (
                  <tr key={a.id}>
                    <td>{a.routerName}</td>
                    <td><code>{a.alertType}</code></td>
                    <td>{a.message}</td>
                    <td>{new Date(a.createdAt).toLocaleString(lang === "bn" ? "bn-BD" : "en-GB")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Shell>
  );
}
