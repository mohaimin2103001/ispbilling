"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState, type FormEvent } from "react";
import { ClientStatusDot } from "../../components/ClientStatusDot";
import { DateInput } from "../../components/DateInput";
import { RechargeModal } from "../../components/RechargeModal";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDisplayDate, formatMoney, formatNum } from "../../lib/format";
import { t } from "../../lib/i18n";

interface DueRow {
  id: string;
  code: string;
  name: string;
  phone: string;
  pppoeUsername: string;
  isOnline?: boolean | null;
  clientType: "regular" | "vip" | "free";
  status: string;
  duePaisa: number;
  advancePaisa?: number;
  monthlyBillPaisa?: number;
  packageName?: string;
  expiresOn?: string | null;
  overdueDays: number;
  ageingBucket: string;
  promiseUntil: string | null;
}

interface DuePayload {
  items: DueRow[];
  normalDue: DueRow[];
  vipDue: DueRow[];
  summary: {
    normalCount: number;
    normalTotalPaisa: number;
    vipCount: number;
    vipTotalPaisa: number;
    totalCount: number;
    totalDuePaisa: number;
  };
}

interface ResellerDueItem {
  id: string;
  name: string;
  email: string;
  role: string;
  phone: string | null;
  clientCount: number;
  invoicePaisa: number;
  paidPaisa: number;
  duePaisa: number;
}

interface CashBalanceRow {
  employeeId: string;
  fullName: string;
  givenPaisa: number;
  collectedPaisa: number;
  expensePaisa: number;
  depositedPaisa: number;
  inHandPaisa: number;
}

interface UnmatchedTransfer {
  id: string;
  provider: string;
  trxId: string;
  senderMsisdn: string | null;
  reference: string | null;
  amountPaisa: string | number;
  createdAt: string;
}

