"use client";
import { useEffect, useState } from "react";
import { Shell } from "../../components/Shell";
import { api } from "../../lib/api";

interface RouterRow {
  id: string;
  name: string;
  host: string;
  apiPort: number;
  status: string;
  lastSyncAt: string | null;
  lastSyncStatus: string;
  totalUsers: number;
  onlineUsers: number;
  offlineUsers: number;
}

export default function MikrotikPage() {
  const [routers, setRouters] = useState<RouterRow[]>([]);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api<{ items: RouterRow[] }>("/v1/merchant/routers")
      .then((r) => setRouters(r.items))
      .catch((e: Error) => setErr(e.message));
  }, []);

  return (
    <Shell>
      {err && <div className="error">{err}</div>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Host : Port</th>
              <th>Status</th>
              <th>Last Sync</th>
              <th>Total / Online / Offline</th>
            </tr>
          </thead>
          <tbody>
            {routers.map((r) => (
              <tr key={r.id}>
                <td>{r.name}</td>
                <td>{r.host}:{r.apiPort}</td>
                <td><span className={`pill ${r.status === "online" ? "green" : "gray"}`}>{r.status}</span></td>
                <td>{r.lastSyncAt ? new Date(r.lastSyncAt).toLocaleString() : "Never synced"}</td>
                <td>{r.lastSyncAt ? `${r.totalUsers} / ${r.onlineUsers} / ${r.offlineUsers}` : "—"}</td>
              </tr>
            ))}
            {routers.length === 0 && (
              <tr><td colSpan={5} style={{ color: "var(--muted)" }}>No routers configured.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}
