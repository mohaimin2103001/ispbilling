"use client";
import { useState, type FormEvent } from "react";
import { Shell } from "../../components/Shell";
import { api } from "../../lib/api";
import { useApi } from "../../lib/useApi";

interface Row { id: string; name: string; parent: string | null; unit: string; balance: string; lowStockAt: string; low: boolean }

export default function InventoryPage() {
  const { data, error, reload } = useApi<{ items: Row[] }>("/v1/merchant/inventory/stock");
  const [msg, setMsg] = useState<string | null>(null);

  async function addType(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    try {
      await api("/v1/merchant/inventory/types", {
        method: "POST",
        json: { name: f.get("name"), unit: f.get("unit"), parentId: f.get("parentId") || undefined, lowStockAt: Number(f.get("lowStockAt") || 0) },
      });
      e.currentTarget.reset();
      reload();
    } catch (ex) {
      setMsg((ex as Error).message);
    }
  }

  async function move(r: Row, reason: "purchase" | "issue" | "return") {
    const qty = Number(window.prompt(`${r.name} — পরিমাণ (${r.unit})`));
    if (!(qty > 0)) return;
    const unitCostTaka = reason === "purchase" ? Number(window.prompt("প্রতি ইউনিটের দাম (৳)") || 0) : undefined;
    try {
      const out = await api<{ balance: number; lowStock: boolean }>("/v1/merchant/inventory/move", {
        method: "POST",
        json: { itemTypeId: r.id, qty, reason, ...(unitCostTaka !== undefined ? { unitCostTaka } : {}) },
      });
      setMsg(`স্টক এখন ${out.balance}${out.lowStock ? " — কম স্টক!" : ""}`);
      reload();
    } catch (ex) {
      setMsg((ex as Error).message);
    }
  }

  const tops = (data?.items ?? []).filter((r) => !r.parent);
  return (
    <Shell>
      <form className="card form" onSubmit={addType} style={{ marginBottom: 16 }}>
        <h3>নতুন টাইপ / সাব-টাইপ</h3>
        <label>নাম<input name="name" required /></label>
        <label>একক<select name="unit"><option>pcs</option><option>meter</option><option>packet</option><option>box</option></select></label>
        <label>প্যারেন্ট (সাব-টাইপ হলে)
          <select name="parentId"><option value="">— নেই (টপ লেভেল) —</option>{tops.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
        </label>
        <label>কম স্টকের সীমা<input name="lowStockAt" type="number" min={0} step="any" /></label>
        <button className="sc-btn primary" type="submit">যোগ করুন</button>
      </form>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {error && <div className="error">{error}</div>}
      <div className="table-wrap">
        <table>
          <thead><tr><th>টাইপ</th><th>সাব-টাইপ</th><th>স্টক</th><th>অবস্থা</th><th /></tr></thead>
          <tbody>
            {(data?.items ?? []).map((r) => (
              <tr key={r.id}>
                <td>{r.parent ?? r.name}</td><td>{r.parent ? r.name : "—"}</td><td>{r.balance} {r.unit}</td>
                <td>{r.low ? <span className="pill red">কম স্টক</span> : <span className="pill green">ঠিক আছে</span>}</td>
                <td style={{ display: "flex", gap: 6 }}>
                  <button className="sc-btn" onClick={() => move(r, "purchase")}>ক্রয়</button>
                  <button className="sc-btn" onClick={() => move(r, "issue")}>ইস্যু</button>
                  <button className="sc-btn" onClick={() => move(r, "return")}>ফেরত</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}
