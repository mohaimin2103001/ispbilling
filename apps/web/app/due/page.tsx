"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState, type FormEvent } from "react";
import { ClientStatusDot } from "../../components/ClientStatusDot";
import { DateInput } from "../../components/DateInput";
import { RechargeModal } from "../../components/RechargeModal";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDisplayDate, formatHoldReason, formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";
import { TableBox } from "../../components/TableBox";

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
  areasWithDue?: { id: string; name: string; dueCount: number }[];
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
  holdReasonKey?: string | null;
  createdAt: string;
}

function BillingDueInner() {
  const { lang, me } = useAppShell();
  const searchParams = useSearchParams();
  const tab = (searchParams.get("tab") ?? "due") as "due" | "free" | "vip" | "advance" | "resellers" | "deposits" | "unmatched" | "reports" | "vat" | "refunds";

  const [dueQ, setDueQ] = useState("");
  const [duePopId, setDuePopId] = useState("");
  const [dueZoneId, setDueZoneId] = useState("");
  const [dueAreaId, setDueAreaId] = useState("");
  const [vatMonth, setVatMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [vatData, setVatData] = useState<{ month: string; totalVatPaisa: number; count: number; items: { id: string; code: string; clientName: string; phone?: string | null; pppoeUsername: string | null; billPaisa: number; discountPaisa: number; vatPercent: number; vatPaisa: number; billingMonth: string; createdAt: string }[] } | null>(null);
  const [refundRows, setRefundRows] = useState<{ id: string; code: string; clientName: string; phone?: string | null; pppoeUsername: string | null; amountPaisa: number; method: string; reason: string; rolledBackValidity: boolean; closedMonth: boolean; createdByName: string | null; createdAt: string }[]>([]);

  const [dueData, setDueData] = useState<DuePayload | null>(null);
  const [specialLists, setSpecialLists] = useState<{ free: DueRow[]; vip: DueRow[]; advance: DueRow[] }>({ free: [], vip: [], advance: [] });
  const [resellerDue, setResellerDue] = useState<ResellerDueItem[]>([]);
  const [cashRows, setCashRows] = useState<CashBalanceRow[]>([]);
  const [unmatchedRows, setUnmatchedRows] = useState<UnmatchedTransfer[]>([]);
  const [unmatchedQ, setUnmatchedQ] = useState("");
  const [unmatchedClients, setUnmatchedClients] = useState<{ id: string; code: string; name: string; pppoeUsername: string }[]>([]);
  const [unmatchedPick, setUnmatchedPick] = useState<Record<string, string>>({});

  // Part 6.5: Deposit filters + history
  const [depositRows, setDepositRows] = useState<{ id: string; fullName: string; amountPaisa: number; method: string; status: string; createdAt: string }[]>([]);
  const [depFrom, setDepFrom] = useState("");
  const [depTo, setDepTo] = useState("");
  const [depStatus, setDepStatus] = useState("");
  const [depBy, setDepBy] = useState("");

  // Part 6.4: Client Report Filter
  const [repBillFrom, setRepBillFrom] = useState("");
  const [repBillTo, setRepBillTo] = useState("");
  const [repBillingType, setRepBillingType] = useState("");
  const [repBillType, setRepBillType] = useState("");
  const [repMethod, setRepMethod] = useState("");
  const [repDiscount, setRepDiscount] = useState("");
  const [repMinAmt, setRepMinAmt] = useState("");
  const [repMaxAmt, setRepMaxAmt] = useState("");
  const [repPopId, setRepPopId] = useState("");
  const [repZoneId, setRepZoneId] = useState("");
  const [repAreaId, setRepAreaId] = useState("");
  const [repBoxId, setRepBoxId] = useState("");
  const [repCollector, setRepCollector] = useState("");
  const [repClientType, setRepClientType] = useState("");
  const [repData, setRepData] = useState<{ count: number; totalAmountPaisa: number; totalDiscountPaisa: number; items: { id: string; receivedAt: string; clientCode: string; clientName: string; phone?: string | null; pppoeUsername: string | null; method: string; amountPaisa: number; discountPaisa: number; billPaisa: number; duePaisa: number; receivedByName: string; popName: string | null; zoneName: string | null; areaName: string | null }[] } | null>(null);
  const [repMonth, setRepMonth] = useState("");
  const [repCols, setRepCols] = useState<string[]>(["date", "client", "pppoe", "phone", "method", "bill", "due", "amount", "discount", "receivedBy"]);
  const [pops, setPops] = useState<{ id: string; name: string }[]>([]);
  const [zones, setZones] = useState<{ id: string; popId: string; name: string }[]>([]);
  const [areas, setAreas] = useState<{ id: string; zoneId: string; name: string }[]>([]);
  const [boxes, setBoxes] = useState<{ id: string; name: string }[]>([]);
  const [staffOpts, setStaffOpts] = useState<{ id: string; name: string }[]>([]);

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

  const loadDeposits = useCallback((f = depFrom, tDate = depTo, st = depStatus, by = depBy) => {
    const qs = new URLSearchParams();
    if (f) qs.set("dateFrom", f);
    if (tDate) qs.set("dateTo", tDate);
    if (st) qs.set("status", st);
    if (by) qs.set("depositBy", by);
    api<{ items: typeof depositRows }>(`/v1/merchant/accounts/deposits?${qs}`).then((r) => setDepositRows(r.items)).catch(() => {});
  }, [depFrom, depTo, depStatus, depBy]);

  const loadClientReports = useCallback(() => {
    const qs = new URLSearchParams();
    if (dueQ.trim()) qs.set("q", dueQ.trim());
    if (repBillFrom) qs.set("billFrom", repBillFrom);
    if (repBillTo) qs.set("billTo", repBillTo);
    if (repBillingType) qs.set("billingType", repBillingType);
    if (repBillType) qs.set("billType", repBillType);
    if (repMethod) qs.set("method", repMethod);
    if (repDiscount) qs.set("discount", repDiscount);
    if (repMinAmt) qs.set("minAmount", repMinAmt);
    if (repMaxAmt) qs.set("maxAmount", repMaxAmt);
    if (repPopId) qs.set("popId", repPopId);
    if (repZoneId) qs.set("zoneId", repZoneId);
    if (repAreaId) qs.set("areaId", repAreaId);
    if (repBoxId) qs.set("boxId", repBoxId);
    if (repCollector) qs.set("collectedBy", repCollector);
    if (repClientType) qs.set("clientType", repClientType);
    api<typeof repData>(`/v1/merchant/billing/client-reports?${qs}`).then(setRepData).catch(() => {});
  }, [dueQ, repBillFrom, repBillTo, repBillingType, repBillType, repMethod, repDiscount, repMinAmt, repMaxAmt, repPopId, repZoneId, repAreaId, repBoxId, repCollector, repClientType]);

  const loadAll = useCallback(() => {
    const trimmedQ = dueQ.trim();
    const dueQs = new URLSearchParams();
    if (duePopId) dueQs.set("popId", duePopId);
    if (dueZoneId) dueQs.set("zoneId", dueZoneId);
    if (dueAreaId) dueQs.set("areaId", dueAreaId);
    if (trimmedQ) dueQs.set("q", trimmedQ);
    const qSuffix = trimmedQ ? `?q=${encodeURIComponent(trimmedQ)}` : "";
    api<DuePayload>(`/v1/merchant/billing/due${dueQs.toString() ? `?${dueQs}` : ""}`).then(setDueData).catch(() => {});
    api<typeof specialLists>(`/v1/merchant/billing/special-lists${qSuffix}`).then(setSpecialLists).catch(() => {});
    api<{ items: ResellerDueItem[] }>(`/v1/merchant/billing/due/resellers${qSuffix}`).then((r) => setResellerDue(r.items)).catch(() => {});
    api<{ items: CashBalanceRow[] }>("/v1/merchant/accounts/cash-balances").then((r) => setCashRows(r.items)).catch(() => {});
    api<{ items: UnmatchedTransfer[] }>("/v1/merchant/payments/unmatched").then((r) => setUnmatchedRows(r.items)).catch(() => {});
    loadDeposits();
    api<{ pops: typeof pops; zones: typeof zones; areas: typeof areas; boxes?: typeof boxes }>("/v1/merchant/hierarchy/options").then((h) => {
      setPops(h.pops ?? []);
      setZones(h.zones ?? []);
      setAreas(h.areas ?? []);
      setBoxes(h.boxes ?? []);
    }).catch(() => {});
    api<{ items: typeof staffOpts }>("/v1/merchant/employees").then((r) => setStaffOpts(r.items ?? [])).catch(() => {});
  }, [loadDeposits, dueQ, duePopId, dueZoneId, dueAreaId]);

  useEffect(() => {
    if (tab === "vat") {
      const qs = new URLSearchParams({ month: vatMonth });
      if (dueQ.trim()) qs.set("q", dueQ.trim());
      api<typeof vatData>(`/v1/merchant/billing/vat-report?${qs}`).then(setVatData).catch(() => {});
    } else if (tab === "refunds") {
      const qSuffix = dueQ.trim() ? `?q=${encodeURIComponent(dueQ.trim())}` : "";
      api<{ items: typeof refundRows }>(`/v1/merchant/billing/refunds${qSuffix}`).then((r) => setRefundRows(r.items ?? [])).catch(() => {});
    }
  }, [tab, vatMonth, dueQ]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);
  useEffect(() => {
    if (tab === "reports") loadClientReports();
  }, [tab, loadClientReports]);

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
          json: { date: promiseDate },
        });
      }
      setMsg(`${collectDueRow.name}: ✓`);
      setCollectDueRow(null);
      loadAll();
    } catch (ex) {
      setErr(errText(lang, ex));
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
      setErr(errText(lang, ex));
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
      setErr(errText(lang, ex));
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
      setErr(errText(lang, ex));
    }
  };

  const collectAmtPaisa = Math.max(0, Math.round((Number(collectAmt) || 0) * 100));
  const newDuePreview = collectDueRow ? Math.max(0, collectDueRow.duePaisa - collectAmtPaisa) : 0;
  const resellerPayPaisa = Math.max(0, Math.round((Number(resellerPayAmt) || 0) * 100));
  const resellerNewDue = payReseller ? Math.max(0, payReseller.duePaisa - resellerPayPaisa) : 0;

  const bucketLabel = (bucket: string) => {
    if (bucket === "current") return t(lang, "dueTodayLabel");
    if (bucket === "1_7") return `${formatNum("1", lang)}–${formatNum("7", lang)} ${t(lang, "daysWord")}`;
    if (bucket === "8_30") return `${formatNum("8", lang)}–${formatNum("30", lang)} ${t(lang, "daysWord")}`;
    if (bucket === "30_plus") return `${formatNum("30", lang)}+ ${t(lang, "daysWord")}`;
    return bucket;
  };

  const renderDueTable = (rows: DueRow[], title: string, subtotalPaisa: number) => (
    <div className="card" style={{ marginBottom: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
        <h3 style={{ margin: 0 }}>{title} ({formatNum(rows.length, lang)})</h3>
        <span className="pill amber">{t(lang, "dueSubtotalLabel")}: {formatMoney(subtotalPaisa, lang)}</span>
      </div>
      <TableBox>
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
                <td>{c.pppoeUsername || "—"}</td>
                <td>{c.phone || "—"}</td>
                <td style={{ color: "var(--red)", fontWeight: 700 }}>{formatMoney(c.duePaisa, lang)}</td>
                <td>{formatNum(c.overdueDays, lang)} <span className="pill amber">{bucketLabel(c.ageingBucket)}</span></td>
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
                    {c.clientType !== "free" && (
                      <button
                        type="button"
                        className="sc-btn primary"
                        style={{ flex: 1 }}
                        disabled={c.status === "blocked"}
                        title={c.status === "blocked" ? t(lang, "blockedClientNoRechargeTitle") : undefined}
                        onClick={() => setRechargeTarget(c)}
                      >
                        {t(lang, "rechargeBtn")}
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "noDueClients")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
    </div>
  );

  return (
    <Shell>
      <h2 style={{ margin: "0 0 10px 0" }}>{t(lang, "billingCollectionNav")}</h2>
      {/* Unified Billing & Collection Sub-Navigation Pills */}
      <div className="toolbar" style={{ marginBottom: 14, gap: 6, flexWrap: "wrap" }}>
        <Link className="sc-btn" href="/collect/">{t(lang, "totalCollectionNav")}</Link>
        <Link className={`sc-btn ${tab === "due" ? "primary" : ""}`} href="/due/">{t(lang, "dueNav")}</Link>
        <Link className={`sc-btn ${tab === "free" ? "primary" : ""}`} href="/due/?tab=free">{t(lang, "freeClientsNav")}</Link>
        <Link className={`sc-btn ${tab === "vip" ? "primary" : ""}`} href="/due/?tab=vip">{t(lang, "vipClientsNav")}</Link>
        <Link className={`sc-btn ${tab === "advance" ? "primary" : ""}`} href="/due/?tab=advance">{t(lang, "advanceClientsNav")}</Link>
        <Link className={`sc-btn ${tab === "resellers" ? "primary" : ""}`} href="/due/?tab=resellers">{t(lang, "resellerDueNav")}</Link>
        <Link className={`sc-btn ${tab === "deposits" ? "primary" : ""}`} href="/due/?tab=deposits">{t(lang, "employeeDepositsNav")}</Link>
        <Link className={`sc-btn ${tab === "unmatched" ? "primary" : ""}`} href="/due/?tab=unmatched">
          {t(lang, "unmatchedPaymentsNav")} ({formatNum(unmatchedRows.length, lang)})
        </Link>
        <Link className={`sc-btn ${tab === "reports" ? "primary" : ""}`} href="/due/?tab=reports">{t(lang, "clientReportFilterTab")}</Link>
        <Link className="sc-btn" href="/collect/?coupons=1">{t(lang, "couponMgmtTab")}</Link>
        <Link className={`sc-btn ${tab === "vat" ? "primary" : ""}`} href="/due/?tab=vat">{t(lang, "vatReportTab")}</Link>
        <Link className={`sc-btn ${tab === "refunds" ? "primary" : ""}`} href="/due/?tab=refunds">{t(lang, "refundsTab")}</Link>
      </div>

      {/* Unified Search Bar across searchable Billing & Collection tabs (3.6) */}
      {(tab === "due" || tab === "free" || tab === "vip" || tab === "advance" || tab === "resellers" || tab === "reports" || tab === "vat" || tab === "refunds") && (
        <div className="toolbar" style={{ marginBottom: 12 }}>
          <input
            type="search"
            placeholder={t(lang, "clientSearchPlaceholder")}
            value={dueQ}
            onChange={(e) => setDueQ(e.target.value)}
            style={{ minWidth: 260, flex: 1, maxWidth: 460 }}
          />
          {dueQ && (
            <button type="button" className="sc-btn" onClick={() => setDueQ("")}>
              {t(lang, "resetFiltersBtn")}
            </button>
          )}
        </div>
      )}

      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      {/* TAB 1: Due — Separate Normal Due & VIP Due sections + Combined Total Summary + POP/Zone/AreasWithDue Filter */}
      {tab === "due" && dueData && (
        <>
          <div className="toolbar" style={{ marginBottom: 12 }}>
            <select value={duePopId} onChange={(e) => { setDuePopId(e.target.value); setDueZoneId(""); setDueAreaId(""); }}>
              <option value="">{t(lang, "popLabel")}: {t(lang, "allStatus")}</option>
              {pops.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <select value={dueZoneId} onChange={(e) => { setDueZoneId(e.target.value); setDueAreaId(""); }}>
              <option value="">{t(lang, "zoneLabel")}: {t(lang, "allStatus")}</option>
              {zones.filter((z) => !duePopId || z.popId === duePopId).map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
            </select>
            <select value={dueAreaId} onChange={(e) => setDueAreaId(e.target.value)}>
              <option value="">{t(lang, "areaLabel")}: {t(lang, "allStatus")}</option>
              {(dueData.areasWithDue ?? []).map((a) => (
                <option key={a.id} value={a.id}>{a.name} ({formatNum(a.dueCount, lang)})</option>
              ))}
            </select>
            {(duePopId || dueZoneId || dueAreaId) && (
              <button type="button" className="sc-btn" onClick={() => { setDuePopId(""); setDueZoneId(""); setDueAreaId(""); }}>
                {t(lang, "resetFiltersBtn")}
              </button>
            )}
          </div>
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
          <TableBox>
            <table>
              <thead><tr><th>{t(lang, "codeCol")}</th><th>{t(lang, "nameCol")}</th><th>PPPoE</th><th>{t(lang, "phone")}</th><th>{t(lang, "packageCol")}</th><th>{t(lang, "statusCol")}</th></tr></thead>
              <tbody>
                {specialLists.free.map((c) => (
                  <tr key={c.id}>
                    <td>{c.code}</td>
                    <td><span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><ClientStatusDot online={c.isOnline} lang={lang} />{c.name}</span></td>
                    <td>{c.pppoeUsername || "—"}</td>
                    <td>{c.phone || "—"}</td>
                    <td>{c.packageName ?? "—"}</td>
                    <td><span className="pill gray" style={{ whiteSpace: "nowrap" }}>{formatStatusLabel(c.status, lang)}</span></td>
                  </tr>
                ))}
                {specialLists.free.length === 0 && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </TableBox>
        </div>
      )}

      {/* TAB 3: VIP — Collect Due only (2.8: VIP has no expiry date & no Recharge button) */}
      {tab === "vip" && (
        <div className="card">
          <h3>{t(lang, "vipClientsNav")} ({formatNum(specialLists.vip.length, lang)})</h3>
          <TableBox>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "codeCol")}</th>
                  <th>{t(lang, "nameCol")}</th>
                  <th>PPPoE</th>
                  <th>{t(lang, "phone")}</th>
                  <th>{t(lang, "billCol")}</th>
                  <th>{t(lang, "dueAmountCol")}</th>
                  <th style={{ width: 160 }}>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {specialLists.vip.map((c) => (
                  <tr key={c.id}>
                    <td>{c.code}</td>
                    <td><span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><ClientStatusDot online={c.isOnline} lang={lang} />{c.name}</span></td>
                    <td>{c.pppoeUsername || "—"}</td>
                    <td>{c.phone || "—"}</td>
                    <td>{formatMoney(c.monthlyBillPaisa ?? 0, lang)}</td>
                    <td style={{ color: c.duePaisa > 0 ? "var(--red)" : "var(--green-600)", fontWeight: 700 }}>{formatMoney(c.duePaisa, lang)}</td>
                    <td>
                      <button type="button" className="sc-btn" disabled={c.duePaisa <= 0} onClick={() => openCollectDue(c)}>
                        {t(lang, "collectDueBtn")}
                      </button>
                    </td>
                  </tr>
                ))}
                {specialLists.vip.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </TableBox>
        </div>
      )}

      {/* TAB 4: Advance — Point 5: Must show Expire Date */}
      {tab === "advance" && (
        <div className="card">
          <h3>{t(lang, "advanceClientsNav")} ({formatNum(specialLists.advance.length, lang)})</h3>
          <TableBox>
            <table>
              <thead><tr><th>{t(lang, "codeCol")}</th><th>{t(lang, "nameCol")}</th><th>PPPoE</th><th>{t(lang, "phone")}</th><th>{t(lang, "packageCol")}</th><th>{t(lang, "advanceAmountLabel")}</th><th>{t(lang, "expireDate")}</th></tr></thead>
              <tbody>
                {specialLists.advance.map((c) => (
                  <tr key={c.id}>
                    <td>{c.code}</td>
                    <td><span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><ClientStatusDot online={c.isOnline} lang={lang} />{c.name}</span></td>
                    <td>{c.pppoeUsername || "—"}</td>
                    <td>{c.phone || "—"}</td>
                    <td>{c.packageName ?? "—"}</td>
                    <td style={{ color: "var(--green-600)", fontWeight: 700 }}>{formatMoney(c.advancePaisa ?? 0, lang)}</td>
                    <td>{formatDisplayDate(c.expiresOn ?? null, lang)}</td>
                  </tr>
                ))}
                {specialLists.advance.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </TableBox>
        </div>
      )}

      {/* TAB 5: Reseller Due */}
      {tab === "resellers" && (
        <div className="card">
          <h3>{t(lang, "resellerDueNav")} ({formatNum(resellerDue.length, lang)})</h3>
          <TableBox>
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
          </TableBox>
        </div>
      )}

      {/* TAB 6: Employee Collection & Deposit (Part 6.5 Deposit Filter + Ledger + Deposits) */}
      {tab === "deposits" && (
        <div style={{ display: "grid", gap: 16 }}>
          <div className="card">
            <h3>{t(lang, "employeeDepositsNav")}</h3>
            <TableBox>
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
                          {t(lang, "notifyBtn")}
                        </button>
                      </td>
                    </tr>
                  ))}
                  {cashRows.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
                </tbody>
              </table>
            </TableBox>
          </div>

          <div className="card">
            <h3>{t(lang, "depositRequestsTitle")}</h3>
            <div className="toolbar" style={{ marginTop: 10 }}>
              <div style={{ width: 145 }}><DateInput value={depFrom} onChange={setDepFrom} placeholder={t(lang, "ac_fromDate")} /></div>
              <div style={{ width: 145 }}><DateInput value={depTo} onChange={setDepTo} placeholder={t(lang, "ac_toDate")} /></div>
              <select value={depStatus} onChange={(e) => setDepStatus(e.target.value)}>
                <option value="">{t(lang, "statusCol")}: {t(lang, "allStatus")}</option>
                <option value="pending">{t(lang, "pendingStatus")}</option>
                <option value="approved">{t(lang, "approveBtn")}</option>
                <option value="rejected">{t(lang, "rejectBtn")}</option>
              </select>
              <select value={depBy} onChange={(e) => setDepBy(e.target.value)}>
                <option value="">{t(lang, "employeeCol")}: {t(lang, "allStatus")}</option>
                {cashRows.map((c) => <option key={c.employeeId} value={c.employeeId}>{c.fullName}</option>)}
              </select>
              <button type="button" className="sc-btn primary" onClick={() => loadDeposits(depFrom, depTo, depStatus, depBy)}>{t(lang, "filterBtn")}</button>
              <button type="button" className="sc-btn" onClick={() => { setDepFrom(""); setDepTo(""); setDepStatus(""); setDepBy(""); loadDeposits("", "", "", ""); }}>{t(lang, "resetFiltersBtn")}</button>
            </div>
            <TableBox>
              <table>
                <thead><tr><th>{t(lang, "employeeCol")}</th><th>{t(lang, "amountTakaLabel")}</th><th>{t(lang, "methodCol")}</th><th>{t(lang, "statusCol")}</th><th>{t(lang, "dateCol")}</th></tr></thead>
                <tbody>
                  {depositRows.map((d) => (
                    <tr key={d.id}>
                      <td><strong>{d.fullName}</strong></td>
                      <td>{formatMoney(Number(d.amountPaisa), lang)}</td>
                      <td>{d.method}</td>
                      <td><span className={`pill ${d.status === "approved" ? "green" : d.status === "rejected" ? "red" : "amber"}`}>{d.status}</span></td>
                      <td>{formatDisplayDate(d.createdAt, lang)}</td>
                    </tr>
                  ))}
                  {depositRows.length === 0 && <tr><td colSpan={5} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
                </tbody>
              </table>
            </TableBox>
          </div>
        </div>
      )}

      {/* TAB 8: Part 6.4 Client Report Filter */}
      {tab === "reports" && (
        <div className="card">
          <h3 style={{ margin: 0 }}>{t(lang, "clientReportFilterTab")}</h3>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(195px, 1fr))",
              gap: "12px 14px",
              alignItems: "end",
              marginTop: 12,
              marginBottom: 14,
            }}
          >
            <label className="wiz-field">
              <span>{t(lang, "regenerationMonthLabel")}</span>
              <input
                type="month"
                value={repMonth}
                onChange={(e) => {
                  const m = e.target.value;
                  setRepMonth(m);
                  if (m && /^\d{4}-\d{2}$/.test(m)) {
                    const y = Number(m.slice(0, 4));
                    const mo = Number(m.slice(5, 7));
                    const lastDay = new Date(Date.UTC(y, mo, 0)).getUTCDate();
                    setRepBillFrom(`${m}-01`);
                    setRepBillTo(`${m}-${String(lastDay).padStart(2, "0")}`);
                  }
                }}
              />
            </label>
            <label className="wiz-field">
              <span>{t(lang, "fromDate")}</span>
              <DateInput value={repBillFrom} onChange={setRepBillFrom} />
            </label>
            <label className="wiz-field">
              <span>{t(lang, "toDate")}</span>
              <DateInput value={repBillTo} onChange={setRepBillTo} />
            </label>
            <label className="wiz-field">
              <span>{t(lang, "billingSystemLabel")}</span>
              <select value={repBillingType} onChange={(e) => setRepBillingType(e.target.value)}>
                <option value="">{t(lang, "allStatus")}</option>
                <option value="fixed_date">{t(lang, "monthlyFixedPill")}</option>
                <option value="date_to_date">{t(lang, "dateToDatePill")}</option>
              </select>
            </label>
            <label className="wiz-field">
              <span>{t(lang, "statusCol")}</span>
              <select value={repBillType} onChange={(e) => setRepBillType(e.target.value)}>
                <option value="">{t(lang, "allStatus")}</option>
                <option value="paid">{t(lang, "paid")}</option>
                <option value="due">{t(lang, "dueCard")}</option>
              </select>
            </label>
            <label className="wiz-field">
              <span>{t(lang, "methodCol")}</span>
              <select value={repMethod} onChange={(e) => setRepMethod(e.target.value)}>
                <option value="">{t(lang, "allStatus")}</option>
                <option value="cash">{t(lang, "cashMethod")}</option>
                <option value="bkash">bKash</option>
                <option value="nagad">Nagad</option>
                <option value="gateway">{t(lang, "lg_gateway")}</option>
              </select>
            </label>
            <label className="wiz-field">
              <span>{t(lang, "discountTitle")}</span>
              <select value={repDiscount} onChange={(e) => setRepDiscount(e.target.value)}>
                <option value="">{t(lang, "allStatus")}</option>
                <option value="yes">{t(lang, "yesLabel")}</option>
                <option value="no">{t(lang, "noLabel")}</option>
              </select>
            </label>
            <label className="wiz-field">
              <span>POP</span>
              <select value={repPopId} onChange={(e) => { setRepPopId(e.target.value); setRepZoneId(""); setRepAreaId(""); }}>
                <option value="">{t(lang, "allStatus")}</option>
                {pops.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
            <label className="wiz-field">
              <span>{t(lang, "zoneLabel")}</span>
              <select value={repZoneId} onChange={(e) => { setRepZoneId(e.target.value); setRepAreaId(""); }}>
                <option value="">{t(lang, "allStatus")}</option>
                {zones.filter((z) => !repPopId || z.popId === repPopId).map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
              </select>
            </label>
            <label className="wiz-field">
              <span>{t(lang, "areaLabel")}</span>
              <select value={repAreaId} onChange={(e) => setRepAreaId(e.target.value)}>
                <option value="">{t(lang, "allStatus")}</option>
                {areas.filter((a) => !repZoneId || a.zoneId === repZoneId).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            </label>
            <label className="wiz-field">
              <span>{t(lang, "lg_box")}</span>
              <select value={repBoxId} onChange={(e) => setRepBoxId(e.target.value)}>
                <option value="">{t(lang, "allStatus")}</option>
                {boxes.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </label>
            <label className="wiz-field">
              <span>{t(lang, "collectedByAutoLabel")}</span>
              <select value={repCollector} onChange={(e) => setRepCollector(e.target.value)}>
                <option value="">{t(lang, "allStatus")}</option>
                {staffOpts.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </label>
            <label className="wiz-field">
              <span>{t(lang, "clientTypeLabel")}</span>
              <select value={repClientType} onChange={(e) => setRepClientType(e.target.value)}>
                <option value="">{t(lang, "allStatus")}</option>
                <option value="regular">{t(lang, "regularStatus")}</option>
                <option value="vip">{t(lang, "vipStatus")}</option>
                <option value="free">{t(lang, "freeStatus")}</option>
              </select>
            </label>
            <label className="wiz-field">
              <span>{t(lang, "minAmountLabel")}</span>
              <input type="number" placeholder="0" value={repMinAmt} onChange={(e) => setRepMinAmt(e.target.value)} />
            </label>
            <label className="wiz-field">
              <span>{t(lang, "maxAmountLabel")}</span>
              <input type="number" placeholder="0" value={repMaxAmt} onChange={(e) => setRepMaxAmt(e.target.value)} />
            </label>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginBottom: 14 }}>
            <button type="button" className="sc-btn primary" onClick={loadClientReports}>{t(lang, "save")}</button>
            <button type="button" className="sc-btn" onClick={() => {
              setRepMonth(""); setRepBillFrom(""); setRepBillTo(""); setRepBillingType(""); setRepBillType(""); setRepMethod("");
              setRepDiscount(""); setRepMinAmt(""); setRepMaxAmt(""); setRepPopId(""); setRepZoneId("");
              setRepAreaId(""); setRepBoxId(""); setRepCollector(""); setRepClientType("");
              setTimeout(loadClientReports, 50);
            }}>{t(lang, "resetFiltersBtn")}</button>
            {me?.role === "merchant" && repData && repData.items.length > 0 && (() => {
              const allCols: { key: string; label: string; getVal: (r: NonNullable<typeof repData>["items"][0]) => string }[] = [
                { key: "date", label: t(lang, "dateCol"), getVal: (r) => formatDisplayDate(r.receivedAt, lang) },
                { key: "client", label: t(lang, "clientNameCol"), getVal: (r) => `${r.clientName} (${r.clientCode})` },
                { key: "pppoe", label: "PPPoE", getVal: (r) => r.pppoeUsername || "—" },
                { key: "phone", label: t(lang, "phone"), getVal: (r) => r.phone || "—" },
                { key: "method", label: t(lang, "methodCol"), getVal: (r) => r.method },
                { key: "bill", label: t(lang, "billBucketLabel"), getVal: (r) => String(Math.round(r.billPaisa / 100)) },
                { key: "due", label: t(lang, "dueCol"), getVal: (r) => String(Math.round(r.duePaisa / 100)) },
                { key: "amount", label: t(lang, "amountTakaLabel"), getVal: (r) => String(Math.round(r.amountPaisa / 100)) },
                { key: "discount", label: t(lang, "discountTitle"), getVal: (r) => String(Math.round(r.discountPaisa / 100)) },
                { key: "zone", label: t(lang, "zoneCol"), getVal: (r) => [r.popName, r.zoneName, r.areaName].filter(Boolean).join(" / ") || "—" },
                { key: "receivedBy", label: t(lang, "receivedByCol"), getVal: (r) => r.receivedByName },
              ];
              const activeCols = allCols.filter((c) => repCols.includes(c.key));
              const downloadReport = (ext: "csv" | "xls") => {
                const cols = activeCols.length > 0 ? activeCols : allCols;
                const esc = (s: string) => `"${String(s).replace(/"/g, '""')}"`;
                const lines = [cols.map((c) => esc(c.label)).join(","), ...repData.items.map((r) => cols.map((c) => esc(c.getVal(r))).join(","))];
                const blob = new Blob(["\ufeff" + lines.join("\r\n")], { type: ext === "xls" ? "application/vnd.ms-excel;charset=utf-8;" : "text/csv;charset=utf-8;" });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `client-report-${repMonth || repBillFrom || "all"}.${ext}`;
                a.click();
                URL.revokeObjectURL(url);
              };
              return (
                <>
                  <button type="button" className="sc-btn" onClick={() => downloadReport("csv")}>{t(lang, "exportCsvBtn")}</button>
                  <button type="button" className="sc-btn" onClick={() => downloadReport("xls")}>{t(lang, "exportExcelBtn")}</button>
                  <button type="button" className="sc-btn" onClick={() => window.print()}>{t(lang, "exportPdfBtn")}</button>
                </>
              );
            })()}
          </div>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", fontSize: 12, marginTop: 10, marginBottom: 10 }}>
            <strong>{t(lang, "selectColumnsLabel")}:</strong>
            {[
              { key: "date", label: t(lang, "dateCol") },
              { key: "client", label: t(lang, "clientNameCol") },
              { key: "pppoe", label: "PPPoE" },
              { key: "phone", label: t(lang, "phone") },
              { key: "method", label: t(lang, "methodCol") },
              { key: "bill", label: t(lang, "billBucketLabel") },
              { key: "due", label: t(lang, "dueCol") },
              { key: "amount", label: t(lang, "amountTakaLabel") },
              { key: "discount", label: t(lang, "discountTitle") },
              { key: "zone", label: t(lang, "zoneCol") },
              { key: "receivedBy", label: t(lang, "receivedByCol") },
            ].map((col) => (
              <label key={col.key} style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={repCols.includes(col.key)}
                  onChange={() => setRepCols((prev) => prev.includes(col.key) ? prev.filter((k) => k !== col.key) : [...prev, col.key])}
                />
                <span>{col.label}</span>
              </label>
            ))}
          </div>
          {repData && (
            <>
              <div style={{ marginBottom: 10, fontSize: 13 }}>
                {t(lang, "countCol")}: <strong>{formatNum(repData.count, lang)}</strong> · {t(lang, "totalLabel")}: <strong>{formatMoney(repData.totalAmountPaisa, lang)}</strong> · {t(lang, "discountTitle")}: <strong>{formatMoney(repData.totalDiscountPaisa, lang)}</strong>
              </div>
              <TableBox>
                <table>
                  <thead>
                    <tr>
                      {repCols.includes("date") && <th>{t(lang, "dateCol")}</th>}
                      {repCols.includes("client") && <th>{t(lang, "clientNameCol")}</th>}
                      {repCols.includes("pppoe") && <th>PPPoE</th>}
                      {repCols.includes("phone") && <th>{t(lang, "phone")}</th>}
                      {repCols.includes("method") && <th>{t(lang, "methodCol")}</th>}
                      {repCols.includes("bill") && <th>{t(lang, "billBucketLabel")}</th>}
                      {repCols.includes("due") && <th>{t(lang, "dueCol")}</th>}
                      {repCols.includes("amount") && <th>{t(lang, "amountTakaLabel")}</th>}
                      {repCols.includes("discount") && <th>{t(lang, "discountTitle")}</th>}
                      {repCols.includes("zone") && <th>{t(lang, "zoneCol")}</th>}
                      {repCols.includes("receivedBy") && <th>{t(lang, "receivedByCol")}</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {repData.items.map((r) => (
                      <tr key={r.id}>
                        {repCols.includes("date") && <td>{formatDisplayDate(r.receivedAt, lang)}</td>}
                        {repCols.includes("client") && <td>{r.clientName} ({r.clientCode})</td>}
                        {repCols.includes("pppoe") && <td>{r.pppoeUsername || "—"}</td>}
                        {repCols.includes("phone") && <td>{r.phone || "—"}</td>}
                        {repCols.includes("method") && <td>{r.method}</td>}
                        {repCols.includes("bill") && <td>{formatMoney(r.billPaisa, lang)}</td>}
                        {repCols.includes("due") && <td>{formatMoney(r.duePaisa, lang)}</td>}
                        {repCols.includes("amount") && <td><strong>{formatMoney(r.amountPaisa, lang)}</strong></td>}
                        {repCols.includes("discount") && <td>{formatMoney(r.discountPaisa, lang)}</td>}
                        {repCols.includes("zone") && <td>{[r.popName, r.zoneName, r.areaName].filter(Boolean).join(" / ") || "—"}</td>}
                        {repCols.includes("receivedBy") && <td>{r.receivedByName}</td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableBox>
            </>
          )}
        </div>
      )}

      {/* TAB 7: Unmatched Payments (Confirmation 3) */}
      {tab === "unmatched" && (
        <div className="card">
          <h3>{t(lang, "unmatchedPaymentsNav")} ({formatNum(unmatchedRows.length, lang)})</h3>
          <p style={{ color: "var(--muted)", marginTop: 4 }}>{t(lang, "unmatchedHint")}</p>
          <div className="toolbar"><input type="search" placeholder={t(lang, "clientSearchPlaceholder")} value={unmatchedQ} onChange={(e) => setUnmatchedQ(e.target.value)} /></div>
          <TableBox>
            <table>
              <thead><tr><th>{t(lang, "providerCol")}</th><th>{t(lang, "trxIdLabel")}</th><th>{t(lang, "senderCol")}</th><th>{t(lang, "referenceCol")}</th><th>{t(lang, "amountTakaLabel")}</th><th>{t(lang, "selectClientLabel")}</th><th /></tr></thead>
              <tbody>
                {unmatchedRows.map((tr) => (
                  <tr key={tr.id}>
                    <td>{tr.provider}</td>
                    <td>{tr.trxId}</td>
                    <td>{tr.senderMsisdn ?? "—"}</td>
                    <td>{tr.reference ?? "—"}</td>
                    <td>
                      <strong>{formatMoney(Number(tr.amountPaisa), lang)}</strong>
                      <div style={{ fontSize: 12, color: "var(--muted)" }}>{formatHoldReason(tr.holdReasonKey, lang)}</div>
                    </td>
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
          </TableBox>
        </div>
      )}

      {/* TAB 8: VAT Report */}
      {tab === "vat" && (
        <div className="card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 12 }}>
            <h3 style={{ margin: 0 }}>{t(lang, "vatReportTab")}</h3>
            <input type="month" value={vatMonth} onChange={(e) => setVatMonth(e.target.value)} style={{ maxWidth: 180 }} />
          </div>
          {vatData && (
            <>
              <div className="stats" style={{ marginBottom: 12 }}>
                <div className="stat"><div className="label">{t(lang, "vatLineLabel")}</div><div className="num">{formatMoney(vatData.totalVatPaisa, lang)}</div></div>
                <div className="stat"><div className="label">{t(lang, "countCol")}</div><div className="num">{formatNum(vatData.count, lang)}</div></div>
              </div>
              <TableBox>
                <table>
                  <thead>
                    <tr>
                      <th>{t(lang, "dateCol")}</th>
                      <th>{t(lang, "clientNameCol")}</th>
                      <th>PPPoE</th>
                      <th>{t(lang, "phone")}</th>
                      <th>{t(lang, "billCol")}</th>
                      <th>{t(lang, "discountTitle")}</th>
                      <th>{t(lang, "vatPercentLabel")}</th>
                      <th>{t(lang, "vatLineLabel")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {vatData.items.map((v) => {
                      const disc = Number(v.discountPaisa ?? 0);
                      const taxable = Math.max(0, Number(v.billPaisa) - disc);
                      return (
                        <tr key={v.id}>
                          <td>{formatDisplayDate(v.createdAt, lang)}</td>
                          <td>{v.clientName} ({v.code})</td>
                          <td><code>{v.pppoeUsername || "—"}</code></td>
                          <td>{v.phone || "—"}</td>
                          <td>{formatMoney(taxable, lang)}</td>
                          <td>{formatMoney(disc, lang)}</td>
                          <td>{formatNum(v.vatPercent, lang)}%</td>
                          <td><strong>{formatMoney(v.vatPaisa, lang)}</strong></td>
                        </tr>
                      );
                    })}
                    {vatData.items.length === 0 && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
                  </tbody>
                </table>
              </TableBox>
            </>
          )}
        </div>
      )}

      {/* TAB 9: Refunds Report */}
      {tab === "refunds" && (
        <div className="card">
          <h3>{t(lang, "refundsTab")} ({formatNum(refundRows.length, lang)})</h3>
          <TableBox style={{ marginTop: 10 }}>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "dateCol")}</th>
                  <th>{t(lang, "clientNameCol")}</th>
                  <th>PPPoE</th>
                  <th>{t(lang, "phone")}</th>
                  <th>{t(lang, "amountTakaLabel")}</th>
                  <th>{t(lang, "refundMethodLabel")}</th>
                  <th>{t(lang, "refundReasonLabel")}</th>
                  <th>{t(lang, "receivedByCol")}</th>
                </tr>
              </thead>
              <tbody>
                {refundRows.map((rf) => (
                  <tr key={rf.id}>
                    <td>{formatDisplayDate(rf.createdAt, lang)}</td>
                    <td>{rf.clientName} ({rf.code})</td>
                    <td><code>{rf.pppoeUsername || "—"}</code></td>
                    <td>{rf.phone || "—"}</td>
                    <td style={{ color: "var(--red)", fontWeight: 700 }}>{formatMoney(rf.amountPaisa, lang)}</td>
                    <td>{rf.method}{rf.rolledBackValidity ? " ↺" : ""}</td>
                    <td>{rf.reason}</td>
                    <td>{rf.createdByName ?? "—"}</td>
                  </tr>
                ))}
                {refundRows.length === 0 && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </TableBox>
        </div>
      )}

      {collectDueRow && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "collectDueBtn")}: {collectDueRow.name}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setCollectDueRow(null)}>×</button>
            </div>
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
            code: rechargeTarget.code,
            name: rechargeTarget.name,
            phone: rechargeTarget.phone,
            packageName: rechargeTarget.packageName,
            pppoeUsername: rechargeTarget.pppoeUsername,
            isOnline: rechargeTarget.isOnline,
            status: rechargeTarget.status,
            monthlyBillPaisa: rechargeTarget.monthlyBillPaisa ?? 0,
            duePaisa: rechargeTarget.duePaisa,
            advancePaisa: rechargeTarget.advancePaisa ?? 0,
            expiresOn: rechargeTarget.expiresOn,
          }}
          lang={lang}
          receivedByName={me?.name ?? "Staff"}
          partialDueCapPaisa={me?.partialDueCapPaisa ?? 20000}
          onClose={() => setRechargeTarget(null)}
          onSuccess={(res) => {
            setMsg(
              res
                ? `${rechargeTarget.name}: ${formatMoney(res.totalCollectedPaisa, lang)} · ${res.billingMonth} · ${res.method} · ${res.receivedByName ?? (me?.name ?? "")} · ${t(lang, "expireDate")}: ${formatDisplayDate(res.newExpiresOn, lang)}`
                : `${rechargeTarget.name}: ${t(lang, "rechargeBtn")} ✓`,
            );
            loadAll();
          }}
        />
      )}

      {payReseller && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "collectPaymentBtn")}: {payReseller.name}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setPayReseller(null)}>×</button>
            </div>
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
    <Suspense fallback={null}>
      <BillingDueInner />
    </Suspense>
  );
}
