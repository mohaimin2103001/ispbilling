"use client";
import { formatBDT } from "@isp/domain";
import { useEffect, useState } from "react";
import { Shell } from "../../components/Shell";
import { api } from "../../lib/api";

export default function PackagesPage() {
  const [items, setItems] = useState<{ id: string; name: string; pricePaisa: number; realSpeedMbps: number; displaySpeedMbps: number; bdixSpeedMbps: number | null; mikrotikProfile: string; quotaType: string }[]>([]);

  useEffect(() => {
    api<{ items: typeof items }>("/v1/merchant/packages").then((r) => setItems(r.items)).catch(() => {});
  }, []);

  return (
    <Shell>
      <div className="card">
        <h3>Packages (Synced from MikroTik)</h3>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Name</th><th>Price</th><th>Real Speed</th><th>Display Speed</th><th>BDIX</th><th>MikroTik Profile</th><th>Quota</th></tr></thead>
            <tbody>
              {items.map((p) => (
                <tr key={p.id}>
                  <td><strong>{p.name}</strong></td>
                  <td>{formatBDT(Number(p.pricePaisa))}</td>
                  <td>{p.realSpeedMbps} Mbps</td>
                  <td>{p.displaySpeedMbps} Mbps</td>
                  <td>{p.bdixSpeedMbps ? `${p.bdixSpeedMbps} Mbps` : "—"}</td>
                  <td><code>{p.mikrotikProfile}</code></td>
                  <td>{p.quotaType}</td>
                </tr>
              ))}
              {items.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>No packages yet. Sync from MikroTik.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </Shell>
  );
}
