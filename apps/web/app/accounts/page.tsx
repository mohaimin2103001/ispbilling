"use client";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { DateInput } from "../../components/DateInput";
import { MonthSelect, monthName, thisMonth } from "../../components/MonthSelect";
import { SectionTrash } from "../../components/SectionTrash";
import { Shell, useAppShell } from "../../components/Shell";
import { TableBox } from "../../components/TableBox";
import { Modal } from "../../components/ui";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDisplayDate, formatMoney, formatNum } from "../../lib/format";
import { t, tf, type DictKey, type Lang } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";
import { StaffCash } from "./StaffCash";

interface Bank { id: string; bankName: string; accountName: string; accountNo: string; status: string; balancePaisa: number }
interface Overview {
  incomePaisa: number; expensePaisa: number; netPaisa: number; cashPaisa: number; bankPaisa: number; banks: Bank[];
  incomeBySource: { source: string; totalPaisa: number }[];
  expenseByCategory: { category: string; totalPaisa: number }[];
}
interface Category { id: string; name: string; used: number }
interface Expense { id: string; category: string; amountPaisa: number; spentOn: string; note: string | null; accountType: string; bankName: string | null; isSalary: boolean; createdByName: string | null }
interface Entry { id: string; place: "cash" | "bank"; kind: string; bankName: string | null; amountPaisa: number; source: string | null; note: string | null; occurredOn: string; actorName: string | null }
type Tab = "overview" | "expenses" | "bank" | "staff";
type Form = "expense" | "income" | "deposit" | "withdraw" | "between" | "owner_in" | "owner_out" | "bank" | "categories";

const today = () => new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 10);
const IDEAS: [string, string][] = [
  ["অফিস ভাড়া", "Office rent"], ["বিদ্যুৎ বিল", "Electricity bill"], ["ব্যান্ডউইথ বিল", "Bandwidth bill"], ["যাতায়াত", "Transport"],
  ["মেরামত", "Repair"], ["মালামাল কেনা", "Goods bought"], ["খাবার ও আপ্যায়ন", "Food and guests"], ["অন্যান্য", "Other"],
];
/** Money that came in is green, money that went out is not. */
const IN = new Set(["income", "owner_in", "deposit", "transfer_in"]);