function BillingDueInner() {
  const { lang, me } = useAppShell();
  const searchParams = useSearchParams();
  const tab = (searchParams.get("tab") ?? "due") as "due" | "free" | "vip" | "advance" | "resellers" | "deposits" | "unmatched";

  const [dueData, setDueData] = useState<DuePayload | null>(null);
  const [specialLists, setSpecialLists] = useState<{ free: DueRow[]; vip: DueRow[]; advance: DueRow[] }>({ free: [], vip: [], advance: [] });
  const [resellerDue, setResellerDue] = useState<ResellerDueItem[]>([]);
  const [cashRows, setCashRows] = useState<CashBalanceRow[]>([]);
  const [unmatchedRows, setUnmatchedRows] = useState<UnmatchedTransfer[]>([]);
  const [unmatchedQ, setUnmatchedQ] = useState("");
  const [unmatchedClients, setUnmatchedClients] = useState<{ id: string; code: string; name: string; pppoeUsername: string }[]>([]);
  const [unmatchedPick, setUnmatchedPick] = useState<Record<string, string>>({});

  const [collectDueRow, setCollectDueRow] = useState<DueRow | null>(null);
  const [collectAmt, setCollectAmt] = useState("");
  const [collectMethod, setCollectMethod] = useState<"cash" | "bkash" | "nagad">("cash");
  const [promiseDate, setPromiseDate] = useState("");

  const [rechargeTarget, setRechargeTarget] = useState<DueRow | null>(null);

  // Reseller Collect Payment modal (Point 6 & 44)
  const [payReseller, setPayReseller] = useState<ResellerDueItem | null>(null);
  const [resellerPayAmt, setResellerPayAmt] = useState("");
  const [resellerPayMethod, setResellerPayMethod] = useState<"cash" | "bkash" | "nagad" | "bank">("cash");

  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const loadAll = useCallback(() => {
    api<DuePayload>("/v1/merchant/billing/due").then(setDueData).catch(() => {});
    api<typeof specialLists>("/v1/merchant/billing/special-lists").then(setSpecialLists).catch(() => {});
    api<{ items: ResellerDueItem[] }>("/v1/merchant/billing/due/resellers").then((r) => setResellerDue(r.items)).catch(() => {});
    api<{ items: CashBalanceRow[] }>("/v1/merchant/accounts/cash-balances").then((r) => setCashRows(r.items)).catch(() => {});
    api<{ items: UnmatchedTransfer[] }>("/v1/merchant/payments/unmatched").then((r) => setUnmatchedRows(r.items)).catch(() => {});
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (unmatchedQ.trim().length < 2) {
      setUnmatchedClients([]);
      return;
    }
    const timer = setTimeout(() => {
      api<{ items: typeof unmatchedClients }>(`/v1/merchant/clients?q=${encodeURIComponent(unmatchedQ.trim())}`)
        .then((r) => setUnmatchedClients(r.items))
        .catch(() => setUnmatchedClients([]));
    }, 200);
    return () => clearTimeout(timer);
  }, [unmatchedQ]);

  const openCollectDue = (c: DueRow) => {
    setCollectDueRow(c);
    setCollectAmt(String(Math.round(c.duePaisa / 100)));
    setPromiseDate(c.promiseUntil ?? "");
    setErr(null);
  };

  const submitCollectDue = async (e: FormEvent) => {
    e.preventDefault();
    if (!collectDueRow) return;
    setErr(null);
    try {
      const amtNum = Number(collectAmt) || 0;
      if (amtNum > 0) {
        await api("/v1/merchant/billing/collect-v2", {
          method: "POST",
          headers: { "idempotency-key": `due-settle-${collectDueRow.id}-${Date.now()}` },
          json: {
            clientId: collectDueRow.id,
            amountTaka: amtNum,
            method: collectMethod,
            mode: "due",
            ...(promiseDate ? { promiseDate } : {}),
          },
        });
      } else if (promiseDate) {
        await api(`/v1/merchant/clients/${collectDueRow.id}/promise`, {
          method: "POST",
          json: { promiseUntil: promiseDate },
        });
      }
      setMsg(`${collectDueRow.name}: ✓`);
      setCollectDueRow(null);
      loadAll();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Failed");
    }
  };

  const submitResellerPay = async (e: FormEvent) => {
    e.preventDefault();
    if (!payReseller) return;
    try {
      await api(`/v1/merchant/resellers/${payReseller.id}/collect-payment`, {
        method: "POST",
        json: {
          amountTaka: Number(resellerPayAmt) || 0,
          method: resellerPayMethod,
        },
      });
      setMsg(`${payReseller.name}: ✓`);
      setPayReseller(null);
      loadAll();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Failed");
    }
  };

  const notifyEmployee = async (emp: CashBalanceRow) => {
    setErr(null);
    try {
      await api(`/v1/merchant/accounts/cash-balances/${emp.employeeId}/notify`, {
        method: "POST",
        json: {},
      });
      setMsg(`${emp.fullName}: ${formatMoney(emp.inHandPaisa, lang)} ✓`);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Notify failed");
    }
  };

  const assignUnmatched = async (tr: UnmatchedTransfer) => {
    const clientId = unmatchedPick[tr.id];
    if (!clientId) return;
    try {
      await api(`/v1/merchant/payments/unmatched/${tr.id}/assign`, { method: "POST", json: { clientId } });
      setMsg(t(lang, "assignedToClientMsg"));
      loadAll();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Assign failed");
    }
  };

  const collectAmtPaisa = Math.max(0, Math.round((Number(collectAmt) || 0) * 100));
  const newDuePreview = collectDueRow ? Math.max(0, collectDueRow.duePaisa - collectAmtPaisa) : 0;
  const resellerPayPaisa = Math.max(0, Math.round((Number(resellerPayAmt) || 0) * 100));
  const resellerNewDue = payReseller ? Math.max(0, payReseller.duePaisa - resellerPayPaisa) : 0;

  const renderDueTable = (rows: DueRow[], title: string, subtotalPaisa: number) => (
    <div className="card" style={{ marginBottom: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
        <h3 style={{ margin: 0 }}>{title} ({formatNum(rows.length, lang)})</h3>
        <span className="pill amber">{t(lang, "dueSubtotalLabel")}: {formatMoney(subtotalPaisa, lang)}</span>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t(lang, "codeCol")}</th>
              <th>{t(lang, "nameCol")}</th>
              <th>PPPoE</th>
              <th>{t(lang, "phone")}</th>
              <th>{t(lang, "dueAmountCol")}</th>
              <th>{t(lang, "overdueDaysCol")}</th>
              <th>{t(lang, "promiseDateCol")}</th>
              <th style={{ width: 230 }}>{t(lang, "actionsCol")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.id}>
                <td>{c.code}</td>
                <td>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <ClientStatusDot online={c.isOnline} lang={lang} />
                    <span>{c.name}</span>
                  </span>
                </td>
                <td>{c.pppoeUsername}</td>
                <td>{c.phone}</td>
                <td style={{ color: "var(--red)", fontWeight: 700 }}>{formatMoney(c.duePaisa, lang)}</td>
                <td>{formatNum(c.overdueDays, lang)} <span className="pill amber">{c.ageingBucket}</span></td>
                <td>{formatDisplayDate(c.promiseUntil, lang)}</td>
                <td>
                  <div style={{ display: "flex", gap: 6, width: 215 }}>
                    <button
                      type="button"
                      className="sc-btn"
                      style={{ flex: 1 }}
                      disabled={c.duePaisa <= 0}
                      onClick={() => openCollectDue(c)}
                    >
                      {t(lang, "collectDueBtn")}
                    </button>
                    <button
                      type="button"
                      className="sc-btn primary"
                      style={{ flex: 1 }}
                      onClick={() => setRechargeTarget(c)}
                    >
                      {t(lang, "rechargeBtn")}
                    </button>
                  </div>
                </td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "noDueClients")}</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );

  return (
    <Shell>
      {/* Confirmation 3: Billing & Collection tabs incl. Unmatched Payments */}
      <div className="toolbar" style={{ marginBottom: 14 }}>
        <Link className={`sc-btn ${tab === "due" ? "primary" : ""}`} href="/due/">{t(lang, "dueNav")}</Link>
        <Link className={`sc-btn ${tab === "free" ? "primary" : ""}`} href="/due/?tab=free">{t(lang, "freeClientsNav")}</Link>
        <Link className={`sc-btn ${tab === "vip" ? "primary" : ""}`} href="/due/?tab=vip">{t(lang, "vipClientsNav")}</Link>
        <Link className={`sc-btn ${tab === "advance" ? "primary" : ""}`} href="/due/?tab=advance">{t(lang, "advanceClientsNav")}</Link>
        <Link className={`sc-btn ${tab === "resellers" ? "primary" : ""}`} href="/due/?tab=resellers">{t(lang, "resellerDueNav")}</Link>
        <Link className={`sc-btn ${tab === "deposits" ? "primary" : ""}`} href="/due/?tab=deposits">{t(lang, "employeeDepositsNav")}</Link>
        <Link className={`sc-btn ${tab === "unmatched" ? "primary" : ""}`} href="/due/?tab=unmatched">
          {t(lang, "unmatchedPaymentsNav")} ({formatNum(unmatchedRows.length, lang)})
        </Link>
      </div>

      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      {/* TAB 1: Due — Separate Normal Due & VIP Due sections + Combined Total Summary */}
      {tab === "due" && dueData && (
        <>
          <div className="stats">
            <div className="stat">
              <div className="label">{t(lang, "normalDueSection")} ({formatNum(dueData.summary.normalCount, lang)})</div>
              <div className="num" style={{ color: "var(--amber)" }}>{formatMoney(dueData.summary.normalTotalPaisa, lang)}</div>
            </div>
            <div className="stat">
              <div className="label">{t(lang, "vipDueSection")} ({formatNum(dueData.summary.vipCount, lang)})</div>
              <div className="num">{formatMoney(dueData.summary.vipTotalPaisa, lang)}</div>
            </div>
            <div className="stat">
              <div className="label">{t(lang, "totalDue")} ({formatNum(dueData.summary.totalCount, lang)})</div>
              <div className="num" style={{ color: "var(--red)" }}>{formatMoney(dueData.summary.totalDuePaisa, lang)}</div>
            </div>
          </div>
          {renderDueTable(dueData.normalDue, t(lang, "normalDueSection"), dueData.summary.normalTotalPaisa)}
          {renderDueTable(dueData.vipDue, t(lang, "vipDueSection"), dueData.summary.vipTotalPaisa)}
        </>
      )}

      {/* TAB 2: Free */}
      {tab === "free" && (
        <div className="card">
          <h3>{t(lang, "freeClientsNav")} ({formatNum(specialLists.free.length, lang)})</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th>{t(lang, "codeCol")}</th><th>{t(lang, "nameCol")}</th><th>PPPoE</th><th>{t(lang, "packageCol")}</th><th>{t(lang, "statusCol")}</th></tr></thead>
              <tbody>
                {specialLists.free.map((c) => (
                  <tr key={c.id}>
                    <td>{c.code}</td>
                    <td><span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><ClientStatusDot online={c.isOnline} lang={lang} />{c.name}</span></td>
                    <td>{c.pppoeUsername}</td>
                    <td>{c.packageName ?? "—"}</td>
                    <td><span className="pill gray">{c.status}</span></td>
                  </tr>
                ))}
                {specialLists.free.length === 0 && <tr><td colSpan={5} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 3: VIP — Collect Due (grey/disabled when paid, aligned fixed width!) + Recharge */}
      {tab === "vip" && (
        <div className="card">
          <h3>{t(lang, "vipClientsNav")} ({formatNum(specialLists.vip.length, lang)})</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "codeCol")}</th>
                  <th>{t(lang, "nameCol")}</th>
                  <th>PPPoE</th>
                  <th>{t(lang, "billCol")}</th>
                  <th>{t(lang, "dueAmountCol")}</th>
                  <th>{t(lang, "expireDate")}</th>
                  <th style={{ width: 230 }}>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {specialLists.vip.map((c) => (
                  <tr key={c.id}>
                    <td>{c.code}</td>
                    <td><span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><ClientStatusDot online={c.isOnline} lang={lang} />{c.name}</span></td>
                    <td>{c.pppoeUsername}</td>
                    <td>{formatMoney(c.monthlyBillPaisa ?? 0, lang)}</td>
                    <td style={{ color: c.duePaisa > 0 ? "var(--red)" : "var(--green-600)", fontWeight: 700 }}>{formatMoney(c.duePaisa, lang)}</td>
                    <td>{formatDisplayDate(c.expiresOn ?? null, lang)}</td>
                    <td>
                      <div style={{ display: "flex", gap: 6, width: 215 }}>
                        <button type="button" className="sc-btn" style={{ flex: 1 }} disabled={c.duePaisa <= 0} onClick={() => openCollectDue(c)}>
                          {t(lang, "collectDueBtn")}
                        </button>
                        <button type="button" className="sc-btn primary" style={{ flex: 1 }} onClick={() => setRechargeTarget(c)}>
                          {t(lang, "rechargeBtn")}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
                {specialLists.vip.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 4: Advance — Point 5: Must show Expire Date */}
      {tab === "advance" && (
        <div className="card">
          <h3>{t(lang, "advanceClientsNav")} ({formatNum(specialLists.advance.length, lang)})</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th>{t(lang, "codeCol")}</th><th>{t(lang, "nameCol")}</th><th>PPPoE</th><th>{t(lang, "packageCol")}</th><th>{t(lang, "advanceAmountLabel")}</th><th>{t(lang, "expireDate")}</th></tr></thead>
              <tbody>
                {specialLists.advance.map((c) => (
                  <tr key={c.id}>
                    <td>{c.code}</td>
                    <td><span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><ClientStatusDot online={c.isOnline} lang={lang} />{c.name}</span></td>
                    <td>{c.pppoeUsername}</td>
                    <td>{c.packageName ?? "—"}</td>
                    <td style={{ color: "var(--green-600)", fontWeight: 700 }}>{formatMoney(c.advancePaisa ?? 0, lang)}</td>
                    <td>{formatDisplayDate(c.expiresOn ?? null, lang)}</td>
                  </tr>
                ))}
                {specialLists.advance.length === 0 && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 5: Reseller Due */}
      {tab === "resellers" && (
        <div className="card">
          <h3>{t(lang, "resellerDueNav")} ({formatNum(resellerDue.length, lang)})</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th>{t(lang, "nameCol")}</th><th>{t(lang, "roleLabel")}</th><th>{t(lang, "clientsCountCol")}</th><th>{t(lang, "billCol")}</th><th>{t(lang, "paid")}</th><th>{t(lang, "dueAmountCol")}</th><th>{t(lang, "actionsCol")}</th></tr></thead>
              <tbody>
                {resellerDue.map((r) => (
                  <tr key={r.id}>
                    <td><Link href={`/resellers/?id=${r.id}`} style={{ fontWeight: 700 }}>{r.name}</Link></td>
                    <td><span className="pill gray">{r.role}</span></td>
                    <td>{formatNum(r.clientCount, lang)}</td>
                    <td>{formatMoney(r.invoicePaisa, lang)}</td>
                    <td>{formatMoney(r.paidPaisa, lang)}</td>
                    <td style={{ color: r.duePaisa > 0 ? "var(--red)" : "var(--green-600)", fontWeight: 700 }}>{formatMoney(r.duePaisa, lang)}</td>
                    <td>
                      <button
                        type="button"
                        className="sc-btn primary"
                        disabled={r.duePaisa <= 0}
                        onClick={() => { setPayReseller(r); setResellerPayAmt(String(Math.round(r.duePaisa / 100))); setErr(null); }}
                      >
                        {t(lang, "collectPaymentBtn")}
                      </button>
                    </td>
                  </tr>
                ))}
                {resellerDue.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 6: Employee Collection & Deposit */}
      {tab === "deposits" && (
        <div className="card">
          <h3>{t(lang, "employeeDepositsNav")}</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "employeeCol")}</th>
                  <th>{t(lang, "givenByMerchantCol")}</th>
                  <th>{t(lang, "collectedRechargeCol")}</th>
                  <th>{t(lang, "expenseLabel")}</th>
                  <th>{t(lang, "depositedCol")}</th>
                  <th>{t(lang, "inHandCol")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {cashRows.map((e) => (
                  <tr key={e.employeeId}>
                    <td><strong>{e.fullName}</strong></td>
                    <td>{formatMoney(e.givenPaisa, lang)}</td>
                    <td>{formatMoney(e.collectedPaisa, lang)}</td>
                    <td>{formatMoney(e.expensePaisa, lang)}</td>
                    <td>{formatMoney(e.depositedPaisa, lang)}</td>
                    <td style={{ fontWeight: 800, color: e.inHandPaisa > 0 ? "var(--amber)" : "var(--green-600)" }}>
                      {formatMoney(e.inHandPaisa, lang)}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="sc-btn"
                        disabled={e.inHandPaisa <= 0}
                        onClick={() => notifyEmployee(e)}
                      >
                        🔔 {t(lang, "notifyBtn")}
                      </button>
                    </td>
                  </tr>
                ))}
                {cashRows.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 7: Unmatched Payments (Confirmation 3) */}
      {tab === "unmatched" && (
        <div className="card">
          <h3>{t(lang, "unmatchedPaymentsNav")} ({formatNum(unmatchedRows.length, lang)})</h3>
          <p style={{ color: "var(--muted)", marginTop: 4 }}>{t(lang, "unmatchedHint")}</p>
          <div className="toolbar"><input placeholder={t(lang, "clientSearchPlaceholder")} value={unmatchedQ} onChange={(e) => setUnmatchedQ(e.target.value)} /></div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>{t(lang, "providerCol")}</th><th>{t(lang, "trxIdLabel")}</th><th>{t(lang, "senderCol")}</th><th>{t(lang, "referenceCol")}</th><th>{t(lang, "amountTakaLabel")}</th><th>{t(lang, "selectClientLabel")}</th><th /></tr></thead>
              <tbody>
                {unmatchedRows.map((tr) => (
                  <tr key={tr.id}>
                    <td>{tr.provider}</td>
                    <td>{tr.trxId}</td>
                    <td>{tr.senderMsisdn ?? "—"}</td>
                    <td>{tr.reference ?? "—"}</td>
                    <td><strong>{formatMoney(Number(tr.amountPaisa), lang)}</strong></td>
                    <td>
                      <select value={unmatchedPick[tr.id] ?? ""} onChange={(e) => setUnmatchedPick({ ...unmatchedPick, [tr.id]: e.target.value })}>
                        <option value="">{t(lang, "selectShort")}</option>
                        {unmatchedClients.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name} · {c.pppoeUsername}</option>)}
                      </select>
                    </td>
                    <td><button type="button" className="sc-btn primary" disabled={!unmatchedPick[tr.id]} onClick={() => assignUnmatched(tr)}>{t(lang, "assignBtn")}</button></td>
                  </tr>
                ))}
                {unmatchedRows.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "allMatchedMsg")}</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {collectDueRow && (
        <div className="modal-backdrop" onClick={() => setCollectDueRow(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3>{t(lang, "collectDueBtn")}: {collectDueRow.name}</h3>
            <p style={{ fontSize: 13, color: "var(--muted)" }}>
              {t(lang, "currentDueLabel")}: <strong>{formatMoney(collectDueRow.duePaisa, lang)}</strong> · {t(lang, "newDuePreview")}: <strong style={{ color: newDuePreview > 0 ? "var(--amber)" : "var(--green-600)" }}>{formatMoney(newDuePreview, lang)}</strong>
            </p>
            <form className="form" style={{ marginTop: 10 }} onSubmit={submitCollectDue}>
              <label>{t(lang, "amountTakaLabel")}
                <input type="number" min={0} max={Math.round(collectDueRow.duePaisa / 100)} value={collectAmt} onChange={(e) => setCollectAmt(e.target.value)} />
              </label>
              <label>{t(lang, "paymentMethodLabel")}
                <select value={collectMethod} onChange={(e) => setCollectMethod(e.target.value as "cash" | "bkash" | "nagad")}>
                  <option value="cash">{t(lang, "cashMethodOpt")}</option>
                  <option value="bkash">{t(lang, "bkashPersonalOpt")}</option>
                  <option value="nagad">{t(lang, "nagadPersonalOpt")}</option>
                </select>
              </label>
              <label>{t(lang, "promiseDateCol")}
                <DateInput value={promiseDate} onChange={setPromiseDate} />
              </label>
              <div style={{ fontSize: 12, color: "var(--muted)" }}>
                {t(lang, "collectedByAutoLabel")}: <strong>{me?.name ?? "Staff"}</strong>
              </div>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setCollectDueRow(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {rechargeTarget && (
        <RechargeModal
          client={{
            id: rechargeTarget.id,
            name: rechargeTarget.name,
            pppoeUsername: rechargeTarget.pppoeUsername,
            isOnline: rechargeTarget.isOnline,
            monthlyBillPaisa: rechargeTarget.monthlyBillPaisa ?? 0,
            duePaisa: rechargeTarget.duePaisa,
            advancePaisa: rechargeTarget.advancePaisa ?? 0,
            expiresOn: rechargeTarget.expiresOn,
          }}
          lang={lang}
          receivedByName={me?.name ?? "Staff"}
          partialDueCapPaisa={me?.partialDueCapPaisa ?? 20000}
          onClose={() => setRechargeTarget(null)}
          onSuccess={() => {
            setMsg(`${rechargeTarget.name}: ${t(lang, "rechargeBtn")} ✓`);
            loadAll();
          }}
        />
      )}

      {payReseller && (
        <div className="modal-backdrop" onClick={() => setPayReseller(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3>{t(lang, "collectPaymentBtn")}: {payReseller.name}</h3>
            <p style={{ fontSize: 13, color: "var(--muted)" }}>
              {t(lang, "currentDueLabel")}: <strong>{formatMoney(payReseller.duePaisa, lang)}</strong> · {t(lang, "newDuePreview")}: <strong>{formatMoney(resellerNewDue, lang)}</strong>
            </p>
            <form className="form" onSubmit={submitResellerPay}>
              <label>{t(lang, "amountTakaLabel")} *
                <input type="number" min={1} max={Math.round(payReseller.duePaisa / 100)} required value={resellerPayAmt} onChange={(e) => setResellerPayAmt(e.target.value)} />
              </label>
              <label>{t(lang, "paymentMethodLabel")}
                <select value={resellerPayMethod} onChange={(e) => setResellerPayMethod(e.target.value as "cash" | "bkash" | "nagad" | "bank")}>
                  <option value="cash">{t(lang, "cashMethodOpt")}</option>
                  <option value="bkash">{t(lang, "bkashPersonalOpt")}</option>
                  <option value="nagad">{t(lang, "nagadPersonalOpt")}</option>
                  <option value="bank">{t(lang, "bankMethodOpt")}</option>
                </select>
              </label>
              <div style={{ fontSize: 12.5, color: "var(--muted)" }}>
                {t(lang, "collectedByAutoLabel")}: <strong>{me?.name ?? "Staff"}</strong>
              </div>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setPayReseller(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "collectPaymentBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Shell>
  );
}

export default function DuePage() {
  return (
    <Suspense fallback={<div style={{ padding: 24 }}>Loading…</div>}>
      <BillingDueInner />
    </Suspense>
  );
}
