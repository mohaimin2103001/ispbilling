"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { ClientStatusDot } from "../../components/ClientStatusDot";
import { DateInput } from "../../components/DateInput";
import { PasswordInput } from "../../components/PasswordInput";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDateTime, formatDisplayDate, formatMoney, formatNum, formatPercent, formatPriorityLabel, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";

interface RouterSummary {
  id: string;
  name: string;
  status: string;
  lastSyncAt: string | null;
  lastSyncStatus: string;
  totalUsers: number | null;
  onlineUsers: number | null;
  offlineUsers: number | null;
}

interface DashboardData {
  role: string;
  branchId?: string | null;
  activeBranch?: { id: string; name: string } | null;
  from: string;
  to: string;
  todayCollectionPaisa: number;
  rangeCollectionPaisa: number;
  totalClients: number;
  billingClients: number;
  activeClients: number;
  onlineClients: number;
  offlineClients: number;
  unknownOnlineClients?: number;
  expiredClients: number;
  dueClients: number;
  totalDuePaisa: number;
  smsBalancePaisa: number;
  routers: RouterSummary[];
  routerSync: RouterSummary | null;
  networkAlertsSummary?: {
    activeAlerts: number;
    mikrotikAlerts: number;
    oltOnuAlerts: number;
    critical: number;
    acknowledgedToday: number;
  };
  activeNetworkAlerts?: {
    id: string;
    category: "mikrotik" | "olt";
    alertType: string;
    severity: "critical" | "warning" | "info";
    deviceName: string;
    ponPort?: string | null;
    onuLabel?: string | null;
    reasonText: string;
    startedAt: string;
  }[];
  oltAlerts?: { id: string; oltName: string; ponPort?: string | null; onuSerial?: string | null; alertType: string; createdAt: string }[];
  expiryForecast: { date: string; count: number; totalBillPaisa: number }[];
  actionCounters: {
    unmatchedPaymentsWaiting: number;
    expiringTodayPaid: number;
    expiringTodayUnpaid: number;
  };
  rangeSeries: { day: string; totalPaisa: number }[];
  targetVsAchievement?: {
    month: string;
    billableClients: number;
    targetPaisa: number;
    achievedPaisa: number;
    monthlyBillCollectedPaisa?: number;
    dueCollectedPaisa?: number;
    dueTargetPaisa?: number;
    duePercent?: number;
    openDuePaisa?: number;
    advanceCollectedPaisa?: number;
    connectionFeePaisa?: number;
    storeSalesPaisa?: number;
    resellerCollectedPaisa?: number;
    resellerDuePaisa?: number;
    resellerTargetPaisa?: number;
    resellerPercent?: number;
    remainingPaisa: number;
    percent: number;
  };
}

interface PackageItem {
  id: string;
  name: string;
  pricePaisa: number;
}

interface ClientItem {
  id: string;
  code: string;
  name: string;
  phone: string;
  pppoeUsername: string;
  status: string;
  isOnline?: boolean | null;
}

interface TicketItem {
  id: string;
  subject: string;
  priority: string;
  status: string;
}

const routerPill = (status: string) => (status === "connected" ? "green" : status === "failed" ? "red" : "amber");

