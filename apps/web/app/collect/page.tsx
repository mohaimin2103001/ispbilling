"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { formatDateTime, formatDisplayDate, formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { Suspense, useCallback, useEffect, useState, type FormEvent } from "react";
import { ClientStatusDot } from "../../components/ClientStatusDot";
import { DateInput } from "../../components/DateInput";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { t } from "../../lib/i18n";
import { TableBox } from "../../components/TableBox";

interface TxRow {
  id: string;
  receivedAt: string;
  clientId: string;
  clientCode?: string;
  clientName: string;
  phone?: string | null;
  pppoeUsername: string;
  isOnline?: boolean | null;
  amountPaisa: number;
  discountPaisa?: number;
  couponCode?: string | null;
  source: string;
  method: string;
  receivingNumber: string | null;
  trxId: string | null;
  reference?: string | null;
  transferId?: string | null;
  isTest?: boolean;
  isGatewayOrPaySystem?: boolean;
  collectorName: string | null;
  receivedBy?: { name: string; role: string; panel: string } | null;
}

interface ReportPayload {
  from: string;
  to: string;
  summary: {
    grandTotalPaisa: number;
    grandCount: number;
    cash: { totalPaisa: number; count: number };
    manualMfs?: { totalPaisa: number; count: number };
    gateway: { totalPaisa: number; count: number };
    paySystem: { totalPaisa: number; count: number };
  };
  cashByEmployee: { collectorId: string | null; collectorName: string; totalPaisa: number; count: number }[];
  bySourceMethod?: { method: string; channel: string; totalPaisa: number; count: number }[];
  gatewayByProvider: { provider: string; totalPaisa: number; count: number }[];
  paySystemByProvider: { provider: string; totalPaisa: number; count: number }[];
  paySystemByNumber: { receivingNumber: string; label: string; totalPaisa: number; matchedCount: number }[];
  transactions: TxRow[];
}

