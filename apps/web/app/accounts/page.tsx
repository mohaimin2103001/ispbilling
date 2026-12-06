"use client";
import { formatBDT } from "@isp/domain";
import { useState, type FormEvent } from "react";
import { DateInput } from "../../components/DateInput";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

const thisMonth = () => new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 7);

export default function AccountsPage() {
  const { lang } = useAppShell();
  const [month, setMonth] = useState(thisMonth());
  const summary = useApi<{ incomePaisa: number; expensePaisa: number; netPaisa: number }>(`/v1/merchant/accounts/summary?month=${month}`);
  const exp = useApi<{ totalPaisa: number; byCategory: { category: string; totalPaisa: number }[] }>(`/v1/merchant/accounts/expenses?month=${month}`);
  const cats = useApi<{ items: { id: string; name: string }[] }>("/v1/merchant/accounts/categories");
  const cashBalances = useApi<{ items: { employeeId: string; fullName: string; givenPaisa: number; collectedPaisa: number; expensePaisa: number; depositedPaisa: number; inHandPaisa: number }[] }>("/v1/merchant/accounts/cash-balances");
  const deposits = useApi<{ items: { id: string; fullName: string; amountPaisa: number; method: string; status: string; createdAt: string }[] }>("/v1/merchant/accounts/deposits");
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
    const name = window.prompt(t(lang, "categoryPrompt"));
    if (!name) return;
    await api("/v1/merchant/accounts/categories", { method: "POST", json: { name } }).catch((e: Error) => setMsg(e.message));
    cats.reload();
  }

  return (
    <Shell>
      <div className="toolbar"><input type="month" value={month} onChange={(e) => setMonth(e.target.value)} style={{ maxWidth: 200 }} /></div>
      <div className="stats">
        <div className="stat"><div className="label">{t(lang, "incomeLabel")}</div><div className="num">{formatBDT(summary.data?.incomePaisa ?? 0)}</div></div>
        <div className="stat"><div className="label">{t(lang, "expenseLabel")}</div><div className="num">{formatBDT(summary.data?.expensePaisa ?? 0)}</div></div>
        <div className="stat"><div className="label">{t(lang, "netLabel")}</div><div className="num">{formatBDT(summary.data?.netPaisa ?? 0)}</div></div>
      </div>
      <form className="card form" onSubmit={add} style={{ marginBottom: 16 }}>
        <h3>{t(lang, "expenseEntryTitle")}</h3>
        <label>{t(lang, "categoryCol")}
          <select name="categoryId" required>{(cats.data?.items ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
        </label>
        <button type="button" className="sc-btn" onClick={addCategory}>{t(lang, "addCategoryBtn")}</button>
        <label>{t(lang, "amountTakaLabel")}<input name="amountTaka" type="number" min="1" step="any" required /></label>
        <label>{t(lang, "dateLabel")}<DateInput name="spentOn" required defaultValue={new Date().toISOString().slice(0, 10)} /></label>
        <label>{t(lang, "noteLabel")}<input name="note" /></label>
        <button className="sc-btn primary" type="submit">{t(lang, "save")}</button>
      </form>
      {msg && <div className="error" style={{ marginBottom: 12 }}>{msg}</div>}
      <div className="table-wrap" style={{ marginBottom: 16 }}>
        <table>
          <thead><tr><th>{t(lang, "categoryCol")}</th><th>{t(lang, "totalLabel")}</th></tr></thead>
          <tbody>
            {(exp.data?.byCategory ?? []).map((c) => <tr key={c.category}><td>{c.category}</td><td>{formatBDT(c.totalPaisa)}</td></tr>)}
            {exp.data && exp.data.byCategory.length === 0 && <tr><td colSpan={2} style={{ color: "var(--muted)" }}>{t(lang, "noExpenseMonth")}</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <h3>{t(lang, "employeeCashTitle")}</h3>
        <div className="table-wrap">
          <table>
            <thead><tr><th>{t(lang, "fullName")}</th><th>{t(lang, "givenByMerchantCol")}</th><th>{t(lang, "collectedRechargeCol")}</th><th>{t(lang, "expenseLabel")}</th><th>{t(lang, "depositedCol")}</th><th>{t(lang, "inHandCol")}</th></tr></thead>
            <tbody>
              {(cashBalances.data?.items ?? []).map((cb) => (
                <tr key={cb.employeeId}>
                  <td>{cb.fullName}</td>
                  <td>{formatBDT(cb.givenPaisa)}</td>
                  <td>{formatBDT(cb.collectedPaisa)}</td>
                  <td>{formatBDT(cb.expensePaisa)}</td>
                  <td>{formatBDT(cb.depositedPaisa)}</td>
                  <td><strong>{formatBDT(cb.inHandPaisa)}</strong></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 8 }}>{t(lang, "cashCheckFormula")}</div>
      </div>

      <div className="card">
        <h3>{t(lang, "depositRequestsTitle")}</h3>
        <div className="table-wrap">
          <table>
            <thead><tr><th>{t(lang, "fullName")}</th><th>{t(lang, "amountTakaLabel")}</th><th>{t(lang, "paymentMethodLabel")}</th><th>{t(lang, "timeCol")}</th><th>{t(lang, "statusCol")}</th><th>{t(lang, "actionCol")}</th></tr></thead>
            <tbody>
              {(deposits.data?.items ?? []).map((d) => (
                <tr key={d.id}>
                  <td>{d.fullName}</td>
                  <td>{formatBDT(Number(d.amountPaisa))}</td>
                  <td>{d.method}</td>
                  <td>{new Date(d.createdAt).toLocaleTimeString(lang === "bn" ? "bn-BD" : "en-GB")}</td>
                  <td><span className={`pill ${d.status === "approved" ? "green" : d.status === "rejected" ? "red" : "amber"}`}>{formatStatusLabel(d.status, lang)}</span></td>
                  <td>
                    {d.status === "pending" && (
                      <button type="button" className="sc-btn primary" onClick={async () => {
                        await api(`/v1/merchant/accounts/deposits/${d.id}/resolve`, { method: "POST", json: { decision: "approve" } });
                        deposits.reload();
                        cashBalances.reload();
                      }}>{t(lang, "approveBtn")}</button>
                    )}
                  </td>
                </tr>
              ))}
              {deposits.data && deposits.data.items.length === 0 && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "noDepositRequests")}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </Shell>
  );
}
