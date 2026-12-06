"use client";
import { useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { t } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

interface Row { id: string; name: string; parent: string | null; unit: string; balance: string; lowStockAt: string; low: boolean }

export default function InventoryPage() {
  const { lang } = useAppShell();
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
    const qty = Number(window.prompt(`${r.name} — ${t(lang, "qtyLabel")} (${r.unit})`));
    if (!(qty > 0)) return;
    const unitCostTaka = reason === "purchase" ? Number(window.prompt(t(lang, "unitCostPrompt")) || 0) : undefined;
    try {
      const out = await api<{ balance: number; lowStock: boolean }>("/v1/merchant/inventory/move", {
        method: "POST",
        json: { itemTypeId: r.id, qty, reason, ...(unitCostTaka !== undefined ? { unitCostTaka } : {}) },
      });
      setMsg(`${t(lang, "stockNowMsg")} ${out.balance}${out.lowStock ? ` — ${t(lang, "lowStockBadge")}!` : ""}`);
      reload();
    } catch (ex) {
      setMsg((ex as Error).message);
    }
  }

  const tops = (data?.items ?? []).filter((r) => !r.parent);
  return (
    <Shell>
      <form className="card form" onSubmit={addType} style={{ marginBottom: 16 }}>
        <h3>{t(lang, "newItemTypeTitle")}</h3>
        <label>{t(lang, "nameCol")}<input name="name" required /></label>
        <label>{t(lang, "unitLabel")}<select name="unit"><option>pcs</option><option>meter</option><option>packet</option><option>box</option></select></label>
        <label>{t(lang, "parentOptionalLabel")}
          <select name="parentId"><option value="">{t(lang, "noneTopLevel")}</option>{tops.map((tItem) => <option key={tItem.id} value={tItem.id}>{tItem.name}</option>)}</select>
        </label>
        <label>{t(lang, "lowStockLimitLabel")}<input name="lowStockAt" type="number" min={0} step="any" /></label>
        <button className="sc-btn primary" type="submit">{t(lang, "addBtn")}</button>
      </form>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {error && <div className="error">{error}</div>}
      <div className="table-wrap">
        <table>
          <thead><tr><th>{t(lang, "typeCol")}</th><th>{t(lang, "subTypeCol")}</th><th>{t(lang, "stockCol")}</th><th>{t(lang, "statusCol")}</th><th /></tr></thead>
          <tbody>
            {(data?.items ?? []).map((r) => (
              <tr key={r.id}>
                <td>{r.parent ?? r.name}</td><td>{r.parent ? r.name : "—"}</td><td>{r.balance} {r.unit}</td>
                <td>{r.low ? <span className="pill red">{t(lang, "lowStockBadge")}</span> : <span className="pill green">{t(lang, "okBadge")}</span>}</td>
                <td style={{ display: "flex", gap: 6 }}>
                  <button className="sc-btn" onClick={() => move(r, "purchase")}>{t(lang, "purchaseBtn")}</button>
                  <button className="sc-btn" onClick={() => move(r, "issue")}>{t(lang, "issueBtn")}</button>
                  <button className="sc-btn" onClick={() => move(r, "return")}>{t(lang, "returnBtn")}</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}
