"use client";
import { useEffect, useState } from "react";
import { Shell } from "../../components/Shell";
import { api } from "../../lib/api";

export default function BackupPage() {
  const [items, setItems] = useState<{ id: string; kind: string; status: string; sizeBytes: number; offsiteConfirmed: boolean; createdAt: string }[]>([]);
  const [msg, setMsg] = useState<string | null>(null);

  const load = () => api<{ items: typeof items }>("/v1/merchant/backup").then((r) => setItems(r.items)).catch(() => {});
  useEffect(() => { load(); }, []);

  return (
    <Shell>
      {msg && <div className="notice" style={{ marginBottom: 12, background: "var(--green-50)", color: "var(--green-700)" }}>{msg}</div>}
      <div className="dash-bar">
        <button type="button" className="sc-btn primary" onClick={async () => { await api("/v1/merchant/backup/run", { method: "POST" }); setMsg("Backup created."); load(); }}>
          Run Manual Backup
        </button>
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Date</th><th>Kind</th><th>Status</th><th>Off-site</th><th>Action</th></tr></thead>
          <tbody>
            {items.map((b) => (
              <tr key={b.id}>
                <td>{new Date(b.createdAt).toLocaleString()}</td>
                <td>{b.kind}</td>
                <td><span className={`pill ${b.status === "success" ? "green" : "amber"}`}>{b.status}</span></td>
                <td>{b.offsiteConfirmed ? "Confirmed" : "Local only"}</td>
                <td>
                  <button type="button" className="sc-btn" onClick={async () => {
                    await api(`/v1/merchant/backup/${b.id}/restore`, { method: "POST" });
                    setMsg("Pre-restore safety backup created & restore completed.");
                    load();
                  }}>Restore</button>
                </td>
              </tr>
            ))}
            {items.length === 0 && <tr><td colSpan={5} style={{ color: "var(--muted)" }}>No backups yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}
