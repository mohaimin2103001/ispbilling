"use client";
import { useEffect, useState } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";

export default function OltPage() {
  const { lang } = useAppShell();
  const [alerts, setAlerts] = useState<{ id: string; alertType: string; messageKey: string; createdAt: string }[]>([]);
  const [oltId, setOltId] = useState("");
  const [onus, setOnus] = useState<{ id: string; ponPort: string; onuIndex: number; macAddress: string | null; status: string; rxPowerDbm: number | null; weakSignal: boolean; pppoeUsername: string | null }[]>([]);

  useEffect(() => {
    api<{ items: typeof alerts }>("/v1/merchant/olts/alerts").then((r) => setAlerts(r.items)).catch(() => {});
  }, []);

  const loadOnus = () => {
    if (!oltId) return;
    api<{ items: typeof onus }>(`/v1/merchant/olts/${oltId}/onus`).then((r) => setOnus(r.items)).catch(() => {});
  };

  return (
    <Shell>
      <div className="card" style={{ marginBottom: 16 }}>
        <h3>{t(lang, "oltTitle")}</h3>
        <div className="toolbar" style={{ marginTop: 10 }}>
          <input placeholder={t(lang, "oltIdPlaceholder")} value={oltId} onChange={(e) => setOltId(e.target.value)} />
          <button type="button" className="sc-btn primary" onClick={loadOnus}>{t(lang, "loadOnusBtn")}</button>
        </div>
        {onus.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead><tr><th>{t(lang, "ponCol")}</th><th>{t(lang, "indexCol")}</th><th>MAC</th><th>PPPoE</th><th>{t(lang, "statusCol")}</th><th>{t(lang, "rxPowerCol")}</th></tr></thead>
              <tbody>
                {onus.map((o) => (
                  <tr key={o.id}>
                    <td>{o.ponPort}</td><td>{o.onuIndex}</td><td>{o.macAddress ?? "—"}</td>
                    <td>{o.pppoeUsername ?? t(lang, "unmatchedLabel")}</td>
                    <td><span className={`pill ${o.status === "online" ? "green" : "red"}`}>{formatStatusLabel(o.status, lang)}</span></td>
                    <td>{o.rxPowerDbm ?? "—"} {o.weakSignal ? `(${t(lang, "weakLabel")})` : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card">
        <h3>{t(lang, "oltAlertsTitle")}</h3>
        {alerts.length === 0 ? <p style={{ color: "var(--muted)" }}>{t(lang, "noOltAlerts")}</p> : (
          <ul>{alerts.map((a) => <li key={a.id}>{a.alertType} — {a.messageKey} ({new Date(a.createdAt).toLocaleString(lang === "bn" ? "bn-BD" : "en-GB")})</li>)}</ul>
        )}
      </div>
    </Shell>
  );
}
