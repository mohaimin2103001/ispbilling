"use client";
import { formatBDT } from "@isp/domain";
import { useState } from "react";
import { Shell } from "../../components/Shell";
import { api } from "../../lib/api";
import { useApi, uuid } from "../../lib/useApi";

interface Row { id: string; code: string; name: string; pppoeUsername: string; duePaisa: string | number }

export default function CollectPage() {
  const [q, setQ] = useState("");
  const { data, error, reload } = useApi<{ items: Row[] }>(`/v1/merchant/clients?due=true${q ? `&q=${encodeURIComponent(q)}` : ""}`);
  const [msg, setMsg] = useState<string | null>(null);
  const [inflight, setInflight] = useState<Set<string>>(new Set());

  async function collect(c: Row, method: "cash" | "bkash" | "nagad") {
    if (inflight.has(c.id)) return; // one request per client at a time, so a double-click cannot post twice
    let trxId: string | undefined;
    if (method !== "cash") {
      trxId = window.prompt("TrxID") ?? undefined;
      if (!trxId) return;
    }
    setInflight((s) => new Set(s).add(c.id));
    try {
      const r = await api<{ allocated: number; advance: number; reactivated: boolean }>("/v1/merchant/billing/collect", {
        method: "POST",
        idempotencyKey: uuid(),
        json: { clientId: c.id, amountTaka: Number(c.duePaisa) / 100, method, ...(trxId ? { trxId } : {}) },
      });
      setMsg(`${c.name}: ${formatBDT(r.allocated)} জমা হয়েছে${r.reactivated ? " · লাইন চালু" : ""}`);
      reload();
    } catch (e) {
      setMsg(`ব্যর্থ: ${(e as Error).message}`);
    } finally {
      setInflight((s) => {
        const n = new Set(s);
        n.delete(c.id);
        return n;
      });
    }
  }

  return (
    <Shell>
      <div className="toolbar"><input placeholder="খুঁজুন…" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {error && <div className="error">{error}</div>}
      <div className="table-wrap">
        <table>
          <thead><tr><th>Code</th><th>নাম</th><th>PPPoE</th><th>বকেয়া</th><th>কালেকশন</th></tr></thead>
          <tbody>
            {(data?.items ?? []).map((c) => (
              <tr key={c.id}>
                <td>{c.code}</td><td>{c.name}</td><td>{c.pppoeUsername}</td><td>{formatBDT(Number(c.duePaisa))}</td>
                <td style={{ display: "flex", gap: 6 }}>
                  {(["cash", "bkash", "nagad"] as const).map((m) => <button key={m} className="sc-btn" disabled={inflight.has(c.id)} onClick={() => collect(c, m)}>{m}</button>)}
                </td>
              </tr>
            ))}
            {data && data.items.length === 0 && <tr><td colSpan={5} style={{ color: "var(--muted)" }}>কোনো বকেয়া নেই</td></tr>}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}
