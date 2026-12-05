"use client";
import { formatBDT } from "@isp/domain";
import { useEffect, useState } from "react";
import { Shell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDisplayDate } from "../../lib/format";

export default function DuePage() {
  const [items, setItems] = useState<{ id: string; code: string; name: string; phone: string; pppoeUsername: string; duePaisa: number; overdueDays: number; ageingBucket: string; promiseUntil: string | null }[]>([]);

  useEffect(() => {
    api<{ items: typeof items }>("/v1/merchant/billing/due").then((r) => setItems(r.items)).catch(() => {});
  }, []);

  return (
    <Shell>
      <div className="card">
        <h3>Due & Ageing Report</h3>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Code</th><th>Name</th><th>PPPoE</th><th>Phone</th><th>Due</th><th>Overdue Days</th><th>Bucket</th><th>Promise Date</th></tr></thead>
            <tbody>
              {items.map((c) => (
                <tr key={c.id}>
                  <td>{c.code}</td><td>{c.name}</td><td>{c.pppoeUsername}</td><td>{c.phone}</td>
                  <td>{formatBDT(Number(c.duePaisa))}</td><td>{c.overdueDays}</td>
                  <td><span className="pill amber">{c.ageingBucket}</span></td>
                  <td>{formatDisplayDate(c.promiseUntil)}</td>
                </tr>
              ))}
              {items.length === 0 && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>No due clients.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </Shell>
  );
}
