"use client";
import { useEffect, useState } from "react";
import { Shell } from "../../components/Shell";
import { api } from "../../lib/api";

export default function OltPage() {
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
        <h3>OLT / ONU Monitor</h3>
        <div className="toolbar" style={{ marginTop: 10 }}>
          <input placeholder="Enter OLT ID (UUID) to inspect ONUs" value={oltId} onChange={(e) => setOltId(e.target.value)} />
          <button type="button" className="sc-btn primary" onClick={loadOnus}>Load ONUs</button>
        </div>
        {onus.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead><tr><th>PON</th><th>Index</th><th>MAC</th><th>PPPoE</th><th>Status</th><th>Rx (dBm)</th></tr></thead>
              <tbody>
                {onus.map((o) => (
                  <tr key={o.id}>
                    <td>{o.ponPort}</td><td>{o.onuIndex}</td><td>{o.macAddress ?? "—"}</td>
                    <td>{o.pppoeUsername ?? "Unmatched"}</td>
                    <td><span className={`pill ${o.status === "online" ? "green" : "red"}`}>{o.status}</span></td>
                    <td>{o.rxPowerDbm ?? "—"} {o.weakSignal ? "(Weak)" : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card">
        <h3>OLT Alerts</h3>
        {alerts.length === 0 ? <p style={{ color: "var(--muted)" }}>No OLT alerts.</p> : (
          <ul>{alerts.map((a) => <li key={a.id}>{a.alertType} — {a.messageKey} ({new Date(a.createdAt).toLocaleString()})</li>)}</ul>
        )}
      </div>
    </Shell>
  );
}
