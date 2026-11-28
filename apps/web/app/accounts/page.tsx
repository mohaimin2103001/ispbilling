"use client";
import { formatBDT } from "@isp/domain";
import { useState, type FormEvent } from "react";
import { Shell } from "../../components/Shell";
import { api } from "../../lib/api";
import { useApi } from "../../lib/useApi";

const thisMonth = () => new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 7);

export default function AccountsPage() {
  const [month, setMonth] = useState(thisMonth());
  const summary = useApi<{ incomePaisa: number; expensePaisa: number; netPaisa: number }>(`/v1/merchant/accounts/summary?month=${month}`);
  const exp = useApi<{ totalPaisa: number; byCategory: { category: string; totalPaisa: number }[] }>(`/v1/merchant/accounts/expenses?month=${month}`);
  const cats = useApi<{ items: { id: string; name: string }[] }>("/v1/merchant/accounts/categories");
  const [msg, setMsg] = useState<string | null>(null);

  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    try {
      await api("/v1/merchant/accounts/expenses", {
        method: "POST",
        json: { categoryId: f.get("categoryId"), amountTaka: Number(f.get("amountTaka")), spentOn: f.get("spentOn"), note: f.get("note") || undefined },
      });
      summary.reload();
      exp.reload();
    } catch (ex) {
      setMsg((ex as Error).message);
    }
  }
  async function addCategory() {
    const name = window.prompt("খাতের নাম");
    if (!name) return;
    await api("/v1/merchant/accounts/categories", { method: "POST", json: { name } }).catch((e: Error) => setMsg(e.message));
    cats.reload();
  }

  return (
    <Shell>
      <div className="toolbar"><input type="month" value={month} onChange={(e) => setMonth(e.target.value)} style={{ maxWidth: 200 }} /></div>
      <div className="stats">
        <div className="stat"><div className="label">আয় (কালেকশন)</div><div className="num">{formatBDT(summary.data?.incomePaisa ?? 0)}</div></div>
        <div className="stat"><div className="label">খরচ</div><div className="num">{formatBDT(summary.data?.expensePaisa ?? 0)}</div></div>
        <div className="stat"><div className="label">নিট</div><div className="num">{formatBDT(summary.data?.netPaisa ?? 0)}</div></div>
      </div>
      <form className="card form" onSubmit={add} style={{ marginBottom: 16 }}>
        <h3>খরচ এন্ট্রি</h3>
        <label>খাত
          <select name="categoryId" required>{(cats.data?.items ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
        </label>
        <button type="button" className="sc-btn" onClick={addCategory}>+ নতুন খাত</button>
        <label>পরিমাণ (৳)<input name="amountTaka" type="number" min="1" step="any" required /></label>
        <label>তারিখ<input name="spentOn" type="date" required defaultValue={new Date().toISOString().slice(0, 10)} /></label>
        <label>নোট<input name="note" /></label>
        <button className="sc-btn primary" type="submit">সংরক্ষণ</button>
      </form>
      {msg && <div className="error" style={{ marginBottom: 12 }}>{msg}</div>}
      <div className="table-wrap">
        <table>
          <thead><tr><th>খাত</th><th>মোট</th></tr></thead>
          <tbody>
            {(exp.data?.byCategory ?? []).map((c) => <tr key={c.category}><td>{c.category}</td><td>{formatBDT(c.totalPaisa)}</td></tr>)}
            {exp.data && exp.data.byCategory.length === 0 && <tr><td colSpan={2} style={{ color: "var(--muted)" }}>এই মাসে কোনো খরচ নেই</td></tr>}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}