export default function DashboardPage() {
  const { lang, me } = useAppShell();
  const router = useRouter();
  const [d, setD] = useState<DashboardData | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const [period, setPeriod] = useState<"weekly" | "monthly" | "yearly" | "custom">("weekly");
  const [showAllForecast, setShowAllForecast] = useState(false);
  const [chartMonth, setChartMonth] = useState(() => new Date(Date.now() + 6 * 3600 * 1000).toISOString().slice(0, 7));
  const [chartYear, setChartYear] = useState(() => new Date(Date.now() + 6 * 3600 * 1000).toISOString().slice(0, 4));
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");

  // MikroTik selector
  const [selectedRouterId, setSelectedRouterId] = useState("");

  // Global search (Merchant searches across all branches without switching branch)
  const [searchQ, setSearchQ] = useState("");
  const [searchHits, setSearchHits] = useState<{ id: string; code: string; name: string; pppoeUsername: string; branchName?: string }[]>([]);

  // Lower section
  const [recentClients, setRecentClients] = useState<ClientItem[]>([]);
  const [openTickets, setOpenTickets] = useState<TicketItem[]>([]);

  // Less Info Add User modal
  const [showAddUser, setShowAddUser] = useState(false);
  const [packages, setPackages] = useState<PackageItem[]>([]);
  const [formErr, setFormErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [pppoeUsername, setPppoeUsername] = useState("");
  const [pppoePassword, setPppoePassword] = useState("");
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [packageId, setPackageId] = useState("");
  const [expireDate, setExpireDate] = useState("");

  const loadDashboard = (
    p: "weekly" | "monthly" | "yearly" | "custom" = period,
    f?: string,
    tDate?: string,
    rId?: string,
    m: string = chartMonth,
    y: string = chartYear,
  ) => {
    const params = new URLSearchParams();
    params.set("period", p);
    if (p === "monthly") params.set("month", m);
    if (p === "yearly") params.set("year", y);
    if (p === "custom" && f) params.set("from", f);
    if (p === "custom" && tDate) params.set("to", tDate);
    if (rId) params.set("router_id", rId);
    const qs = params.toString() ? `?${params}` : "";
    api<DashboardData>(`/v1/merchant/billing/dashboard${qs}`)
      .then((res) => {
        setD(res);
        setErr(null);
        if (!fromDate) setFromDate(res.from);
        if (!toDate) setToDate(res.to);
        if (!selectedRouterId && res.routers.length > 0) setSelectedRouterId(res.routers[0]!.id);
      })
      .catch((e: Error) => setErr(e.message));
  };

  useEffect(() => {
    if (!me) return;
    loadDashboard(period);
    api<{ items: ClientItem[] }>("/v1/merchant/clients").then((r) => setRecentClients(r.items.slice(0, 6))).catch(() => {});
    if (me.role === "merchant" || me.permissions.includes("tickets.view")) {
      api<{ items: TicketItem[] }>("/v1/merchant/tickets?status=open").then((r) => setOpenTickets(r.items.slice(0, 6))).catch(() => {});
    }
  }, [me]);

  useEffect(() => {
    if (!me) return;
    if (period === "custom" && fromDate && toDate && fromDate <= toDate) {
      loadDashboard("custom", fromDate, toDate, selectedRouterId || undefined);
    }
  }, [period, fromDate, toDate]);

  useEffect(() => {
    if (!me) return;
    if (period !== "custom") {
      loadDashboard(period, undefined, undefined, selectedRouterId || undefined, chartMonth, chartYear);
    }
  }, [period, chartMonth, chartYear]);

  useEffect(() => {
    if (searchQ.trim().length < 2) {
      setSearchHits([]);
      return;
    }
    const timer = setTimeout(() => {
      api<{ items: typeof searchHits }>(`/v1/merchant/search?q=${encodeURIComponent(searchQ.trim())}`)
        .then((r) => setSearchHits(r.items))
        .catch(() => setSearchHits([]));
    }, 250);
    return () => clearTimeout(timer);
  }, [searchQ]);

  const openAddModal = () => {
    setFormErr(null);
    setShowAddUser(true);
    if (packages.length === 0) {
      api<{ items: PackageItem[] }>("/v1/merchant/packages")
        .then((r) => {
          setPackages(r.items);
          if (r.items[0] && !packageId) setPackageId(r.items[0].id);
        })
        .catch(() => {});
    }
  };

  const submitLessInfo = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFormErr(null);
    try {
      await api("/v1/merchant/clients/less-info", {
        method: "POST",
        json: { pppoeUsername, pppoePassword, name: fullName, phone, packageId, expireDate },
      });
      setShowAddUser(false);
      setPppoeUsername("");
      setPppoePassword("");
      setFullName("");
      setPhone("");
      loadDashboard(period, fromDate || undefined, toDate || undefined, selectedRouterId || undefined);
      api<{ items: ClientItem[] }>("/v1/merchant/clients").then((r) => setRecentClients(r.items.slice(0, 6))).catch(() => {});
    } catch (ex) {
      setFormErr(ex instanceof Error ? ex.message : "error");
    } finally {
      setSaving(false);
    }
  };

  const activeRouter = d?.routers.find((r) => r.id === selectedRouterId) ?? d?.routerSync ?? null;
  const series = d?.rangeSeries ?? [];
  const rawMax = Math.max(0, ...series.map((x) => x.totalPaisa));
  const max = Math.max(1, rawMax);

  const fmtCompact = (paisa: number, withTaka: boolean) => {
    const taka = Math.round(paisa / 100);
    if (taka === 0) return withTaka ? (lang === "bn" ? "৳০" : "৳0") : formatNum(0, lang);
    if (taka >= 1000) {
      const kVal = Math.round(taka / 1000);
      const unit = lang === "bn" ? "হা" : "k";
      return `${withTaka ? "৳" : ""}${formatNum(kVal, lang)}${unit}`;
    }
    return `${withTaka ? "৳" : ""}${formatNum(taka, lang)}`;
  };

  const monthNamesEn = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const monthNamesBn = ["জানু", "ফেব্রু", "মার্চ", "এপ্রি", "মে", "জুন", "জুলা", "আগ", "সেপ্টে", "অক্টো", "নভে", "ডিসে"];
  const weekdayNamesEn = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const weekdayNamesBn = ["রবি", "সোম", "মঙ্গল", "বুধ", "বৃহঃ", "শুক্র", "শনি"];
  const [selYear, selMon] = chartMonth.split("-");
  const rangeCountText =
    period === "yearly"
      ? lang === "bn" ? `${formatNum(series.length, lang)} মাস` : `${series.length} months`
      : lang === "bn" ? `${formatNum(series.length, lang)} দিন` : `${series.length} days`;

  return (
    <Shell>
      {err && <div className="error">{t(lang, "loadError")}: {err}</div>}

      {d && (
        <>
          {d.activeBranch && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
              <span className="pill blue">
                {t(lang, "branchScopeLabel")}: <strong>{d.activeBranch.name}</strong>
              </span>
            </div>
          )}
          {/* Clickable Summary Cards */}
          <div className="stats">
            <Link className="stat clickable" href="/collect/">
              <div className="label">{t(lang, "todayCollection")}</div>
              <div className="num">{formatMoney(d.todayCollectionPaisa, lang)}</div>
            </Link>
            <Link className="stat clickable" href="/clients/">
              <div className="label">{t(lang, "totalClients")}</div>
              <div className="num">{formatNum(d.totalClients, lang)}</div>
              <div className="sub">{t(lang, "billingClientsSub")}: {formatNum(d.billingClients, lang)}</div>
            </Link>
            <Link className="stat clickable" href="/clients/?status=active">
              <div className="label">{t(lang, "active")}</div>
              <div className="num">{formatNum(d.activeClients, lang)}</div>
              <div className="sub">{t(lang, "activeOverlapHint")}</div>
            </Link>
            <Link className="stat clickable" href="/clients/?status=online">
              <div className="label">{t(lang, "onlineOffline")}</div>
              <div className="num">{formatNum(d.onlineClients, lang)} / {formatNum(d.offlineClients, lang)}</div>
              <div className="sub">
                {t(lang, "syncedOnlyLabel")}: {formatNum(d.onlineClients + d.offlineClients, lang)}
                {(d.unknownOnlineClients ?? 0) > 0 ? ` · ${t(lang, "unknownCard")}: ${formatNum(d.unknownOnlineClients ?? 0, lang)}` : ""}
              </div>
            </Link>
            <Link className="stat clickable" href="/clients/?status=expired">
              <div className="label">{t(lang, "expiredCard")}</div>
              <div className="num" style={{ color: "var(--red)" }}>{formatNum(d.expiredClients, lang)}</div>
              <div className="sub">{t(lang, "expiredHint")}</div>
            </Link>
            <Link className="stat clickable" href="/clients/?status=due">
              <div className="label">{t(lang, "dueCard")}</div>
              <div className="num" style={{ color: "var(--amber)" }}>{formatNum(d.dueClients, lang)}</div>
              <div className="sub">{t(lang, "dueHint")} · {t(lang, "totalDue")}: {formatMoney(d.totalDuePaisa, lang)}</div>
            </Link>
          </div>

          {/* Monthly Bill & Due Targets (<=100% each) + Advance, Connection Fee & Store Sales Boxes (No Target) */}
          {d.targetVsAchievement && (() => {
            const tv = d.targetVsAchievement;
            const monthlyBill = tv.monthlyBillCollectedPaisa ?? tv.achievedPaisa;
            const monthlyPct = Math.min(100, Math.max(0, tv.percent));
            const dueCol = tv.dueCollectedPaisa ?? 0;
            const openDue = tv.openDuePaisa ?? d.totalDuePaisa ?? 0;
            const duePool = tv.dueTargetPaisa ?? (dueCol + openDue);
            const duePct = Math.min(100, Math.max(0, tv.duePercent ?? (duePool > 0 ? Math.round((dueCol / duePool) * 100) : 0)));
            const advCol = tv.advanceCollectedPaisa ?? 0;
            const connFee = tv.connectionFeePaisa ?? 0;
            const storeSales = tv.storeSalesPaisa ?? 0;
            const resCol = tv.resellerCollectedPaisa ?? 0;
            const resDue = tv.resellerDuePaisa ?? 0;
            const resPool = tv.resellerTargetPaisa ?? (resCol + resDue);
            const resPct = Math.min(100, Math.max(0, tv.resellerPercent ?? (resPool > 0 ? Math.round((resCol / resPool) * 100) : 0)));
            const grandTotal = tv.achievedPaisa + resCol + connFee + storeSales;
            return (
              <div className="card" style={{ marginBottom: 14 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
                  <div>
                    <h3 style={{ margin: 0 }}>{t(lang, "targetVsAchievement")} ({formatNum(tv.month, lang)})</h3>
                    <div style={{ fontSize: 12.5, color: "var(--muted)" }}>
                      {t(lang, "billingClientsSub")}: <strong>{formatNum(tv.billableClients, lang)}</strong>
                    </div>
                  </div>
                  <div style={{ fontSize: 13.5 }}>
                    {lang === "bn" ? "মোট কালেকশন" : "Total Collection"}: <strong>{formatMoney(grandTotal, lang)}</strong>
                  </div>
                </div>

                {/* 2 Target Progress Bars (Monthly Bill & Due Collection — capped at 100%) */}
                <div style={{ display: "grid", gap: 12 }}>
                  <div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, fontSize: 13, marginBottom: 6 }}>
                      <strong>{lang === "bn" ? "মাসিক বিল কালেকশন" : "Monthly Bill Collection"}</strong>
                      <div style={{ display: "flex", gap: 14, flexWrap: "wrap", alignItems: "center" }}>
                        <span>{t(lang, "targetLabel")}: <strong>{formatMoney(tv.targetPaisa, lang)}</strong></span>
                        <span style={{ color: "var(--green-600)" }}>{t(lang, "achievedLabel")}: <strong>{formatMoney(monthlyBill, lang)}</strong></span>
                        <span style={{ color: "var(--amber)" }}>{t(lang, "remainingLabel")}: <strong>{formatMoney(tv.remainingPaisa, lang)}</strong></span>
                        <span className="pill green">{formatPercent(monthlyPct, lang)}</span>
                      </div>
                    </div>
                    <div className="progress-track">
                      <div className="progress-fill" style={{ width: `${monthlyPct}%` }} />
                    </div>
                  </div>

                  <div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, fontSize: 13, marginBottom: 6 }}>
                      <strong>{lang === "bn" ? "বকেয়া কালেকশন (Due)" : "Due Collection"}</strong>
                      <div style={{ display: "flex", gap: 14, flexWrap: "wrap", alignItems: "center" }}>
                        <span>{lang === "bn" ? "মোট বকেয়া" : "Total Due"}: <strong>{formatMoney(duePool, lang)}</strong></span>
                        <span style={{ color: "var(--amber)" }}>{lang === "bn" ? "আদায়" : "Collected"}: <strong>{formatMoney(dueCol, lang)}</strong></span>
                        <span style={{ color: "var(--red)" }}>{t(lang, "remainingLabel")}: <strong>{formatMoney(openDue, lang)}</strong></span>
                        <span className="pill amber">{formatPercent(duePct, lang)}</span>
                      </div>
                    </div>
                    <div className="progress-track">
                      <div className="progress-fill" style={{ width: `${duePct}%`, background: "var(--amber)" }} />
                    </div>
                  </div>

                  <div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, fontSize: 13, marginBottom: 6 }}>
                      <strong>{lang === "bn" ? "রিসেলার কালেকশন" : "Reseller Collection"}</strong>
                      <div style={{ display: "flex", gap: 14, flexWrap: "wrap", alignItems: "center" }}>
                        <span>{lang === "bn" ? "মোট রিসেলার বিল/বকেয়া" : "Total Reseller"}: <strong>{formatMoney(resPool, lang)}</strong></span>
                        <span style={{ color: "var(--chart-5)" }}>{lang === "bn" ? "আদায়" : "Collected"}: <strong>{formatMoney(resCol, lang)}</strong></span>
                        <span style={{ color: "var(--red)" }}>{t(lang, "remainingLabel")}: <strong>{formatMoney(resDue, lang)}</strong></span>
                        <span className="pill blue">{formatPercent(resPct, lang)}</span>
                      </div>
                    </div>
                    <div className="progress-track">
                      <div className="progress-fill" style={{ width: `${resPct}%`, background: "var(--chart-5)" }} />
                    </div>
                  </div>
                </div>

                {/* No-Target Stat Boxes: Advance, Connection Fee, Store / Sales, Total Collection */}
                <div style={{ marginTop: 14, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10 }}>
                  <div style={{ padding: "10px 12px", borderRadius: 8, background: "var(--bg)", border: "1px solid var(--line)" }}>
                    <div style={{ fontSize: 12, color: "var(--muted)" }}>{lang === "bn" ? "অগ্রিম (Advance)" : "Advance Collected"}</div>
                    <div style={{ fontWeight: 700, fontSize: 16, color: "var(--chart-2)", marginTop: 4 }}>{formatMoney(advCol, lang)}</div>
                    <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 2 }}>{lang === "bn" ? "এই মাসে জমা" : "This month"}</div>
                  </div>
                  <div style={{ padding: "10px 12px", borderRadius: 8, background: "var(--bg)", border: "1px solid var(--line)" }}>
                    <div style={{ fontSize: 12, color: "var(--muted)" }}>{lang === "bn" ? "কানেকশন ফি" : "Connection Fee"}</div>
                    <div style={{ fontWeight: 700, fontSize: 16, color: "var(--chart-5)", marginTop: 4 }}>{formatMoney(connFee, lang)}</div>
                    <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 2 }}>{lang === "bn" ? "নতুন সংযোগ বাবদ" : "New connections"}</div>
                  </div>
                  <div style={{ padding: "10px 12px", borderRadius: 8, background: "var(--bg)", border: "1px solid var(--line)" }}>
                    <div style={{ fontSize: 12, color: "var(--muted)" }}>{lang === "bn" ? "স্টোর / সেলস" : "Store / Sales"}</div>
                    <div style={{ fontWeight: 700, fontSize: 16, color: "var(--chart-4)", marginTop: 4 }}>{formatMoney(storeSales, lang)}</div>
                    <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 2 }}>{lang === "bn" ? "ইনভেন্টরি বিক্রি" : "Inventory sales"}</div>
                  </div>
                  <div style={{ padding: "10px 12px", borderRadius: 8, background: "var(--bg)", border: "1px solid var(--line)" }}>
                    <div style={{ fontSize: 12, color: "var(--muted)" }}>{lang === "bn" ? "মোট কালেকশন" : "Total Collection"}</div>
                    <div style={{ fontWeight: 700, fontSize: 16, color: "var(--fg)", marginTop: 4 }}>{formatMoney(grandTotal, lang)}</div>
                    <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 2 }}>{lang === "bn" ? "বিল + বকেয়া + অগ্রিম + রিসেলার + ফি + সেলস" : "Bill + Due + Adv + Reseller + Fee + Sales"}</div>
                  </div>
                </div>
              </div>
            );
          })()}

          {/* Attention Required: Expiring Today, Unmatched Payments & Active Network Alerts */}
          <div
            className="card"
            style={{
              marginBottom: 14,
              padding: "11px 14px",
              borderColor:
                d.networkAlertsSummary && d.networkAlertsSummary.critical > 0
                  ? "var(--red)"
                  : d.actionCounters.unmatchedPaymentsWaiting > 0 || d.actionCounters.expiringTodayUnpaid > 0
                    ? "var(--amber)"
                    : "var(--line)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <strong style={{ fontSize: 13.5 }}>{t(lang, "attentionRequiredTitle")}:</strong>
                <span className="pill green">
                  {t(lang, "expiringToday")} · {t(lang, "paid")}: {formatNum(d.actionCounters.expiringTodayPaid, lang)}
                </span>
                <span className={`pill ${d.actionCounters.expiringTodayUnpaid > 0 ? "amber" : "gray"}`}>
                  {t(lang, "expiringToday")} · {t(lang, "unpaid")}: {formatNum(d.actionCounters.expiringTodayUnpaid, lang)}
                </span>
                {d.actionCounters.unmatchedPaymentsWaiting > 0 && (
                  <Link className="pill red" style={{ textDecoration: "none" }} href="/due/?tab=unmatched">
                    {t(lang, "unmatchedAlert")}: {formatNum(d.actionCounters.unmatchedPaymentsWaiting, lang)} · {t(lang, "viewUnmatched")}
                  </Link>
                )}
                {d.networkAlertsSummary && (d.networkAlertsSummary.activeAlerts > 0 || d.networkAlertsSummary.critical > 0) && (
                  <>
                    <Link className="pill red" style={{ textDecoration: "none" }} href="/alerts/">
                      {formatNum(d.networkAlertsSummary.activeAlerts, lang)} {t(lang, "alertStateActive")}
                      {d.networkAlertsSummary.critical > 0 ? ` · ${formatNum(d.networkAlertsSummary.critical, lang)} ${t(lang, "criticalAlertsLabel")}` : ""}
                    </Link>
                    {(d.activeNetworkAlerts ?? []).slice(0, 3).map((a) => {
                      const k = `alertType_${a.alertType}` as Parameters<typeof t>[1];
                      const translated = t(lang, k);
                      const typeLabel =
                        translated && translated !== `alertType_${a.alertType}`
                          ? translated
                          : (a.reasonText || a.alertType.replace(/_/g, " ") || "").trim();
                      return (
                        <Link
                          key={a.id}
                          href="/alerts/"
                          className={`pill ${a.severity === "critical" ? "red" : a.severity === "warning" ? "amber" : "blue"}`}
                          style={{ textDecoration: "none" }}
                        >
                          {a.deviceName}{typeLabel ? ` · ${typeLabel}` : ""}
                        </Link>
                      );
                    })}
                  </>
                )}
              </div>
              {d.networkAlertsSummary && (d.networkAlertsSummary.activeAlerts > 0 || d.networkAlertsSummary.critical > 0) && (
                <Link className="sc-btn" style={{ minHeight: 30, padding: "4px 10px", fontSize: 12 }} href="/alerts/">
                  {t(lang, "viewAlertCenter")}
                </Link>
              )}
            </div>
          </div>

          <div className="dash-chart-row">
            {/* Collection Chart: Weekly / Monthly / Yearly / Custom Date Range + Y-axis + Gridlines */}
            <div className="card" style={{ minWidth: 0, display: "flex", flexDirection: "column", padding: "12px 14px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
                <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
                  <h3 style={{ margin: 0, fontSize: 15 }}>{t(lang, "collectionChart")}</h3>
                  <span style={{ fontSize: 12.5, color: "var(--muted)" }}>
                    {t(lang, "rangeTotal")}: <strong style={{ color: "var(--green-600)" }}>{formatMoney(d.rangeCollectionPaisa, lang)}</strong> · {rangeCountText}
                  </span>
                </div>
                <div style={{ display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center" }}>
                  {period === "monthly" && (
                    <>
                      <select
                        aria-label={t(lang, "collectionMonthlyBtn")}
                        value={selMon || "12"}
                        onChange={(e) => setChartMonth(`${selYear || "2026"}-${e.target.value}`)}
                        style={{ padding: "3px 8px", minHeight: 28, fontSize: 12, borderRadius: 7, border: "1px solid var(--line)", background: "var(--surface)", color: "var(--ink)" }}
                      >
                        {Array.from({ length: 12 }, (_, idx) => {
                          const mm = String(idx + 1).padStart(2, "0");
                          const mLabel = (lang === "bn" ? monthNamesBn : monthNamesEn)[idx];
                          return (
                            <option key={mm} value={mm}>
                              {mLabel} {formatNum(selYear || "2026", lang)}
                            </option>
                          );
                        })}
                      </select>
                      <select
                        value={selYear || "2026"}
                        onChange={(e) => setChartMonth(`${e.target.value}-${selMon || "12"}`)}
                        style={{ padding: "3px 8px", minHeight: 28, fontSize: 12, borderRadius: 7, border: "1px solid var(--line)", background: "var(--surface)", color: "var(--ink)" }}
                      >
                        {[2024, 2025, 2026, 2027].map((yr) => (
                          <option key={yr} value={String(yr)}>{formatNum(yr, lang)}</option>
                        ))}
                      </select>
                    </>
                  )}
                  {period === "yearly" && (
                    <select
                      value={chartYear}
                      onChange={(e) => setChartYear(e.target.value)}
                      style={{ padding: "3px 8px", minHeight: 28, fontSize: 12, borderRadius: 7, border: "1px solid var(--line)", background: "var(--surface)", color: "var(--ink)" }}
                    >
                      {[2024, 2025, 2026, 2027].map((yr) => <option key={yr} value={String(yr)}>{formatNum(yr, lang)}</option>)}
                    </select>
                  )}
                  {(["weekly", "monthly", "yearly", "custom"] as const).map((pKey) => (
                    <button
                      key={pKey}
                      type="button"
                      className={`sc-btn ${period === pKey ? "primary" : ""}`}
                      style={{ padding: "3px 9px", minHeight: 28, fontSize: 11.5 }}
                      onClick={() => setPeriod(pKey)}
                    >
                      {t(lang, pKey === "weekly" ? "collectionWeeklyBtn" : pKey === "monthly" ? "collectionMonthlyBtn" : pKey === "yearly" ? "collectionYearlyBtn" : "collectionCustomBtn")}
                    </button>
                  ))}
                </div>
              </div>

              {period === "custom" && (
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 8 }}>
                  <label style={{ fontSize: 12, color: "var(--muted)", display: "inline-flex", alignItems: "center", gap: 6 }}>
                    {t(lang, "fromDate")}
                    <DateInput value={fromDate} onChange={setFromDate} style={{ width: 130, padding: "3px 8px", minHeight: 28, fontSize: 12, borderRadius: 7, border: "1px solid var(--line)", background: "var(--surface2)", color: "var(--ink)" }} />
                  </label>
                  <label style={{ fontSize: 12, color: "var(--muted)", display: "inline-flex", alignItems: "center", gap: 6 }}>
                    {t(lang, "toDate")}
                    <DateInput value={toDate} onChange={setToDate} style={{ width: 130, padding: "3px 8px", minHeight: 28, fontSize: 12, borderRadius: 7, border: "1px solid var(--line)", background: "var(--surface2)", color: "var(--ink)" }} />
                  </label>
                </div>
              )}

              {(() => {
                const axisMaxPaisa = rawMax > 0 ? rawMax : 100_000;
                return (
                  <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "flex-end", border: "1px solid var(--line)", borderRadius: 10, padding: "10px 10px 8px", background: "var(--surface2)", overflow: "hidden" }}>
                    <div style={{ display: "flex", gap: 8, alignItems: "stretch" }}>
                      {/* Fixed Y-axis */}
                      <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", fontSize: 10.5, color: "var(--muted)", textAlign: "right", minWidth: 36, height: 98, paddingTop: 4, flex: "0 0 auto" }}>
                        <span>{fmtCompact(axisMaxPaisa, true)}</span>
                        <span>{fmtCompact(Math.round(axisMaxPaisa / 2), true)}</span>
                        <span>{formatMoney(0, lang)}</span>
                      </div>
                      {/* Scrollable Plot Area with continuous baseline & gridlines */}
                      <div style={{ flex: 1, minWidth: 0, overflowX: "auto", overflowY: "hidden" }}>
                        <div style={{ position: "relative", minWidth: series.length > 31 ? `${series.length * 36}px` : "100%" }}>
                          <div style={{ position: "relative", height: 98, borderBottom: "1px solid var(--line)" }}>
                            <div style={{ position: "absolute", left: 0, right: 0, top: 6, borderTop: "1px dashed var(--line)", opacity: 0.7 }} />
                            <div style={{ position: "absolute", left: 0, right: 0, top: "52%", borderTop: "1px dashed var(--line)", opacity: 0.7 }} />
                            <div style={{ position: "relative", zIndex: 1, display: "flex", alignItems: "flex-end", gap: series.length > 15 ? 3 : 8, height: "100%", padding: "0 4px" }}>
                              {series.map((x) => {
                                const takaAmt = Math.round(x.totalPaisa / 100);
                                const barPx = takaAmt > 0 && rawMax > 0 ? Math.max(5, Math.round((x.totalPaisa / max) * 72)) : 0;
                                return (
                                  <div
                                    key={x.day}
                                    style={{ flex: series.length > 31 ? "0 0 33px" : "1 1 0", minWidth: 0, display: "flex", flexDirection: "column", justifyContent: "flex-end", alignItems: "center", height: "100%" }}
                                    title={`${formatDisplayDate(x.day, lang)}: ${formatMoney(x.totalPaisa, lang)}`}
                                  >
                                    <div style={{ fontSize: series.length > 20 && series.length <= 31 ? 8.5 : 10, fontWeight: takaAmt > 0 ? 700 : 500, color: takaAmt > 0 ? "var(--ink)" : "var(--muted)", marginBottom: 3, whiteSpace: "nowrap" }}>
                                      {fmtCompact(x.totalPaisa, false)}
                                    </div>
                                    <div
                                      style={{
                                        width: "100%",
                                        maxWidth: series.length > 20 && series.length <= 31 ? 12 : 30,
                                        height: `${barPx > 0 ? barPx : 3}px`,
                                        background: barPx > 0 ? "var(--chart-1)" : "var(--line)",
                                        borderRadius: "4px 4px 0 0",
                                        transition: "height .2s ease",
                                      }}
                                    />
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                          {/* Continuous X-axis Labels */}
                          <div style={{ display: "flex", gap: series.length > 15 ? 3 : 8, padding: "5px 4px 0" }}>
                            {series.map((x) => {
                              const xLabel =
                                period === "yearly"
                                  ? (lang === "bn" ? monthNamesBn : monthNamesEn)[Math.max(0, Number(x.day.slice(5, 7)) - 1)] ?? formatNum(x.day.slice(5), lang)
                                  : period === "monthly"
                                  ? formatNum(Number(x.day.slice(8, 10)), lang)
                                  : period === "weekly"
                                  ? (lang === "bn" ? weekdayNamesBn : weekdayNamesEn)[new Date(`${x.day.slice(0, 10)}T12:00:00Z`).getUTCDay()] ?? formatNum(x.day.slice(5), lang)
                                  : formatNum(x.day.slice(5), lang);
                              return (
                                <div
                                  key={x.day}
                                  style={{
                                    flex: series.length > 31 ? "0 0 33px" : "1 1 0",
                                    minWidth: 0,
                                    fontSize: series.length > 20 && series.length <= 31 ? 8.5 : 10.5,
                                    fontWeight: 600,
                                    color: "var(--muted)",
                                    textAlign: "center",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {xLabel}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })()}
            </div>

            {/* Compact MikroTik Card with Router Selector */}
            {(me?.role === "merchant" || me?.permissions.includes("mikrotik.view")) && (
            <div
              className="card clickable"
              style={{ display: "flex", flexDirection: "column", gap: 10, padding: "14px 15px", minWidth: 0 }}
              onClick={() => router.push("/mikrotik/")}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <h3 style={{ margin: 0, fontSize: 15, whiteSpace: "nowrap" }}>{t(lang, "mikrotikCard")}</h3>
                {d.routers.length > 0 && (
                  <select
                    aria-label={t(lang, "selectRouter")}
                    value={selectedRouterId}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setSelectedRouterId(e.target.value)}
                    style={{
                      padding: "4px 8px",
                      minHeight: 30,
                      maxWidth: 135,
                      fontSize: 12.5,
                      borderRadius: 8,
                      border: "1px solid var(--line)",
                      background: "var(--surface2)",
                      color: "var(--ink)",
                    }}
                  >
                    {d.routers.map((r) => (
                      <option key={r.id} value={r.id}>{r.name}</option>
                    ))}
                  </select>
                )}
              </div>

              {d.routers.length === 0 ? (
                <div style={{ color: "var(--muted)", fontSize: 13 }}>
                  <p style={{ margin: "4px 0 10px" }}>{t(lang, "noRouter")}</p>
                  <span className="sc-btn">{t(lang, "addMikrotik")}</span>
                </div>
              ) : activeRouter && activeRouter.lastSyncAt === null ? (
                <div style={{ color: "var(--muted)", fontSize: 13 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <strong style={{ color: "var(--ink)" }}>{activeRouter.name}</strong>
                    <span className={`pill ${routerPill(activeRouter.status)}`} style={{ fontSize: 11 }}>{formatStatusLabel(activeRouter.status, lang)}</span>
                  </div>
                  <p style={{ margin: "8px 0 0", fontSize: 12.5 }}>{t(lang, "neverSynced")}</p>
                </div>
              ) : activeRouter ? (
                <div style={{ display: "grid", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 14 }}>{activeRouter.name}</strong>
                    <span className={`pill ${activeRouter.lastSyncStatus === "done" ? "green" : "amber"}`} style={{ fontSize: 11, padding: "2px 8px" }}>
                      {t(lang, "syncStatus")}: {formatStatusLabel(activeRouter.lastSyncStatus, lang)}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--muted)" }}>
                    {t(lang, "lastSync")}: {activeRouter.lastSyncAt ? formatDateTime(activeRouter.lastSyncAt, lang) : "—"}
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6 }}>
                    <div style={{ background: "var(--surface2)", borderRadius: 9, padding: "8px 6px", textAlign: "center" }}>
                      <div style={{ color: "var(--muted)", fontSize: 11, fontWeight: 600 }}>{t(lang, "totalUsers")}</div>
                      <div style={{ fontSize: 18, fontWeight: 800, marginTop: 2 }}>{formatNum(activeRouter.totalUsers ?? 0, lang)}</div>
                    </div>
                    <div style={{ background: "var(--surface2)", borderRadius: 9, padding: "8px 6px", textAlign: "center" }}>
                      <div style={{ color: "var(--muted)", fontSize: 11, fontWeight: 600 }}>{t(lang, "online")}</div>
                      <div style={{ fontSize: 18, fontWeight: 800, color: "var(--green-600)", marginTop: 2 }}>{formatNum(activeRouter.onlineUsers ?? 0, lang)}</div>
                    </div>
                    <div style={{ background: "var(--surface2)", borderRadius: 9, padding: "8px 6px", textAlign: "center" }}>
                      <div style={{ color: "var(--muted)", fontSize: 11, fontWeight: 600 }}>{t(lang, "offline")}</div>
                      <div style={{ fontSize: 18, fontWeight: 800, color: "var(--red)", marginTop: 2 }}>{formatNum(activeRouter.offlineUsers ?? 0, lang)}</div>
                    </div>
                  </div>
                </div>
              ) : null}

              {d.routers.length > 1 && (
                <div style={{ marginTop: "auto", borderTop: "1px dashed var(--line)", paddingTop: 8, display: "grid", gap: 4 }}>
                  {d.routers.map((r) => (
                    <button
                      key={r.id}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedRouterId(r.id);
                      }}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                        width: "100%",
                        minHeight: 28,
                        padding: "4px 8px",
                        borderRadius: 7,
                        border: r.id === selectedRouterId ? "1px solid var(--green-500)" : "1px solid transparent",
                        background: r.id === selectedRouterId ? "var(--green-50)" : "transparent",
                        color: "var(--ink)",
                        fontSize: 12,
                        fontWeight: r.id === selectedRouterId ? 700 : 500,
                        textAlign: "left",
                      }}
                    >
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.name}</span>
                      <span className={`pill ${r.lastSyncAt === null ? routerPill(r.status) : r.lastSyncStatus === "done" ? "green" : "amber"}`} style={{ fontSize: 10, padding: "1px 6px" }}>
                        {r.lastSyncAt === null ? formatStatusLabel(r.status, lang) : `${formatNum(r.onlineUsers ?? 0, lang)}/${formatNum(r.totalUsers ?? 0, lang)}`}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            )}
          </div>

          {/* Lower Section: 7-Day Expiry Forecast, Recent Clients & Open Tickets in compact 3-column grid */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(290px, 1fr))", gap: 14 }}>
            {(() => {
              const nonEmptyForecast = d.expiryForecast.filter((f) => f.count > 0);
              const rowsToShow = showAllForecast ? d.expiryForecast : nonEmptyForecast;
              return (
                <div className="card" style={{ padding: "12px 14px", minWidth: 0 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 10 }}>
                    <h3 style={{ margin: 0, fontSize: 15 }}>{t(lang, "expiryForecast")}</h3>
                    {nonEmptyForecast.length < d.expiryForecast.length && (
                      <button
                        type="button"
                        className="sc-btn"
                        style={{ minHeight: 24, padding: "2px 8px", fontSize: 11 }}
                        onClick={() => setShowAllForecast((v) => !v)}
                      >
                        {showAllForecast ? t(lang, "hideEmptyDaysBtn") : t(lang, "showAllDaysBtn")}
                      </button>
                    )}
                  </div>
                  {rowsToShow.length === 0 ? (
                    <div style={{ padding: "14px 12px", borderRadius: 10, background: "var(--surface2)", color: "var(--muted)", fontSize: 13 }}>
                      {t(lang, "noExpiringNext7Days")}
                    </div>
                  ) : (
                    <div className="table-wrap">
                      <table style={{ minWidth: 0, fontSize: 12.5 }}>
                        <thead>
                          <tr>
                            <th style={{ padding: "8px 10px" }}>{t(lang, "dateCol")}</th>
                            <th style={{ padding: "8px 10px" }}>{t(lang, "countCol")}</th>
                            <th style={{ padding: "8px 10px" }}>{t(lang, "billAmountCol")}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {rowsToShow.map((f) => (
                            <tr key={f.date}>
                              <td style={{ padding: "7px 10px", whiteSpace: "nowrap" }}>{formatDisplayDate(f.date, lang)}</td>
                              <td style={{ padding: "7px 10px" }}>{formatNum(f.count, lang)}</td>
                              <td style={{ padding: "7px 10px", whiteSpace: "nowrap" }}>{formatMoney(f.totalBillPaisa, lang)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              );
            })()}

            <div className="card" style={{ padding: "12px 14px", minWidth: 0 }}>
              <h3 style={{ marginBottom: 10, fontSize: 15 }}>{t(lang, "recentClients")}</h3>
              <div className="table-wrap">
                <table style={{ minWidth: 0, fontSize: 12.5 }}>
                  <thead>
                    <tr>
                      <th style={{ padding: "8px 10px" }}>{t(lang, "nameCol")}</th>
                      <th style={{ padding: "8px 10px" }}>PPPoE</th>
                      <th style={{ padding: "8px 10px" }}>{t(lang, "statusCol")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recentClients.map((c) => {
                      const cls = c.status === "active" ? "green" : c.status === "due" ? "amber" : (c.status === "expired" || c.status === "blocked") ? "red" : "gray";
                      return (
                        <tr key={c.id}>
                          <td style={{ padding: "7px 10px" }}>{c.name}</td>
                          <td style={{ padding: "7px 10px" }}>
                            {c.pppoeUsername ? (
                              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                <ClientStatusDot online={c.isOnline} lang={lang} />
                                <Link
                                  href={`/clients/profile/?id=${c.id}`}
                                  style={{ color: "var(--ink)", fontWeight: 700, textDecoration: "none" }}
                                >
                                  {c.pppoeUsername}
                                </Link>
                              </div>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td style={{ padding: "7px 10px", whiteSpace: "nowrap" }}><span className={`pill ${cls}`} style={{ whiteSpace: "nowrap" }}>{formatStatusLabel(c.status, lang)}</span></td>
                        </tr>
                      );
                    })}
                    {recentClients.length === 0 && <tr><td colSpan={3} style={{ color: "var(--muted)", padding: "8px 10px" }}>{t(lang, "noData")}</td></tr>}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="card" style={{ padding: "12px 14px", minWidth: 0 }}>
              <h3 style={{ marginBottom: 10, fontSize: 15 }}>{t(lang, "openTickets")}</h3>
              <div className="table-wrap">
                <table style={{ minWidth: 0, fontSize: 12.5 }}>
                  <thead>
                    <tr>
                      <th style={{ padding: "8px 10px" }}>{t(lang, "subjectCol")}</th>
                      <th style={{ padding: "8px 10px" }}>{t(lang, "priorityCol")}</th>
                      <th style={{ padding: "8px 10px" }}>{t(lang, "statusCol")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {openTickets.map((tk) => {
                      const cls = tk.status === "resolved" ? "green" : tk.status === "processing" ? "blue" : tk.status === "closed" ? "gray" : "amber";
                      return (
                        <tr key={tk.id}>
                          <td style={{ padding: "7px 10px" }}>{tk.subject}</td>
                          <td style={{ padding: "7px 10px", whiteSpace: "nowrap" }}>{formatPriorityLabel(tk.priority, lang)}</td>
                          <td style={{ padding: "7px 10px", whiteSpace: "nowrap" }}><span className={`pill ${cls}`} style={{ whiteSpace: "nowrap" }}>{formatStatusLabel(tk.status, lang)}</span></td>
                        </tr>
                      );
                    })}
                    {openTickets.length === 0 && <tr><td colSpan={3} style={{ color: "var(--muted)", padding: "8px 10px" }}>{t(lang, "noData")}</td></tr>}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </>
      )}

      {/* Less Info Quick-Add Modal */}
      {showAddUser && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "lessInfoTitle")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setShowAddUser(false)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            {formErr && <div className="error" style={{ marginBottom: 10 }}>{formErr}</div>}
            <form className="form" onSubmit={submitLessInfo}>
              <label>{t(lang, "pppoeUsername")}<input required autoComplete="off" value={pppoeUsername} onChange={(e) => setPppoeUsername(e.target.value)} /></label>
              <label>{t(lang, "pppoePassword")}<PasswordInput required value={pppoePassword} onChange={(e) => setPppoePassword(e.target.value)} /></label>
              <label>{t(lang, "fullName")}<input required value={fullName} onChange={(e) => setFullName(e.target.value)} /></label>
              <label>{t(lang, "phone")}<input required value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+88017..." /></label>
              <label>{t(lang, "packageLabel")}
                <select required value={packageId} onChange={(e) => setPackageId(e.target.value)}>
                  {packages.map((p) => <option key={p.id} value={p.id}>{p.name} ({formatMoney(p.pricePaisa, lang)})</option>)}
                </select>
              </label>
              <label>{t(lang, "expireDate")}<DateInput required value={expireDate} onChange={setExpireDate} /></label>
              <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 6 }}>
                <button type="button" className="sc-btn" onClick={() => setShowAddUser(false)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary" disabled={saving}>{saving ? t(lang, "saving") : t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Shell>
  );
}