function TotalCollectionInner() {
  const { lang, me } = useAppShell();
  const searchParams = useSearchParams();
  const [data, setData] = useState<ReportPayload | null>(null);
  const [q, setQ] = useState("");
  const [from, setFrom] = useState(() => searchParams.get("from") ?? "");
  const [to, setTo] = useState(() => searchParams.get("to") ?? "");
  const [source, setSource] = useState<"" | "cash" | "bkash" | "nagad" | "bank" | "gateway" | "pay_system">("");
  const [collectorFilter, setCollectorFilter] = useState("");
  const [empOptions, setEmpOptions] = useState<{ id: string; name: string }[]>([]);
  const [provider, setProvider] = useState("");
  const [receivingNumber, setReceivingNumber] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // Receipt modal
  const [receiptRow, setReceiptRow] = useState<TxRow | null>(null);

  // Transfer (Payment Replace) modal (Point 1 & 2)
  const [replaceRow, setReplaceRow] = useState<TxRow | null>(null);
  const [targetClientId, setTargetClientId] = useState("");
  const [replaceReason, setReplaceReason] = useState("");
  const [clientList, setClientList] = useState<{ id: string; name: string; pppoeUsername: string }[]>([]);

  // Reference Edit modal (Point 8 — Gateway / Pay System only, mandatory reason)
  const [refRow, setRefRow] = useState<TxRow | null>(null);
  const [newRef, setNewRef] = useState("");
  const [refReason, setRefReason] = useState("");

  // Coupon modal
  const [showCoupons, setShowCoupons] = useState(false);
  const [coupons, setCoupons] = useState<{ id: string; code: string; discountPaisa: number; minBillPaisa: number; expiresAt: string | null; active: boolean }[]>([]);
  const [cpnCode, setCpnCode] = useState("");
  const [cpnDisc, setCpnDisc] = useState("");
  const [cpnMinBill, setCpnMinBill] = useState("0");
  const [cpnExpires, setCpnExpires] = useState("");

  const canRefEdit = me?.role === "merchant" || me?.permissions.includes("payment.reference_edit");

  const load = useCallback((f = from, tDate = to, s = source, col = collectorFilter, p = provider, rn = receivingNumber, search = q) => {
    const params = new URLSearchParams();
    if (f) params.set("from", f);
    if (tDate) params.set("to", tDate);
    if (s) params.set("source", s);
    if (col) params.set("collectorId", col);
    if (p) params.set("provider", p);
    if (rn) params.set("receivingNumber", rn);
    if (search.trim()) params.set("q", search.trim());
    api<ReportPayload>(`/v1/merchant/reports/total-collection?${params}`)
      .then((r) => {
        setData(r);
        if (!f) setFrom(r.from);
        if (!tDate) setTo(r.to);
      })
      .catch(() => {});
  }, [from, to, source, collectorFilter, provider, receivingNumber, q]);

  useEffect(() => {
    if (searchParams.get("coupons") === "1") {
      setShowCoupons(true);
      api<{ items: typeof coupons }>("/v1/merchant/billing/coupons").then((r) => setCoupons(r.items)).catch(() => {});
    }
  }, [searchParams]);

  useEffect(() => {
    load();
    if (me && (me.role === "merchant" || me.permissions.includes("employees.view"))) {
      api<{ items: { id: string; name: string }[] }>("/v1/merchant/employees")
        .then((r) => setEmpOptions(r.items ?? []))
        .catch(() => {});
    }
  }, [me]);

  useEffect(() => {
    if (from && to) {
      const tm = setTimeout(() => load(from, to, source, collectorFilter, provider, receivingNumber, q), 150);
      return () => clearTimeout(tm);
    }
  }, [from, to, source, collectorFilter, provider, receivingNumber, q, load]);

  const openTransfer = (row: TxRow) => {
    setReplaceRow(row);
    setTargetClientId("");
    setReplaceReason("");
    setErr(null);
    if (clientList.length === 0) {
      api<{ items: typeof clientList }>("/v1/merchant/clients?pageSize=200")
        .then((r) => setClientList(r.items))
        .catch(() => {});
    }
  };

  const submitTransfer = async (e: FormEvent) => {
    e.preventDefault();
    if (!replaceRow || !targetClientId || replaceReason.trim().length < 3) return;
    try {
      await api(`/v1/merchant/payments/${replaceRow.id}/replace`, {
        method: "POST",
        json: { targetClientId, reason: replaceReason.trim() },
      });
      setMsg(t(lang, "paymentTransferredMsg"));
      setReplaceRow(null);
      load();
    } catch (ex) {
      setErr(errText(lang, ex));
    }
  };

  const submitRefEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!refRow || !newRef.trim() || refReason.trim().length < 2) return;
    try {
      const endpoint = refRow.transferId
        ? `/v1/merchant/payments/transfers/${refRow.transferId}/edit-reference`
        : `/v1/merchant/payments/${refRow.id}/edit-reference`;
      const res = await api<{ status: string }>(endpoint, {
        method: "POST",
        json: { reference: newRef.trim(), reason: refReason.trim() },
      });
      setMsg(`${t(lang, "refUpdatedMsg")} (${res.status}).`);
      setRefRow(null);
      load();
    } catch (ex) {
      setErr(errText(lang, ex));
    }
  };

  const exportCsvUrl = () => {
    const base = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8787";
    const params = new URLSearchParams({ export: "csv" });
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    if (source) params.set("source", source);
    if (collectorFilter) params.set("collectorId", collectorFilter);
    if (provider) params.set("provider", provider);
    if (receivingNumber) params.set("receivingNumber", receivingNumber);
    if (q.trim()) params.set("q", q.trim());
    return `${base}/v1/merchant/reports/total-collection?${params}`;
  };

  return (
    <Shell>
      <div className="toolbar" style={{ alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10, marginBottom: 8 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "billingCollectionNav")}</h2>
        {me?.role === "merchant" && (
          <a className="sc-btn" href={exportCsvUrl()} target="_blank" rel="noreferrer">{t(lang, "exportCsvBtn")}</a>
        )}
      </div>

      {/* Unified Billing & Collection Sub-Navigation Pills */}
      <div className="toolbar" style={{ marginBottom: 12, gap: 6, flexWrap: "wrap" }}>
        <Link className="sc-btn primary" href="/collect/">{t(lang, "totalCollectionNav")}</Link>
        <Link className="sc-btn" href="/due/">{t(lang, "dueNav")}</Link>
        <Link className="sc-btn" href="/due/?tab=free">{t(lang, "freeClientsNav")}</Link>
        <Link className="sc-btn" href="/due/?tab=vip">{t(lang, "vipClientsNav")}</Link>
        <Link className="sc-btn" href="/due/?tab=advance">{t(lang, "advanceClientsNav")}</Link>
        <Link className="sc-btn" href="/due/?tab=resellers">{t(lang, "resellerDueNav")}</Link>
        <Link className="sc-btn" href="/due/?tab=deposits">{t(lang, "employeeDepositsNav")}</Link>
        <Link className="sc-btn" href="/due/?tab=unmatched">{t(lang, "unmatchedPaymentsNav")}</Link>
        <Link className="sc-btn" href="/due/?tab=reports">{t(lang, "clientReportFilterTab")}</Link>
        <button
          type="button"
          className={`sc-btn ${showCoupons ? "primary" : ""}`}
          onClick={() => {
            setShowCoupons(true);
            api<{ items: typeof coupons }>("/v1/merchant/billing/coupons").then((r) => setCoupons(r.items)).catch(() => {});
          }}
        >
          {t(lang, "couponMgmtTab")}
        </button>
        <Link className="sc-btn" href="/due/?tab=vat">{t(lang, "vatReportTab")}</Link>
        <Link className="sc-btn" href="/due/?tab=refunds">{t(lang, "refundsTab")}</Link>
      </div>

      {/* Search bar matching Billing & Collection design */}
      <div className="toolbar" style={{ marginBottom: 12 }}>
        <input
          type="search"
          placeholder={t(lang, "clientSearchPlaceholder")}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          style={{ flex: 1, maxWidth: 520, minWidth: 260 }}
        />
        {q && (
          <button type="button" className="sc-btn" onClick={() => setQ("")}>{t(lang, "resetFiltersBtn")}</button>
        )}
      </div>

      {/* Labelled, Non-Clipping Filter Bar Above Summary Cards (2.6) */}
      <div className="card" style={{ marginBottom: 14, display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
        <label style={{ display: "grid", gap: 4, fontSize: 12.5, minWidth: 150 }}>
          <span>{t(lang, "fromDate")}</span>
          <DateInput value={from} onChange={setFrom} />
        </label>
        <label style={{ display: "grid", gap: 4, fontSize: 12.5, minWidth: 150 }}>
          <span>{t(lang, "toDate")}</span>
          <DateInput value={to} onChange={setTo} />
        </label>
        <label style={{ display: "grid", gap: 4, fontSize: 12.5, minWidth: 175 }}>
          <span>{t(lang, "allSourcesOption")}</span>
          <select style={{ minWidth: 175 }} value={source} onChange={(e) => { setSource(e.target.value as any); setProvider(""); setReceivingNumber(""); }}>
            <option value="">{t(lang, "allSourcesOption")}</option>
            <option value="cash">{t(lang, "cashOption")}</option>
            <option value="bkash">bKash</option>
            <option value="nagad">Nagad</option>
            <option value="bank">{t(lang, "bankAccountsTab")}</option>
            <option value="gateway">{t(lang, "gatewayOption")}</option>
            <option value="pay_system">{t(lang, "paySystemOption")}</option>
          </select>
        </label>
        {empOptions.length > 0 && (
          <label style={{ display: "grid", gap: 4, fontSize: 12.5, minWidth: 175 }}>
            <span>{t(lang, "employeeCol")}</span>
            <select style={{ minWidth: 175 }} value={collectorFilter} onChange={(e) => setCollectorFilter(e.target.value)}>
              <option value="">{t(lang, "allStatus")}</option>
              {empOptions.map((em) => <option key={em.id} value={em.id}>{em.name}</option>)}
            </select>
          </label>
        )}
      </div>

      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      {data && (
        <>
          <div className="stats">
            <div className="stat clickable" onClick={() => { setSource(""); setProvider(""); setReceivingNumber(""); }}>
              <div className="label">{t(lang, "grandTotalLabel")} ({formatNum(data.summary.grandCount, lang)})</div>
              <div className="num">{formatMoney(data.summary.grandTotalPaisa, lang)}</div>
            </div>
            <div className="stat clickable" onClick={() => setSource("cash")}>
              <div className="label">{t(lang, "cashTotalLabel")} ({formatNum(data.summary.cash.count, lang)})</div>
              <div className="num">{formatMoney(data.summary.cash.totalPaisa, lang)}</div>
            </div>
            {(data.summary.manualMfs?.count ?? 0) > 0 && (
              <div className="stat clickable" onClick={() => setSource("bkash")}>
                <div className="label">{t(lang, "lg_mfs")} ({formatNum(data.summary.manualMfs?.count ?? 0, lang)})</div>
                <div className="num">{formatMoney(data.summary.manualMfs?.totalPaisa ?? 0, lang)}</div>
              </div>
            )}
            <div className="stat clickable" onClick={() => setSource("gateway")}>
              <div className="label">{t(lang, "gatewayTotalLabel")} ({formatNum(data.summary.gateway.count, lang)})</div>
              <div className="num">{formatMoney(data.summary.gateway.totalPaisa, lang)}</div>
            </div>
            <div className="stat clickable" onClick={() => setSource("pay_system")}>
              <div className="label">{t(lang, "paySystemTotalLabel")} ({formatNum(data.summary.paySystem.count, lang)})</div>
              <div className="num">{formatMoney(data.summary.paySystem.totalPaisa, lang)}</div>
            </div>
          </div>

          {data.bySourceMethod && data.bySourceMethod.length > 0 && (
            <div className="card" style={{ marginBottom: 14, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              {(data.bySourceMethod ?? []).map((m, idx) => (
                <button
                  key={`${m.method}-${m.channel}-${idx}`}
                  type="button"
                  className={`sc-btn ${source === m.method ? "primary" : ""}`}
                  style={{ fontSize: 12.5, padding: "4px 10px" }}
                  onClick={() => setSource((m.method as any) || "")}
                >
                  {m.method.toUpperCase()} ({m.channel}): {formatMoney(m.totalPaisa, lang)} ({formatNum(m.count, lang)})
                </button>
              ))}
            </div>
          )}

          {source === "cash" && (
            <div className="card" style={{ marginBottom: 16 }}>
              <h3>{t(lang, "cashPerEmpTitle")}</h3>
              <TableBox>
                <table>
                  <thead><tr><th>{t(lang, "employeeCol")}</th><th>{t(lang, "countCol")}</th><th>{t(lang, "totalLabel")}</th></tr></thead>
                  <tbody>
                    {data.cashByEmployee.map((e, i) => (
                      <tr key={i}><td>{e.collectorName}</td><td>{formatNum(e.count, lang)}</td><td>{formatMoney(e.totalPaisa, lang)}</td></tr>
                    ))}
                  </tbody>
                </table>
              </TableBox>
            </div>
          )}

          {source === "pay_system" && (
            <div className="card" style={{ marginBottom: 16 }}>
              <h3>{t(lang, "paySystemBreakdownTitle")}</h3>
              <TableBox>
                <table>
                  <thead><tr><th>{t(lang, "receivingNumberCol")}</th><th>{t(lang, "labelCol")}</th><th>{t(lang, "countCol")}</th><th>{t(lang, "totalLabel")}</th></tr></thead>
                  <tbody>
                    {data.paySystemByNumber.map((n) => (
                      <tr key={n.receivingNumber} style={{ cursor: "pointer" }} onClick={() => setReceivingNumber(n.receivingNumber)}>
                        <td>{formatNum(n.receivingNumber, lang)}</td><td>{n.label || "—"}</td><td>{formatNum(n.matchedCount, lang)}</td><td>{formatMoney(n.totalPaisa, lang)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableBox>
            </div>
          )}

          <div className="card">
            <h3>{t(lang, "transactionsTitle")}</h3>
            <TableBox>
              <table>
                <thead>
                  <tr>
                    <th>{t(lang, "dateCol")}</th>
                    <th>{t(lang, "clientNameCol")}</th>
                    <th>PPPoE</th>
                    <th>{t(lang, "methodCol")}</th>
                    <th>{t(lang, "receivedByCol")}</th>
                    <th>{t(lang, "trxIdLabel")} / {t(lang, "referenceLabel")}</th>
                    <th>{t(lang, "amountTakaLabel")}</th>
                    <th style={{ minWidth: 230 }}>{t(lang, "actionsCol")}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.transactions.map((tr) => (
                    <tr key={tr.id}>
                      <td style={{ whiteSpace: "nowrap" }}>{formatDateTime(tr.receivedAt, lang)}</td>
                      <td>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          <ClientStatusDot online={tr.isOnline} lang={lang} />
                          <div>
                            <div><strong>{tr.clientName}</strong>{tr.isTest && <span className="pill gray" style={{ marginLeft: 6 }}>{t(lang, "testBadge")}</span>}</div>
                            <div style={{ fontSize: 11.5, color: "var(--muted)" }}>
                              {tr.pppoeUsername}{tr.clientCode ? ` · ${tr.clientCode}` : ""}{tr.phone ? ` · ${formatNum(tr.phone, lang)}` : ""}
                            </div>
                          </div>
                        </span>
                      </td>
                      <td>{tr.pppoeUsername}</td>
                      <td>{tr.method} <span style={{ fontSize: 11, color: "var(--muted)" }}>({tr.source === "cash" ? t(lang, "cashOption") : tr.source === "gateway" ? t(lang, "gatewayOption") : tr.source === "pay_system" ? t(lang, "paySystemOption") : tr.source})</span></td>
                      <td>
                        {tr.receivedBy
                          ? `${tr.receivedBy.name} (${tr.receivedBy.role})`
                          : (tr.receivingNumber ? formatNum(tr.receivingNumber, lang) : tr.collectorName ?? "—")}
                      </td>
                      <td>
                        <div>{tr.trxId ?? "—"}</div>
                        {tr.reference && <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{t(lang, "refPrefix")} {tr.reference}</div>}
                      </td>
                      <td>
                        <strong>{formatMoney(tr.amountPaisa, lang)}</strong>
                        {Number(tr.discountPaisa ?? 0) > 0 && (
                          <div style={{ fontSize: 11, color: "var(--green-600)" }}>-{formatMoney(tr.discountPaisa!, lang)} {tr.couponCode ?? ""}</div>
                        )}
                      </td>
                      <td>
                        {/* Points 1, 2, 8: Receipt always visible; Transfer hidden on TEST; Reference Edit only on Gateway/Pay System */}
                        <div style={{ display: "flex", gap: 6, flexWrap: "nowrap" }}>
                          <button type="button" className="sc-btn" onClick={() => setReceiptRow(tr)}>
                            {t(lang, "receiptBtn")}
                          </button>
                          {!tr.isTest && (
                            <button type="button" className="sc-btn" onClick={() => openTransfer(tr)}>
                              {t(lang, "transferBtn")}
                            </button>
                          )}
                          {tr.isGatewayOrPaySystem && canRefEdit && (
                            <button
                              type="button"
                              className="sc-btn"
                              onClick={() => { setRefRow(tr); setNewRef(tr.reference ?? tr.pppoeUsername); setRefReason(""); setErr(null); }}
                            >
                              {t(lang, "refEditBtn")}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                  {data.transactions.length === 0 && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
                </tbody>
              </table>
            </TableBox>
          </div>
        </>
      )}

      {receiptRow && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "receiptBtn")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setReceiptRow(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <div style={{ display: "grid", gap: 8, marginTop: 12, fontSize: 14 }}>
              <div>{t(lang, "clientPrefixLabel")}: <strong>{receiptRow.clientName}</strong> ({receiptRow.pppoeUsername})</div>
              <div>{t(lang, "dateCol")}: {formatDateTime(receiptRow.receivedAt, lang)}</div>
              <div>{t(lang, "methodCol")}: {receiptRow.method} ({receiptRow.source === "cash" ? t(lang, "cashOption") : receiptRow.source === "gateway" ? t(lang, "gatewayOption") : receiptRow.source === "pay_system" ? t(lang, "paySystemOption") : receiptRow.source})</div>
              <div>{t(lang, "trxIdLabel")}: {receiptRow.trxId ?? "—"}</div>
              <div>{t(lang, "amountTakaLabel")}: <strong>{formatMoney(receiptRow.amountPaisa, lang)}</strong></div>
              <div>{t(lang, "receivedByLabel")}: {receiptRow.receivedBy ? `${receiptRow.receivedBy.name} (${receiptRow.receivedBy.role})` : (receiptRow.collectorName ?? t(lang, "systemLabel"))}</div>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
              <button type="button" className="sc-btn" onClick={() => window.print()}>{t(lang, "printBtn")}</button>
              <button type="button" className="sc-btn primary" onClick={() => setReceiptRow(null)}>{t(lang, "okBtn")}</button>
            </div>
          </div>
        </div>
      )}

      {replaceRow && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "transferBtn")} ({formatMoney(replaceRow.amountPaisa, lang)})</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setReplaceRow(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <p style={{ fontSize: 13, color: "var(--muted)" }}>{t(lang, "fromPrefix")} {replaceRow.clientName} ({replaceRow.pppoeUsername})</p>
            <form className="form" onSubmit={submitTransfer}>
              <label>{t(lang, "targetClientLabel")} *
                <select required value={targetClientId} onChange={(e) => setTargetClientId(e.target.value)}>
                  <option value="">{t(lang, "selectTargetClientOpt")}</option>
                  {clientList.filter((c) => c.id !== replaceRow.clientId).map((c) => (
                    <option key={c.id} value={c.id}>{c.name} ({c.pppoeUsername})</option>
                  ))}
                </select>
              </label>
              <label>{t(lang, "reasonRequiredLabel")} *
                <input required minLength={3} value={replaceReason} onChange={(e) => setReplaceReason(e.target.value)} placeholder={t(lang, "replaceReasonPlaceholder")} />
              </label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setReplaceRow(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "transferBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {refRow && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "refEditBtn")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setRefRow(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <p style={{ fontSize: 13, color: "var(--muted)" }}>{refRow.clientName} · {formatMoney(refRow.amountPaisa, lang)}</p>
            <form className="form" onSubmit={submitRefEdit}>
              <label>{t(lang, "newRefLabel")} *
                <input required value={newRef} onChange={(e) => setNewRef(e.target.value)} />
              </label>
              <label>{t(lang, "auditReasonLabel")} *
                <input required minLength={2} value={refReason} onChange={(e) => setRefReason(e.target.value)} placeholder={t(lang, "refEditReasonPlaceholder")} />
              </label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setRefRow(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
      {showCoupons && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(540px, 96vw)", maxHeight: "88vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "couponCodeLabel")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setShowCoupons(false)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form
              className="form"
              style={{ marginTop: 10, marginBottom: 14 }}
              onSubmit={async (e) => {
                e.preventDefault();
                await api("/v1/merchant/billing/coupons", {
                  method: "POST",
                  json: {
                    code: cpnCode.trim(),
                    discountTaka: Number(cpnDisc),
                    minBillTaka: Math.max(0, Number(cpnMinBill || 0)),
                    ...(cpnExpires ? { expiresAt: cpnExpires } : {}),
                  },
                });
                setCpnCode(""); setCpnDisc(""); setCpnMinBill("0"); setCpnExpires("");
                api<{ items: typeof coupons }>("/v1/merchant/billing/coupons").then((r) => setCoupons(r.items)).catch(() => {});
              }}
            >
              <div className="wiz-grid">
                <label>{t(lang, "couponCodeFieldLabel")}
                  <input required placeholder={t(lang, "couponCodePlaceholder")} value={cpnCode} onChange={(e) => setCpnCode(e.target.value)} />
                </label>
                <label>{t(lang, "couponDiscountFieldLabel")}
                  <input required type="number" min={1} placeholder="100" value={cpnDisc} onChange={(e) => setCpnDisc(e.target.value)} />
                </label>
              </div>
              <div className="wiz-grid">
                <label>{t(lang, "couponMinBillFieldLabel")}
                  <input type="number" min={0} value={cpnMinBill} onChange={(e) => setCpnMinBill(e.target.value)} />
                </label>
                <label>{t(lang, "couponExpiresFieldLabel")}
                  <DateInput value={cpnExpires} onChange={setCpnExpires} />
                </label>
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
            {coupons.map((c) => (
              <div key={c.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "8px 0", borderTop: "1px solid var(--line)" }}>
                <div>
                  <code>{c.code}</code>{" "}
                  <strong>{formatMoney(c.discountPaisa, lang)}</strong>
                  <div style={{ fontSize: 11.5, color: "var(--muted)" }}>
                    {t(lang, "couponMinBillFieldLabel")}: {formatMoney(c.minBillPaisa ?? 0, lang)} · {t(lang, "couponExpiresFieldLabel")}: {formatDisplayDate(c.expiresAt, lang)}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <span className={`pill ${c.active ? "green" : "gray"}`}>{formatStatusLabel(c.active ? "active" : "inactive", lang)}</span>
                  <button
                    type="button"
                    className="sc-btn"
                    style={{ fontSize: 11.5, padding: "3px 8px" }}
                    onClick={async () => {
                      await api(`/v1/merchant/billing/coupons/${c.id}`, { method: "PATCH", json: { active: !c.active } });
                      api<{ items: typeof coupons }>("/v1/merchant/billing/coupons").then((r) => setCoupons(r.items)).catch(() => {});
                    }}
                  >
                    {c.active ? t(lang, "deactivateBtn") : t(lang, "activateBtn")}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </Shell>
  );
}

export default function TotalCollectionPage() {
  return (
    <Suspense fallback={<div style={{ padding: 24 }}>…</div>}>
      <TotalCollectionInner />
    </Suspense>
  );
}