export default function AccountsPage() {
  const { lang, me } = useAppShell();
  const canManage = me?.role === "merchant" || !!me?.permissions.includes("accounts.manage");
  const [tab, setTab] = useState<Tab>("overview");
  const [month, setMonth] = useState(thisMonth);
  const [form, setForm] = useState<Form | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const o = useApi<Overview>(`/v1/merchant/accounts/overview?month=${month}`);
  const cats = useApi<{ items: Category[] }>("/v1/merchant/accounts/categories");

  const changed = (text?: string) => {
    o.reload();
    cats.reload();
    setVersion((v) => v + 1);
    if (text) setMsg(text);
  };
  const remove = async (place: string, id: string, name: string) => {
    if (!window.confirm(tf(lang, "ac_deleteAsk", { n: name }))) return;
    setErr(null);
    try {
      await api(`/v1/merchant/accounts/entries/${place}/${id}`, { method: "DELETE" });
      changed(tf(lang, "ac_deleted", { n: name }));
    } catch (e) {
      setErr(errText(lang, e));
    }
  };
  const d = o.data;
  const card = (label: string, paisa: number | undefined, sub?: string, sign?: boolean) => (
    <div className="stat">
      <div className="label">{label}</div>
      <div className="num" style={paisa !== undefined && (sign || paisa < 0) ? { color: paisa < 0 ? "var(--red)" : paisa > 0 ? "var(--ok)" : undefined } : undefined}>{paisa === undefined ? "…" : formatMoney(paisa, lang)}</div>
      {sub && <div className="sub">{sub}</div>}
    </div>
  );

  return (
    <Shell>
      <div className="page-head">
        <h1>{t(lang, "ac_title")}</h1>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <span className="toolbar" style={{ margin: 0 }}><MonthSelect lang={lang} value={month} onChange={setMonth} label={t(lang, "ac_month")} /></span>
          {canManage && <SectionTrash section="accounts" lang={lang} onRestored={() => changed()} />}
          {canManage && <button type="button" className="sc-btn" onClick={() => setForm("income")}>{t(lang, "ac_addIncome")}</button>}
          {canManage && <button type="button" className="sc-btn primary" onClick={() => setForm("expense")}>{t(lang, "ac_addExpense")}</button>}
        </div>
      </div>

      <div className="stats">
        {card(t(lang, "incomeLabel"), d?.incomePaisa, monthName(month, lang))}
        {card(t(lang, "expenseLabel"), d?.expensePaisa, monthName(month, lang))}
        {card(t(lang, "ac_net"), d?.netPaisa, t(lang, "ac_netHow"), true)}
        {card(t(lang, "ac_cash"), d?.cashPaisa, t(lang, "ac_now"))}
        {card(t(lang, "ac_bankTotal"), d?.bankPaisa, t(lang, "ac_now"))}
      </div>
      {msg && <div className="success" style={{ marginBottom: 12 }}>{msg}</div>}
      {(err ?? o.error) && <div className="error" style={{ marginBottom: 12 }}>{err ?? o.error}</div>}

      <div className="tabs">
        {([["overview", "ac_tOverview"], ["expenses", "ac_tExpenses"], ["bank", "ac_tBank"], ["staff", "ac_tStaff"]] as const).map(([k, label]) => (
          <button key={k} type="button" className={tab === k ? "active" : ""} onClick={() => setTab(k)}>{t(lang, label)}</button>
        ))}
      </div>

      {tab === "overview" && d && <OverviewTab lang={lang} d={d} version={version} />}
      {tab === "expenses" && <Expenses lang={lang} month={month} cats={cats.data?.items ?? []} version={version} canManage={canManage} onDelete={remove} onCategories={() => setForm("categories")} />}
      {tab === "bank" && <BankTab lang={lang} month={month} d={d} version={version} canManage={canManage} onForm={setForm} onDelete={remove} onChanged={() => changed(t(lang, "ac_saved"))} />}
      {tab === "staff" && <StaffCash lang={lang} canManage={canManage} />}

      {form === "categories" && <Categories lang={lang} items={cats.data?.items ?? []} onClose={() => setForm(null)} onChanged={() => changed()} />}
      {form && form !== "categories" && (
        <MoneyForm
          key={form} lang={lang} kind={form} banks={(d?.banks ?? []).filter((b) => b.status === "active")} cats={cats.data?.items ?? []} cashPaisa={d?.cashPaisa ?? 0}
          onCategories={() => setForm("categories")} onClose={() => setForm(null)} onSaved={() => { setForm(null); changed(t(lang, "ac_saved")); }}
        />
      )}
    </Shell>
  );
}

