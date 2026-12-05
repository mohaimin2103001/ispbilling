"use client";
import { useState, type FormEvent } from "react";
import { Shell } from "../../components/Shell";
import { api } from "../../lib/api";

export default function IpLogsPage() {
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
        <h3>IP Log Reverse Search (BTRC Compliance)</h3>
        <form onSubmit={search} className="toolbar" style={{ marginTop: 10 }}>
          <input required placeholder="Assigned IP (e.g. 100.64.10.5)" value={ip} onChange={(e) => setIp(e.target.value)} />
          <input required type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
          <button type="submit" className="sc-btn primary">Search IP</button>
        </form>
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr><th>PPPoE</th><th>Client</th><th>IP</th><th>MAC</th><th>Started</th><th>Ended</th></tr></thead>
          <tbody>
            {items.map((r) => (
              <tr key={r.id}>
                <td>{r.pppoeUsername}</td><td>{r.clientName ?? "—"}</td><td>{r.assignedIp}</td><td>{r.macAddress ?? "—"}</td>
                <td>{new Date(r.startedAt).toLocaleString()}</td><td>{r.endedAt ? new Date(r.endedAt).toLocaleString() : "Active"}</td>
              </tr>
            ))}
            {items.length === 0 && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>Enter an IP and date/time to search.</td></tr>}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}
