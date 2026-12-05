"use client";
import { formatBDT } from "@isp/domain";
import { useEffect, useState } from "react";
import { Shell } from "../../components/Shell";
import { api } from "../../lib/api";

export default function HierarchyPage() {
  const [pops, setPops] = useState<{ popId: string; popName: string; clientCount: number; totalDuePaisa: number; totalCollectionPaisa: number }[]>([]);
  const [branches, setBranches] = useState<{ id: string; name: string }[]>([]);

  useEffect(() => {
    api<{ items: typeof pops }>("/v1/merchant/hierarchy/accounting").then((r) => setPops(r.items)).catch(() => {});
    api<{ items: typeof branches }>("/v1/merchant/hierarchy/branches").then((r) => setBranches(r.items)).catch(() => {});
  }, []);

  return (
    <Shell>
      <div className="card" style={{ marginBottom: 16 }}>
        <h3>Branches</h3>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {branches.map((b) => <span key={b.id} className="pill green">{b.name}</span>)}
          {branches.length === 0 && <span style={{ color: "var(--muted)" }}>No branches loaded.</span>}
        </div>
      </div>

      <div className="card">
        <h3>POP / Zone / Area Accounting</h3>
        <div className="table-wrap">
          <table>
            <thead><tr><th>POP Name</th><th>Clients</th><th>Total Collection</th><th>Total Due</th></tr></thead>
            <tbody>
              {pops.map((p) => (
                <tr key={p.popId}>
                  <td>{p.popName}</td><td>{p.clientCount}</td>
                  <td>{formatBDT(Number(p.totalCollectionPaisa))}</td>
                  <td>{formatBDT(Number(p.totalDuePaisa))}</td>
                </tr>
              ))}
              {pops.length === 0 && <tr><td colSpan={4} style={{ color: "var(--muted)" }}>No POPs found.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </Shell>
  );
}