function OverviewTab({ lang, d, version }: { lang: Lang; d: Overview; version: number }) {
  const profit = useApi<{ items: { month: string; totalIncomePaisa: number; expensePaisa: number; profitPaisa: number }[] }>(`/v1/merchant/accounts/profit?v=${version}`);
  const share = (rows: { label: string; paisa: number }[], total: number, empty: string) => (
    <TableBox>
      <table style={{ minWidth: 0 }}>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label}>
              <td>{r.label}</td>
              <td style={{ textAlign: "right" }}><strong>{formatMoney(r.paisa, lang)}</strong></td>
              <td style={{ textAlign: "right", color: "var(--muted)", width: 70 }}>{total > 0 ? `${formatNum(Math.round((r.paisa / total) * 100), lang)}%` : "—"}</td>
            </tr>
          ))}
          {!rows.length && <tr><td style={{ color: "var(--muted)" }}>{empty}</td></tr>}
        </tbody>
      </table>
    </TableBox>
  );
  return (
    <>
      <div className="grid-2" style={{ marginTop: 0, marginBottom: 22 }}>
        <div>
          <h3>{t(lang, "ac_from")}</h3>
          {share(d.incomeBySource.filter((x) => x.totalPaisa > 0).map((x) => ({ label: t(lang, `ac_src_${x.source}` as DictKey), paisa: x.totalPaisa })), d.incomePaisa, t(lang, "ac_noIncome"))}
        </div>
        <div>
          <h3>{t(lang, "ac_where")}</h3>
          {share([...d.expenseByCategory].sort((a, b) => b.totalPaisa - a.totalPaisa).map((x) => ({ label: x.category, paisa: x.totalPaisa })), d.expensePaisa, t(lang, "noExpenseMonth"))}
        </div>
      </div>
      <h3>{t(lang, "ac_12")}</h3>
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "ac_month")}</th><th>{t(lang, "incomeLabel")}</th><th>{t(lang, "expenseLabel")}</th><th>{t(lang, "ac_net")}</th></tr></thead>
          <tbody>
            {(profit.data?.items ?? []).map((r) => (
              <tr key={r.month}>
                <td>{monthName(r.month, lang)}</td><td>{formatMoney(r.totalIncomePaisa, lang)}</td><td>{formatMoney(r.expensePaisa, lang)}</td>
                <td style={{ fontWeight: 700, color: r.profitPaisa < 0 ? "var(--red)" : "var(--ok)" }}>{formatMoney(r.profitPaisa, lang)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableBox>
    </>
  );
}

function Expenses({ lang, month, cats, version, canManage, onDelete, onCategories }: {
  lang: Lang; month: string; cats: Category[]; version: number; canManage: boolean; onDelete: (place: string, id: string, name: string) => void; onCategories: () => void;
}) {
  const [cat, setCat] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const qs = new URLSearchParams({ month, v: String(version), ...(cat ? { categoryId: cat } : {}), ...(from ? { dateFrom: from } : {}), ...(to ? { dateTo: to } : {}) });
  const exp = useApi<{ totalPaisa: number; items: Expense[] }>(`/v1/merchant/accounts/expenses?${qs}`);
  return (
    <>
      <div className="toolbar">
        <select aria-label={t(lang, "ac_category")} value={cat} onChange={(e) => setCat(e.target.value)}>
          <option value="">{t(lang, "ac_allCats")}</option>
          {cats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <div style={{ width: 160 }}><DateInput value={from} onChange={setFrom} placeholder={t(lang, "ac_fromDate")} /></div>
        <div style={{ width: 160 }}><DateInput value={to} onChange={setTo} placeholder={t(lang, "ac_toDate")} /></div>
        {(cat || from || to) && <button type="button" className="sc-btn" onClick={() => { setCat(""); setFrom(""); setTo(""); }}>{t(lang, "resetFiltersBtn")}</button>}
        <strong style={{ marginLeft: "auto" }}>{t(lang, "totalLabel")}: {exp.data ? formatMoney(exp.data.totalPaisa, lang) : "…"}</strong>
        {canManage && <button type="button" className="sc-btn" onClick={onCategories}>{t(lang, "ac_categories")}</button>}
      </div>
      {exp.error && <div className="error" style={{ marginBottom: 12 }}>{exp.error}</div>}
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "dateLabel")}</th><th>{t(lang, "ac_category")}</th><th>{t(lang, "ac_amount")}</th><th>{t(lang, "ac_paidFrom")}</th><th>{t(lang, "noteLabel")}</th><th>{t(lang, "ac_by")}</th>{canManage && <th>{t(lang, "actionsCol")}</th>}</tr></thead>
          <tbody>
            {(exp.data?.items ?? []).map((x) => (
              <tr key={x.id}>
                <td>{formatDisplayDate(x.spentOn, lang)}</td><td>{x.category}</td><td><strong>{formatMoney(x.amountPaisa, lang)}</strong></td>
                <td>{x.accountType === "bank" ? x.bankName ?? "—" : t(lang, "cashMethod")}</td><td>{x.note ?? "—"}</td><td>{x.createdByName ?? "—"}</td>
                {canManage && <td>{!x.isSalary && <button type="button" className="sc-btn danger" onClick={() => onDelete("expense", x.id, `${x.category} ${formatMoney(x.amountPaisa, lang)}`)}>{t(lang, "deleteBtn")}</button>}</td>}
              </tr>
            ))}
            {exp.data && !exp.data.items.length && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noExpenseMonth")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
    </>
  );
}

function BankTab({ lang, month, d, version, canManage, onForm, onDelete, onChanged }: {
  lang: Lang; month: string; d: Overview | null; version: number; canManage: boolean; onForm: (f: Form) => void; onChanged: () => void; onDelete: (place: string, id: string, name: string) => void;
}) {
  const list = useApi<{ items: Entry[] }>(`/v1/merchant/accounts/cash-entries?month=${month}&v=${version}`);
  const [err, setErr] = useState<string | null>(null);
  const banks = d?.banks ?? [];
  const btn = (f: Form, key: DictKey, primary?: boolean) => <button type="button" className={`sc-btn${primary ? " primary" : ""}`} onClick={() => onForm(f)}>{t(lang, key)}</button>;
  const linked = (k: string) => k === "expense" || k.startsWith("transfer_");
  return (
    <>
      <p className="hint" style={{ marginTop: 0, maxWidth: "80ch" }}>{t(lang, "ac_bankNote")}</p>
      {canManage && (
        <div className="toolbar">
          {banks.length > 0 && btn("deposit", "ac_f_deposit", true)}
          {banks.length > 0 && btn("withdraw", "ac_f_withdraw")}
          {banks.length > 1 && btn("between", "ac_f_between")}
          {btn("owner_in", "ac_f_owner_in")}
          {btn("owner_out", "ac_f_owner_out")}
          {btn("bank", "ac_f_bank", banks.length === 0)}
        </div>
      )}
      {(err ?? list.error) && <div className="error" style={{ marginBottom: 12 }}>{err ?? list.error}</div>}
      <TableBox style={{ marginBottom: 22 }}>
        <table>
          <thead><tr><th>{t(lang, "ac_place")}</th><th>{t(lang, "ac_accountNo")}</th><th>{t(lang, "ac_holds")}</th></tr></thead>
          <tbody>
            <tr><td><strong>{t(lang, "ac_cash")}</strong></td><td>—</td><td><strong>{d ? formatMoney(d.cashPaisa, lang) : "…"}</strong></td></tr>
            {banks.map((b) => (
              <tr key={b.id}>
                <td>
                  <strong>{b.bankName}</strong>{b.accountName ? ` (${b.accountName})` : ""}
                  {b.status !== "active" && <span className="pill gray" style={{ marginLeft: 8 }}>{t(lang, "ac_off")}</span>}
                </td>
                <td>{b.accountNo || "—"}</td>
                <td>
                  <div style={{ display: "flex", gap: 12, alignItems: "center", justifyContent: "space-between" }}>
                    <strong style={{ color: b.balancePaisa < 0 ? "var(--red)" : undefined }}>{formatMoney(b.balancePaisa, lang)}</strong>
                    {canManage && (
                      <button type="button" className="sc-btn" onClick={() => {
                        setErr(null);
                        api(`/v1/merchant/accounts/banks/${b.id}`, { method: "PATCH", json: { status: b.status === "active" ? "inactive" : "active" } }).then(onChanged).catch((e: unknown) => setErr(errText(lang, e)));
                      }}>{t(lang, b.status === "active" ? "ac_turnOff" : "ac_turnOn")}</button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            <tr><td><strong>{t(lang, "ac_bankTotal")}</strong></td><td /><td><strong>{d ? formatMoney(d.bankPaisa, lang) : "…"}</strong></td></tr>
          </tbody>
        </table>
      </TableBox>
      <h3>{t(lang, "ac_history")} ({monthName(month, lang)})</h3>
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "dateLabel")}</th><th>{t(lang, "ac_what")}</th><th>{t(lang, "ac_place")}</th><th>{t(lang, "ac_amount")}</th><th>{t(lang, "noteLabel")}</th><th>{t(lang, "ac_by")}</th>{canManage && <th>{t(lang, "actionsCol")}</th>}</tr></thead>
          <tbody>
            {(list.data?.items ?? []).map((x) => (
              <tr key={x.id}>
                <td>{formatDisplayDate(x.occurredOn, lang)}</td><td>{t(lang, `ac_k_${x.kind}` as DictKey)}</td><td>{x.place === "cash" ? t(lang, "ac_cash") : x.bankName}</td>
                <td><strong style={{ color: IN.has(x.kind) ? "var(--ok)" : undefined }}>{IN.has(x.kind) ? "+" : "−"}{formatMoney(x.amountPaisa, lang)}</strong></td>
                <td>{[x.source, x.note].filter(Boolean).join(" · ") || "—"}</td><td>{x.actorName ?? "—"}</td>
                {canManage && <td>{!linked(x.kind) && <button type="button" className="sc-btn danger" onClick={() => onDelete(x.place, x.id, `${t(lang, `ac_k_${x.kind}` as DictKey)} ${formatMoney(x.amountPaisa, lang)}`)}>{t(lang, "deleteBtn")}</button>}</td>}
              </tr>
            ))}
            {list.data && !list.data.items.length && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "ac_noHistory")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
    </>
  );
}

function MoneyForm({ lang, kind, banks, cats, cashPaisa, onClose, onSaved, onCategories }: {
  lang: Lang; kind: Exclude<Form, "categories">; banks: Bank[]; cats: Category[]; cashPaisa: number; onClose: () => void; onSaved: () => void; onCategories: () => void;
}) {
  const [bank, setBank] = useState(kind === "expense" || kind === "income" ? "" : banks[0]?.id ?? "");
  const [to, setTo] = useState(banks[1]?.id ?? "");
  const [cat, setCat] = useState("");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(today);
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { if (kind === "expense" && !cat && cats[0]) setCat(cats[0].id); }, [kind, cat, cats]);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const amountTaka = Number(amount);
    const extra = note.trim() ? { note: note.trim() } : {};
    const post = (path: string, json: unknown) => api(`/v1/merchant/accounts/${path}`, { method: "POST", json });
    try {
      if (kind === "expense") await post("expenses", { categoryId: cat, amountTaka, spentOn: date, bankAccountId: bank || null, ...extra });
      else if (kind === "income" && bank) await post("income", { bankAccountId: bank, amountTaka, reference: text.trim() || undefined, occurredOn: date, ...extra });
      else if (kind === "income" || kind === "owner_in" || kind === "owner_out") await post("cash-entries", { kind, amountTaka, source: text.trim() || undefined, occurredOn: date, ...extra });
      else if (kind === "deposit" || kind === "withdraw") await post("bank-moves", { bankAccountId: bank, direction: kind, amountTaka, occurredOn: date, ...extra });
      else if (kind === "between") await post("fund-transfers", { fromAccountId: bank, toAccountId: to, amountTaka, occurredOn: date, ...extra });
      else await post("banks", { bankName: name, accountNo: text.trim(), openingBalanceTaka: amountTaka || 0 });
      onSaved();
    } catch (x) {
      setErr(errText(lang, x));
      setBusy(false);
    }
  };
  const bankOption = (b: Bank) => <option key={b.id} value={b.id}>{b.bankName}{b.accountNo ? ` ${b.accountNo}` : ""} ({formatMoney(b.balancePaisa, lang)})</option>;
  const field = (label: string, input: ReactNode) => <label>{label}{input}</label>;
  const cashOption = <option value="">{t(lang, "ac_cash")} ({formatMoney(cashPaisa, lang)})</option>;
  const noCats = kind === "expense" && !cats.length;
  return (
    <Modal title={t(lang, `ac_f_${kind}` as DictKey)} lang={lang} onClose={onClose}>
      <form className="form" onSubmit={save}>
        {err && <div className="error">{err}</div>}
        {noCats && <div className="notice">{t(lang, "ac_needCat")}</div>}
        {kind === "bank" && field(`${t(lang, "ac_bankName")} *`, <input required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />)}
        {kind === "bank" && field(t(lang, "ac_accountNoOpt"), <input maxLength={64} value={text} onChange={(e) => setText(e.target.value)} />)}
        {kind === "expense" && field(`${t(lang, "ac_category")} *`, <select required value={cat} onChange={(e) => setCat(e.target.value)}>{cats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>)}
        {kind === "expense" && <button type="button" className="sc-btn" style={{ justifySelf: "start" }} onClick={onCategories}>{t(lang, "ac_newCat")}</button>}
        {kind === "income" && field(t(lang, "ac_source"), <input maxLength={120} value={text} onChange={(e) => setText(e.target.value)} />)}
        {kind === "expense" && field(t(lang, "ac_paidFrom"), <select value={bank} onChange={(e) => setBank(e.target.value)}>{cashOption}{banks.map(bankOption)}</select>)}
        {kind === "income" && field(t(lang, "ac_keptIn"), <select value={bank} onChange={(e) => setBank(e.target.value)}>{cashOption}{banks.map(bankOption)}</select>)}
        {(kind === "deposit" || kind === "withdraw") && field(`${t(lang, "ac_bank")} *`, <select required value={bank} onChange={(e) => setBank(e.target.value)}>{banks.map(bankOption)}</select>)}
        {kind === "between" && field(`${t(lang, "ac_fromBank")} *`, <select required value={bank} onChange={(e) => setBank(e.target.value)}>{banks.map(bankOption)}</select>)}
        {kind === "between" && field(`${t(lang, "ac_toBank")} *`, <select required value={to} onChange={(e) => setTo(e.target.value)}>{banks.filter((b) => b.id !== bank).map(bankOption)}</select>)}
        {field(kind === "bank" ? t(lang, "ac_already") : `${t(lang, "ac_amount")} (৳) *`, <input type="number" min={kind === "bank" ? 0 : 0.01} step="any" required={kind !== "bank"} value={amount} onChange={(e) => setAmount(e.target.value)} />)}
        {kind === "deposit" && <span className="hint">{tf(lang, "ac_inHand", { a: formatMoney(cashPaisa, lang) })}</span>}
        {kind !== "bank" && field(`${t(lang, "dateLabel")} *`, <DateInput required value={date} onChange={setDate} />)}
        {kind !== "bank" && field(t(lang, "noteLabel"), <input maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />)}
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "cancel")}</button>
          <button type="submit" className="sc-btn primary" disabled={busy || noCats}>{t(lang, "save")}</button>
        </div>
      </form>
    </Modal>
  );
}

function Categories({ lang, items, onClose, onChanged }: { lang: Lang; items: Category[]; onClose: () => void; onChanged: () => void }) {
  const [name, setName] = useState("");
  const [edit, setEdit] = useState<{ id: string; name: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const run = async (path: string, method: "POST" | "PATCH" | "DELETE", json?: unknown) => {
    setErr(null);
    try {
      await api(`/v1/merchant/accounts/categories${path}`, { method, ...(json ? { json } : {}) });
      setName("");
      setEdit(null);
      onChanged();
    } catch (e) {
      setErr(errText(lang, e));
    }
  };
  const have = new Set(items.map((c) => c.name.trim().toLowerCase()));
  const ideas = IDEAS.map(([bn, en]) => (lang === "bn" ? bn : en)).filter((x) => !have.has(x.toLowerCase()));
  return (
    <Modal title={t(lang, "ac_categories")} lang={lang} onClose={onClose}>
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}
      <form className="form" style={{ marginBottom: 14 }} onSubmit={(e) => { e.preventDefault(); if (name.trim()) void run("", "POST", { name: name.trim() }); }}>
        <label>{t(lang, "ac_newCat")}
          <span style={{ display: "flex", gap: 8 }}><input required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} /><button type="submit" className="sc-btn primary">{t(lang, "ac_add")}</button></span>
        </label>
      </form>
      {ideas.length > 0 && (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 16 }}>
          {ideas.map((x) => <button key={x} type="button" className="sc-btn" onClick={() => void run("", "POST", { name: x })}>+ {x}</button>)}
        </div>
      )}
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "ac_category")}</th><th>{t(lang, "ac_used")}</th><th>{t(lang, "actionsCol")}</th></tr></thead>
          <tbody>
            {items.map((c) => (
              <tr key={c.id}>
                <td>{edit?.id === c.id ? <input aria-label={t(lang, "ac_category")} maxLength={60} value={edit.name} onChange={(e) => setEdit({ id: c.id, name: e.target.value })} /> : c.name}</td>
                <td>{formatNum(c.used, lang)}</td>
                <td>
                  <div style={{ display: "flex", gap: 6 }}>
                    {edit?.id === c.id
                      ? <button type="button" className="sc-btn primary" onClick={() => edit.name.trim() && void run(`/${c.id}`, "PATCH", { name: edit.name.trim() })}>{t(lang, "save")}</button>
                      : <button type="button" className="sc-btn" onClick={() => setEdit({ id: c.id, name: c.name })}>{t(lang, "editBtn")}</button>}
                    {!c.used && <button type="button" className="sc-btn danger" onClick={() => void run(`/${c.id}`, "DELETE")}>{t(lang, "deleteBtn")}</button>}
                  </div>
                </td>
              </tr>
            ))}
            {!items.length && <tr><td colSpan={3} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
    </Modal>
  );
}
