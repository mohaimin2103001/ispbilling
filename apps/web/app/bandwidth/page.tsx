"use client";
import { useEffect, useState } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatNum } from "../../lib/format";
import { t } from "../../lib/i18n";

interface DayRow {
  day: string;
  uploadBytes: number;
  downloadBytes: number;
}

interface ClientUsageRow {
  id: string;
  code: string;
  name: string;
  pppoeUsername: string;
  packageName: string;
  uploadBytes: number;
  downloadBytes: number;
  sessions: number;
  lastLoggedOutAt: string | null;
}

function fmtBytes(b: number): string {
  if (!b || b <= 0) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let v = b;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}

export default function BandwidthPage() {
  const { lang } = useAppShell();
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [days, setDays] = useState<DayRow[]>([]);
  const [clients, setClients] = useState<ClientUsageRow[]>([]);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api<{ month: string; days: DayRow[]; clients: ClientUsageRow[] }>(`/v1/merchant/bandwidth/monthly?month=${encodeURIComponent(month)}`)
      .then((r) => {
        setDays(r.days);
        setClients(r.clients);
        setErr(null);
      })
      .catch((e: Error) => setErr(e.message));
  }, [month]);

  const totalUp = days.reduce((s, d) => s + d.uploadBytes, 0);
  const totalDown = days.reduce((s, d) => s + d.downloadBytes, 0);
  const maxDay = Math.max(1, ...days.map((d) => d.uploadBytes + d.downloadBytes));

  return (
    <Shell>
      <div className="toolbar" style={{ marginBottom: 14 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "bandwidthTitle")}</h2>
        <label style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8 }}>
          <span>{t(lang, "monthLabel")}:</span>
          <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
        </label>
      </div>

      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      <div className="stats" style={{ marginBottom: 16 }}>
        <div className="stat">
          <div className="k">{t(lang, "uploadLabel")}</div>
          <div className="v">{fmtBytes(totalUp)}</div>
        </div>
        <div className="stat">
          <div className="k">{t(lang, "downloadLabel")}</div>
          <div className="v" style={{ color: "var(--green-600)" }}>{fmtBytes(totalDown)}</div>
        </div>
        <div className="stat">
          <div className="k">{t(lang, "clients")}</div>
          <div className="v">{formatNum(clients.length, lang)}</div>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <h3>{t(lang, "dailyTrafficTitle")}</h3>
        {days.length === 0 ? (
          <p style={{ color: "var(--muted)", marginTop: 8 }}>{t(lang, "noData")}</p>
        ) : (
          <div className="bars" style={{ marginTop: 12, height: 110 }}>
            {days.map((d) => (
              <div key={d.day} style={{ flex: 1 }} title={`${d.day}: ↑ ${fmtBytes(d.uploadBytes)} / ↓ ${fmtBytes(d.downloadBytes)}`}>
                <div className="bar" style={{ height: `${Math.max(8, ((d.uploadBytes + d.downloadBytes) / maxDay) * 84)}px` }} />
                <div className="bar-label">{d.day.slice(8)}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card">
        <h3>{t(lang, "topConsumersTitle")}</h3>
        <div className="table-wrap" style={{ marginTop: 10 }}>
          <table>
            <thead>
              <tr>
                <th>{t(lang, "codeCol")}</th>
                <th>{t(lang, "nameCol")}</th>
                <th>PPPoE</th>
                <th>{t(lang, "clientPkgCol")}</th>
                <th>{t(lang, "uploadLabel")}</th>
                <th>{t(lang, "downloadLabel")}</th>
                <th>{t(lang, "sessionsLabel")}</th>
              </tr>
            </thead>
            <tbody>
              {clients.map((cl) => (
                <tr key={cl.id}>
                  <td>{cl.code}</td>
                  <td>{cl.name}</td>
                  <td><code>{cl.pppoeUsername}</code></td>
                  <td>{cl.packageName}</td>
                  <td>{fmtBytes(cl.uploadBytes)}</td>
                  <td><strong>{fmtBytes(cl.downloadBytes)}</strong></td>
                  <td>{formatNum(cl.sessions, lang)}</td>
                </tr>
              ))}
              {clients.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </Shell>
  );
}
