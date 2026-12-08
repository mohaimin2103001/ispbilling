"use client";
import { formatBDT } from "@isp/domain";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { DateInput } from "../../components/DateInput";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

const thisMonth = () => new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 7);

interface BankAccount {
  id: string;
  accountName: string;
  accountNo: string;
  bankName: string;
  branchName: string;
  status: "active" | "inactive";
  openingBalancePaisa: number;
  balancePaisa: number;
}

interface StatementRow {
  id: string;
  bankAccountId: string;
  accountName: string;
  bankName: string;
  kind: string;
  amountPaisa: number;
  counterAccountName?: string | null;
  reference?: string | null;
  note?: string | null;
  occurredOn: string;
  actorName?: string | null;
}

export default function AccountsPage() {
  const { lang } = useAppShell();
  const [tab, setTab] = useState<"banks" | "expenses" | "statement" | "transfer" | "income">("banks");
  const [month, setMonth] = useState(thisMonth());

  const summary = useApi<{ incomePaisa: number; expensePaisa: number; netPaisa: number; cashBalancePaisa?: number }>(`/v1/merchant/accounts/summary?month=${month}`);
  const exp = useApi<{
    totalPaisa: number;
    byCategory: { category: string; totalPaisa: number }[];
    items?: { id: string; category: string; amountPaisa: number; spentOn: string; note: string | null; branchName: string | null; accountType: string; bankName: string | null }[];
  }>(`/v1/merchant/accounts/expenses?month=${month}`);
  const cats = useApi<{ items: { id: string; name: string }[] }>("/v1/merchant/accounts/categories");
  const cashBalances = useApi<{ items: { employeeId: string; fullName: string; givenPaisa: number; collectedPaisa: number; expensePaisa: number; depositedPaisa: number; inHandPaisa: number }[] }>("/v1/merchant/accounts/cash-balances");
  const deposits = useApi<{ items: { id: string; fullName: string; amountPaisa: number; method: string; status: string; createdAt: string }[] }>("/v1/merchant/accounts/deposits");

  const [banks, setBanks] = useState<BankAccount[]>([]);
  const [statement, setStatement] = useState<StatementRow[]>([]);
  const [stmtBankFilter, setStmtBankFilter] = useState("");
  const [showAddBank, setShowAddBank] = useState(false);

  // Add Bank form fields (Point 34)
  const [accountName, setAccountName] = useState("");
  const [accountNo, setAccountNo] = useState("");
  const [bankName, setBankName] = useState("");
  const [branchName, setBranchName] = useState("");
  const [bankStatus, setBankStatus] = useState<"active" | "inactive">("active");
  const [openingTaka, setOpeningTaka] = useState("0");

  // Fund transfer form
  const [fromAcc, setFromAcc] = useState("");
  const [toAcc, setToAcc] = useState("");
  const [trAmt, setTrAmt] = useState("");
  const [trRef, setTrRef] = useState("");
  const [trNote, setTrNote] = useState("");

  // Bank Income form
  const [incAcc, setIncAcc] = useState("");
  const [incAmt, setIncAmt] = useState("");
  const [incRef, setIncRef] = useState("");
  const [incNote, setIncNote] = useState("");

  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const loadBanks = useCallback(() => {
    api<{ items: BankAccount[] }>("/v1/merchant/accounts/banks")
      .then((r) => {
        setBanks(r.items);
        if (r.items[0] && !fromAcc) setFromAcc(r.items[0].id);
        if (r.items[1] && !toAcc) setToAcc(r.items[1].id);
        if (r.items[0] && !incAcc) setIncAcc(r.items[0].id);
      })
      .catch(() => {});
  }, [fromAcc, toAcc, incAcc]);

  const loadStatement = useCallback(() => {
    const qs = stmtBankFilter ? `?bankAccountId=${stmtBankFilter}` : "";
    api<{ items: StatementRow[] }>(`/v1/merchant/accounts/statement${qs}`)
      .then((r) => setStatement(r.items))
      .catch(() => {});
  }, [stmtBankFilter]);

  useEffect(() => { loadBanks(); }, [loadBanks]);
  useEffect(() => { if (tab === "statement") loadStatement(); }, [tab, loadStatement]);

  const submitAddBank = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      await api("/v1/merchant/accounts/banks", {
        method: "POST",
        json: {
          accountName,
          accountNo,
          bankName,
          branchName,
          status: bankStatus,
          openingBalanceTaka: Number(openingTaka) || 0,
        },
      });
      setShowAddBank(false);
      setAccountName(""); setAccountNo(""); setBankName(""); setBranchName(""); setOpeningTaka("0");
      setMsg("Bank account created ✓");
      loadBanks();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Failed");
    }
  };

  async function addExpense(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setErr(null);
    try {
      await api("/v1/merchant/accounts/expenses", {
        method: "POST",
        json: { categoryId: f.get("categoryId"), amountTaka: Number(f.get("amountTaka")), spentOn: f.get("spentOn"), note: f.get("note") || undefined },
      });
      summary.reload();
      exp.reload();
      setMsg("Expense recorded ✓");
    } catch (ex) {
      setErr((ex as Error).message);
    }
  }

  async function addCategory() {
    const name = window.prompt(t(lang, "categoryPrompt"));
    if (!name) return;
    await api("/v1/merchant/accounts/categories", { method: "POST", json: { name } }).catch((e: Error) => setErr(e.message));
    cats.reload();
  }

  const submitFundTransfer = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      await api("/v1/merchant/accounts/fund-transfers", {
        method: "POST",
        json: { fromAccountId: fromAcc, toAccountId: toAcc, amountTaka: Number(trAmt), reference: trRef || undefined, note: trNote || undefined },
      });
      setMsg("Fund transfer completed ✓");
      setTrAmt(""); setTrRef(""); setTrNote("");
      loadBanks();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Transfer failed");
    }
  };

  const submitIncome = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      await api("/v1/merchant/accounts/income", {
        method: "POST",
        json: { bankAccountId: incAcc, amountTaka: Number(incAmt), reference: incRef || undefined, note: incNote || undefined },
      });
      setMsg("Income recorded ✓");
      setIncAmt(""); setIncRef(""); setIncNote("");
      loadBanks();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Failed");
    }
  };

  const totalBankBalance = banks.reduce((s, b) => s + b.balancePaisa, 0);

  return (
    <Shell>
      {/* Points 33 & 34: Bank Accounts, Expenses, Account Statement, Fund Transfer, Income */}
      <div className="toolbar" style={{ alignItems: "center" }}>
        <button type="button" className={`sc-btn ${tab === "banks" ? "primary" : ""}`} onClick={() => setTab("banks")}>{t(lang, "bankAccountsTab")}</button>
        <button type="button" className={`sc-btn ${tab === "expenses" ? "primary" : ""}`} onClick={() => setTab("expenses")}>{t(lang, "expensesTab")}</button>
        <button type="button" className={`sc-btn ${tab === "statement" ? "primary" : ""}`} onClick={() => setTab("statement")}>{t(lang, "statementTab")}</button>
        <button type="button" className={`sc-btn ${tab === "transfer" ? "primary" : ""}`} onClick={() => setTab("transfer")}>{t(lang, "fundTransferTab")}</button>
        <button type="button" className={`sc-btn ${tab === "income" ? "primary" : ""}`} onClick={() => setTab("income")}>{t(lang, "incomeTab")}</button>
        <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} style={{ maxWidth: 180, marginLeft: "auto" }} />
      </div>

      <div className="stats">
        <div className="stat"><div className="label">{t(lang, "incomeLabel")} ({formatNum(month, lang)})</div><div className="num">{formatMoney(summary.data?.incomePaisa ?? 0, lang)}</div></div>
        <div className="stat"><div className="label">{t(lang, "expenseLabel")} ({formatNum(month, lang)})</div><div className="num">{formatMoney(summary.data?.expensePaisa ?? 0, lang)}</div></div>
        <div className="stat"><div className="label">{t(lang, "netLabel")}</div><div className="num">{formatMoney(summary.data?.netPaisa ?? 0, lang)}</div></div>
        <div className="stat"><div className="label">{t(lang, "cashMethod")}</div><div className="num" style={{ color: "var(--green-600)" }}>{formatMoney(summary.data?.cashBalancePaisa ?? 0, lang)}</div></div>
        <div className="stat"><div className="label">{t(lang, "bankAccountsTab")}</div><div className="num" style={{ color: "var(--green-600)" }}>{formatMoney(totalBankBalance, lang)}</div></div>
      </div>

      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      {/* TAB 1: Bank Accounts (SL, Account Name, Account No, Bank Name, Branch Name, Opening Balance, Balance, Action) */}
      {tab === "banks" && (
        <div className="card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
            <h3>{t(lang, "bankAccountsTab")} ({banks.length})</h3>
            <button type="button" className="sc-btn primary" onClick={() => { setErr(null); setShowAddBank(true); }}>+ Add Bank</button>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>SL</th>
                  <th>Account Name</th>
                  <th>Account No</th>
                  <th>Bank Name</th>
                  <th>Branch Name</th>
                  <th>Opening Balance</th>
                  <th>Balance</th>
                  <th>{t(lang, "statusCol")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {banks.map((b, i) => (
                  <tr key={b.id}>
                    <td>{formatNum(i + 1, lang)}</td>
                    <td><strong>{b.accountName}</strong></td>
                    <td><code>{b.accountNo}</code></td>
                    <td>{b.bankName}</td>
                    <td>{b.branchName || "—"}</td>
                    <td>{formatMoney(b.openingBalancePaisa, lang)}</td>
                    <td style={{ fontWeight: 800, color: "var(--green-600)" }}>{formatMoney(b.balancePaisa, lang)}</td>
                    <td><span className={`pill ${b.status === "active" ? "green" : "gray"}`}>{b.status}</span></td>
                    <td>
                      <button
                        type="button"
                        className="sc-btn"
                        onClick={async () => {
                          await api(`/v1/merchant/accounts/banks/${b.id}`, {
                            method: "PATCH",
                            json: { status: b.status === "active" ? "inactive" : "active" },
                          });
                          loadBanks();
                        }}
                      >
                        {b.status === "active" ? "Deactivate" : "Activate"}
                      </button>
                    </td>
                  </tr>
                ))}
                {banks.length === 0 && <tr><td colSpan={9} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 2: Expenses & Employee Cash */}
      {tab === "expenses" && (
        <>
          <form className="card form" onSubmit={addExpense} style={{ marginBottom: 16 }}>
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

          <div className="table-wrap" style={{ marginBottom: 16 }}>
            <table>
              <thead><tr><th>{t(lang, "categoryCol")}</th><th>{t(lang, "totalLabel")}</th></tr></thead>
              <tbody>
                {(exp.data?.byCategory ?? []).map((c) => <tr key={c.category}><td>{c.category}</td><td>{formatMoney(c.totalPaisa, lang)}</td></tr>)}
                {exp.data && exp.data.byCategory.length === 0 && <tr><td colSpan={2} style={{ color: "var(--muted)" }}>{t(lang, "noExpenseMonth")}</td></tr>}
              </tbody>
            </table>
          </div>

          {exp.data?.items && exp.data.items.length > 0 && (
            <div className="table-wrap" style={{ marginBottom: 16 }}>
              <table>
                <thead>
                  <tr>
                    <th>{t(lang, "dateLabel")}</th>
                    <th>{t(lang, "categoryCol")}</th>
                    <th>{t(lang, "branchLabel")}</th>
                    <th>{t(lang, "methodCol")}</th>
                    <th>{t(lang, "amountTakaLabel")}</th>
                    <th>{t(lang, "noteLabel")}</th>
                  </tr>
                </thead>
                <tbody>
                  {exp.data.items.map((it) => (
                    <tr key={it.id}>
                      <td>{formatNum(it.spentOn, lang)}</td>
                      <td>{it.category}</td>
                      <td>{it.branchName ?? "—"}</td>
                      <td>{it.accountType === "bank" ? (it.bankName ?? "Bank") : t(lang, "cashMethod")}</td>
                      <td style={{ fontWeight: 700 }}>{formatMoney(it.amountPaisa, lang)}</td>
                      <td>{it.note ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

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
        </>
      )}

      {/* TAB 3: Account Statement */}
      {tab === "statement" && (
        <div className="card">
          <div className="toolbar" style={{ marginBottom: 12 }}>
            <h3 style={{ marginRight: "auto" }}>{t(lang, "statementTab")}</h3>
            <select value={stmtBankFilter} onChange={(e) => setStmtBankFilter(e.target.value)}>
              <option value="">All Bank Accounts</option>
              {banks.map((b) => <option key={b.id} value={b.id}>{b.accountName} ({b.bankName})</option>)}
            </select>
          </div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>{t(lang, "dateLabel")}</th><th>Bank Account</th><th>Kind</th><th>Counterparty / Ref</th><th>{t(lang, "noteLabel")}</th><th>{t(lang, "amountTakaLabel")}</th></tr></thead>
              <tbody>
                {statement.map((s) => (
                  <tr key={s.id}>
                    <td>{s.occurredOn}</td>
                    <td><strong>{s.accountName}</strong> ({s.bankName})</td>
                    <td><span className={`pill ${s.kind.includes("in") || s.kind === "deposit" ? "green" : "amber"}`}>{s.kind}</span></td>
                    <td>{s.counterAccountName ?? s.reference ?? "—"}</td>
                    <td>{s.note ?? "—"}</td>
                    <td style={{ fontWeight: 700 }}>{formatBDT(s.amountPaisa)}</td>
                  </tr>
                ))}
                {statement.length === 0 && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 4: Fund Transfer */}
      {tab === "transfer" && (
        <form className="card form" onSubmit={submitFundTransfer}>
          <h3>{t(lang, "fundTransferTab")}</h3>
          <label>From Account *
            <select required value={fromAcc} onChange={(e) => setFromAcc(e.target.value)}>
              <option value="">Select source…</option>
              {banks.filter((b) => b.status === "active").map((b) => (
                <option key={b.id} value={b.id}>{b.accountName} ({b.bankName}) · {formatBDT(b.balancePaisa)}</option>
              ))}
            </select>
          </label>
          <label>To Account *
            <select required value={toAcc} onChange={(e) => setToAcc(e.target.value)}>
              <option value="">Select destination…</option>
              {banks.filter((b) => b.status === "active" && b.id !== fromAcc).map((b) => (
                <option key={b.id} value={b.id}>{b.accountName} ({b.bankName}) · {formatBDT(b.balancePaisa)}</option>
              ))}
            </select>
          </label>
          <label>{t(lang, "amountTakaLabel")} *<input type="number" min={1} required value={trAmt} onChange={(e) => setTrAmt(e.target.value)} /></label>
          <label>Reference<input value={trRef} onChange={(e) => setTrRef(e.target.value)} /></label>
          <label>{t(lang, "noteLabel")}<input value={trNote} onChange={(e) => setTrNote(e.target.value)} /></label>
          <button type="submit" className="sc-btn primary">{t(lang, "fundTransferTab")}</button>
        </form>
      )}

      {/* TAB 5: Income */}
      {tab === "income" && (
        <form className="card form" onSubmit={submitIncome}>
          <h3>{t(lang, "incomeTab")} Entry</h3>
          <label>Deposit to Bank Account *
            <select required value={incAcc} onChange={(e) => setIncAcc(e.target.value)}>
              <option value="">Select account…</option>
              {banks.filter((b) => b.status === "active").map((b) => (
                <option key={b.id} value={b.id}>{b.accountName} ({b.bankName})</option>
              ))}
            </select>
          </label>
          <label>{t(lang, "amountTakaLabel")} *<input type="number" min={1} required value={incAmt} onChange={(e) => setIncAmt(e.target.value)} /></label>
          <label>Source / Reference<input value={incRef} onChange={(e) => setIncRef(e.target.value)} /></label>
          <label>{t(lang, "noteLabel")}<input value={incNote} onChange={(e) => setIncNote(e.target.value)} /></label>
          <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
        </form>
      )}

      {/* Add Bank Modal (Point 34: Account's Name, Account No, Bank Name, Branch Name, Status, Opening Balance) */}
      {showAddBank && (
        <div className="modal-backdrop" onClick={() => setShowAddBank(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginBottom: 12 }}>Add Bank Account</h3>
            <form className="form" onSubmit={submitAddBank}>
              <label>Account&apos;s Name *<input required value={accountName} onChange={(e) => setAccountName(e.target.value)} /></label>
              <label>Account No *<input required value={accountNo} onChange={(e) => setAccountNo(e.target.value)} /></label>
              <label>Bank Name *<input required value={bankName} onChange={(e) => setBankName(e.target.value)} /></label>
              <label>Branch Name<input value={branchName} onChange={(e) => setBranchName(e.target.value)} /></label>
              <label>{t(lang, "statusCol")}
                <select value={bankStatus} onChange={(e) => setBankStatus(e.target.value as "active" | "inactive")}>
                  <option value="active">Active</option>
                  <option value="inactive">Inactive</option>
                </select>
              </label>
              <label>Opening Balance (৳)<input type="number" min={0} step="1" value={openingTaka} onChange={(e) => setOpeningTaka(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setShowAddBank(false)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Shell>
  );
}
