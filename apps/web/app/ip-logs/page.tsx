"use client";
import { useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";

export default function IpLogsPage() {
  const { lang } = useAppShell();
  const [ip, setIp] = useState("");
  const [at, setAt] = useState("");
  const [items, setItems] = useState<{ id: number; pppoeUsername: string; clientName: string | null; assignedIp: string; macAddress: string | null; startedAt: string; endedAt: string | null }[]>([]);

  const search = async (e: FormEvent) => {
    e.preventDefault();
    const res = await api<{ items: typeof items }>(`/v1/merchant/ip-logs/reverse?ip=${encodeURIComponent(ip)}&at=${encodeURIComponent(new Date(at).toISOString())}`);
    setItems(res.items);
  };

  return (
    <Shell>
      <div className="card" style={{ marginBottom: 16 }}>
        <h3>{t(lang, "ipReverseTitle")}</h3>
        <form onSubmit={search} className="toolbar" style={{ marginTop: 10 }}>
          <input required placeholder={t(lang, "ipAddressPlaceholder")} value={ip} onChange={(e) => setIp(e.target.value)} />
          <input required type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
          <button type="submit" className="sc-btn primary">{t(lang, "searchIpBtn")}</button>
        </form>
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr><th>PPPoE</th><th>{t(lang, "clientNameCol")}</th><th>IP</th><th>MAC</th><th>{t(lang, "startedCol")}</th><th>{t(lang, "endedCol")}</th></tr></thead>
          <tbody>
            {items.map((r) => (
              <tr key={r.id}>
                <td>{r.pppoeUsername}</td><td>{r.clientName ?? "—"}</td><td>{r.assignedIp}</td><td>{r.macAddress ?? "—"}</td>
                <td>{new Date(r.startedAt).toLocaleString(lang === "bn" ? "bn-BD" : "en-GB")}</td>
                <td>{r.endedAt ? new Date(r.endedAt).toLocaleString(lang === "bn" ? "bn-BD" : "en-GB") : formatStatusLabel("active", lang)}</td>
              </tr>
            ))}
            {items.length === 0 && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "enterIpHint")}</td></tr>}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}
