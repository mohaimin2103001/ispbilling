"use client";
import { formatBDT } from "@isp/domain";
import { useState } from "react";
import { Shell } from "../../components/Shell";
import { api } from "../../lib/api";
import { useApi } from "../../lib/useApi";

interface Transfer { id: string; provider: string; trxId: string; senderMsisdn: string | null; reference: string | null; amountPaisa: string | number; createdAt: string }
interface Client { id: string; code: string; name: string; pppoeUsername: string }

export default function UnmatchedPage() {
  const { data, error, reload } = useApi<{ items: Transfer[] }>("/v1/merchant/payments/unmatched");
  const [pick, setPick] = useState<Record<string, string>>({});
  const [q, setQ] = useState("");
  const results = useApi<{ items: Client[] }>(q.length >= 3 ? `/v1/merchant/clients?q=${encodeURIComponent(q)}` : null);
  const [msg, setMsg] = useState<string | null>(null);

  async function assign(t: Transfer) {
    const clientId = pick[t.id];
    if (!clientId) return;
    try {
      await api(`/v1/merchant/payments/unmatched/${t.id}/assign`, { method: "POST", json: { clientId } });
      setMsg("পেমেন্ট ক্লায়েন্টের বিলে যুক্ত হয়েছে");
      reload();
    } catch (e) {
      setMsg(`ব্যর্থ: ${(e as Error).message}`);
    }
  }

  return (
    <Shell>
      <p style={{ color: "var(--muted)" }}>স্বয়ংক্রিয়ভাবে মেলেনি এমন Send Money। ক্লায়েন্ট বেছে নিয়ে বিলে যুক্ত করুন।</p>
      <div className="toolbar"><input placeholder="ক্লায়েন্ট খুঁজুন (৩+ অক্ষর)" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {error && <div className="error">{error}</div>}
      <div className="table-wrap">
        <table>
          <thead><tr><th>Provider</th><th>TrxID</th><th>প্রেরক</th><th>Reference</th><th>পরিমাণ</th><th>ক্লায়েন্ট</th><th /></tr></thead>
          <tbody>
            {(data?.items ?? []).map((t) => (
              <tr key={t.id}>
                <td>{t.provider}</td><td>{t.trxId}</td><td>{t.senderMsisdn ?? "—"}</td><td>{t.reference ?? "—"}</td>
                <td>{formatBDT(Number(t.amountPaisa))}</td>
                <td>
                  <select value={pick[t.id] ?? ""} onChange={(e) => setPick({ ...pick, [t.id]: e.target.value })}>
                    <option value="">বাছুন…</option>
                    {(results.data?.items ?? []).map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name} · {c.pppoeUsername}</option>)}
                  </select>
                </td>
                <td><button className="sc-btn primary" disabled={!pick[t.id]} onClick={() => assign(t)}>যুক্ত করুন</button></td>
              </tr>
            ))}
            {data && data.items.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>সব মিলে গেছে</td></tr>}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}
