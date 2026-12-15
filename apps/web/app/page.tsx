"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { DateInput } from "../components/DateInput";
import { Shell, useAppShell } from "../components/Shell";
import { api } from "../lib/api";
import { formatDateTime, formatDisplayDate, formatMoney, formatNum, formatPercent, formatPriorityLabel, formatStatusLabel } from "../lib/format";
import { t } from "../lib/i18n";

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
  from: string;
  to: string;
  todayCollectionPaisa: number;
  rangeCollectionPaisa: number;
  totalClients: number;
  billingClients: number;
  activeClients: number;
  onlineClients: number;
  offlineClients: number;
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
}

interface TicketItem {
  id: string;
  subject: string;
  priority: string;
  status: string;
}

export default function DashboardPage() {
  const { lang, me } = useAppShell();
  const router = useRouter();
  const [d, setD] = useState<DashboardData | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // User-chosen collection date range (no fixed presets)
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

  const loadDashboard = (f?: string, tDate?: string, rId?: string) => {
    const params = new URLSearchParams();
    if (f) params.set("from", f);
    if (tDate) params.set("to", tDate);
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
    loadDashboard();
    api<{ items: ClientItem[] }>("/v1/merchant/clients").then((r) => setRecentClients(r.items.slice(0, 6))).catch(() => {});
    if (me.role === "merchant" || me.permissions.includes("tickets.view")) {
      api<{ items: TicketItem[] }>("/v1/merchant/tickets?status=open").then((r) => setOpenTickets(r.items.slice(0, 6))).catch(() => {});
    }
  }, [me]);

  useEffect(() => {
    if (fromDate && toDate && fromDate <= toDate) {
      loadDashboard(fromDate, toDate, selectedRouterId || undefined);
    }
  }, [fromDate, toDate]);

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
      loadDashboard(fromDate || undefined, toDate || undefined, selectedRouterId || undefined);
      api<{ items: ClientItem[] }>("/v1/merchant/clients").then((r) => setRecentClients(r.items.slice(0, 6))).catch(() => {});
    } catch (ex) {
      setFormErr(ex instanceof Error ? ex.message : "error");
    } finally {
      setSaving(false);
    }
  };

  const activeRouter = d?.routers.find((r) => r.id === selectedRouterId) ?? d?.routerSync ?? null;
  const series = d?.rangeSeries ?? [];
  const max = Math.max(1, ...series.map((x) => x.totalPaisa));

  return (
    <Shell>
      {err && <div className="error">{t(lang, "loadError")}: {err}</div>}

      {d && (
        <>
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
            </Link>
            <Link className="stat clickable" href="/clients/?status=online">
              <div className="label">{t(lang, "onlineOffline")}</div>
              <div className="num">{formatNum(d.onlineClients, lang)} / {formatNum(d.offlineClients, lang)}</div>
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

          {/* Point 56: Monthly Target vs Achievement */}
          {d.targetVsAchievement && (
            <div className="card" style={{ marginBottom: 14 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
                <div>
                  <h3 style={{ margin: 0 }}>{t(lang, "targetVsAchievement")} ({formatNum(d.targetVsAchievement.month, lang)})</h3>
                  <div style={{ fontSize: 12.5, color: "var(--muted)" }}>
                    {t(lang, "billableUsersLabel")}: <strong>{formatNum(d.targetVsAchievement.billableClients, lang)}</strong>
                  </div>
                </div>
                <div style={{ display: "flex", gap: 16, flexWrap: "wrap", fontSize: 13 }}>
                  <span>{t(lang, "targetLabel")}: <strong>{formatMoney(d.targetVsAchievement.targetPaisa, lang)}</strong></span>
                  <span style={{ color: "var(--green-600)" }}>{t(lang, "achievedLabel")}: <strong>{formatMoney(d.targetVsAchievement.achievedPaisa, lang)}</strong></span>
                  <span style={{ color: "var(--amber)" }}>{t(lang, "remainingLabel")}: <strong>{formatMoney(d.targetVsAchievement.remainingPaisa, lang)}</strong></span>
                  <span className="pill green">{formatPercent(d.targetVsAchievement.percent, lang)}</span>
                </div>
              </div>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${Math.min(100, d.targetVsAchievement.percent)}%` }} />
              </div>
            </div>
          )}

          {/* Alerts: Expiring Today & Unmatched Payments */}
          <div className="banner">
            <div>
              <strong>{t(lang, "expiringToday")}:</strong>{" "}
              <span className="pill green">{t(lang, "paid")}: {formatNum(d.actionCounters.expiringTodayPaid, lang)}</span>{" "}
              <span className="pill amber">{t(lang, "unpaid")}: {formatNum(d.actionCounters.expiringTodayUnpaid, lang)}</span>
            </div>
            {d.actionCounters.unmatchedPaymentsWaiting > 0 && (
              <Link className="pill red" style={{ textDecoration: "none" }} href="/payments/">
                {t(lang, "unmatchedAlert")}: {formatNum(d.actionCounters.unmatchedPaymentsWaiting, lang)} · {t(lang, "viewUnmatched")}
              </Link>
            )}
          </div>

          {d.networkAlertsSummary && (d.networkAlertsSummary.activeAlerts > 0 || d.networkAlertsSummary.critical > 0) && (
            <div className="banner" style={{ marginTop: 10, borderColor: d.networkAlertsSummary.critical > 0 ? "var(--red)" : "var(--amber)" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <strong>{t(lang, "activeNetworkAlertsLabel")}:</strong>
                <Link className="pill red" style={{ textDecoration: "none" }} href="/alerts/">
                  {formatNum(d.networkAlertsSummary.activeAlerts, lang)} {t(lang, "alertStateActive")}
                  {d.networkAlertsSummary.critical > 0 ? ` · ${formatNum(d.networkAlertsSummary.critical, lang)} ${t(lang, "criticalAlertsLabel")}` : ""}
                </Link>
                {(d.activeNetworkAlerts ?? []).slice(0, 3).map((a) => (
                  <Link key={a.id} href="/alerts/" className={`pill ${a.severity === "critical" ? "red" : a.severity === "warning" ? "amber" : "blue"}`} style={{ textDecoration: "none" }}>
                    {a.deviceName} · {t(lang, `alertType_${a.alertType}` as Parameters<typeof t>[1]) === `alertType_${a.alertType}` ? a.alertType : t(lang, `alertType_${a.alertType}` as Parameters<typeof t>[1])}
                  </Link>
                ))}
              </div>
              <Link className="sc-btn" href="/alerts/">{t(lang, "viewAlertCenter")}</Link>
            </div>
          )}

          <div className="grid-2">
            {/* Collection Chart with User-Chosen Dates (no presets) */}
            <div className="card">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
                <div>
                  <h3>{t(lang, "collectionChart")}</h3>
                  <div style={{ fontSize: 13, color: "var(--muted)" }}>
                    {t(lang, "rangeTotal")}: <strong>{formatMoney(d.rangeCollectionPaisa, lang)}</strong>
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <label style={{ fontSize: 12.5, color: "var(--muted)", display: "inline-flex", alignItems: "center", gap: 6 }}>
                    {t(lang, "fromDate")}
                    <DateInput value={fromDate} onChange={setFromDate} style={{ width: 145, padding: "4px 8px", borderRadius: 8, border: "1px solid var(--line)", background: "var(--surface2)", color: "var(--ink)" }} />
                  </label>
                  <label style={{ fontSize: 12.5, color: "var(--muted)", display: "inline-flex", alignItems: "center", gap: 6 }}>
                    {t(lang, "toDate")}
                    <DateInput value={toDate} onChange={setToDate} style={{ width: 145, padding: "4px 8px", borderRadius: 8, border: "1px solid var(--line)", background: "var(--surface2)", color: "var(--ink)" }} />
                  </label>
                </div>
              </div>
              <div className="bars">
                {series.map((x) => (
                  <div key={x.day} style={{ flex: 1 }}>
                    <div className="bar" style={{ height: `${(x.totalPaisa / max) * 130}px` }} title={`${formatDisplayDate(x.day, lang)}: ${formatMoney(x.totalPaisa, lang)}`} />
                    <div className="bar-label">{formatNum(x.day.slice(5), lang)}</div>
                  </div>
                ))}
              </div>
            </div>

            {/* Single MikroTik Card with Router Selector */}
            <div className="card clickable" onClick={() => router.push("/mikrotik/")}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 12 }}>
                <h3>{t(lang, "mikrotikCard")}</h3>
                {d.routers.length > 0 && (
                  <select
                    aria-label={t(lang, "selectRouter")}
                    value={selectedRouterId}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setSelectedRouterId(e.target.value)}
                    style={{ padding: "6px 10px", borderRadius: 9, border: "1px solid var(--line)", background: "var(--surface2)", color: "var(--ink)" }}
                  >
                    {d.routers.map((r) => (
                      <option key={r.id} value={r.id}>{r.name}</option>
                    ))}
                  </select>
                )}
              </div>

              {d.routers.length === 0 ? (
                <div style={{ color: "var(--muted)" }}>
                  <p>{t(lang, "noRouter")}</p>
                  <span className="sc-btn">{t(lang, "addMikrotik")}</span>
                </div>
              ) : activeRouter && activeRouter.lastSyncAt === null ? (
                <div style={{ color: "var(--muted)" }}>
                  <div><strong>{activeRouter.name}</strong> · <span className="pill gray">{formatStatusLabel(activeRouter.status, lang)}</span></div>
                  <p style={{ marginTop: 10 }}>{t(lang, "neverSynced")}</p>
                </div>
              ) : activeRouter ? (
                <div style={{ display: "grid", gap: 8 }}>
                  <div>
                    <strong>{activeRouter.name}</strong> ·{" "}
                    <span className={`pill ${activeRouter.lastSyncStatus === "done" ? "green" : "amber"}`}>
                      {t(lang, "syncStatus")}: {formatStatusLabel(activeRouter.lastSyncStatus, lang)}
                    </span>
                  </div>
                  <div style={{ fontSize: 13, color: "var(--muted)" }}>
                    {t(lang, "lastSync")}: {activeRouter.lastSyncAt ? formatDateTime(activeRouter.lastSyncAt, lang) : "—"}
                  </div>
                  <div style={{ display: "flex", gap: 14, marginTop: 6, flexWrap: "wrap" }}>
                    <div><span style={{ color: "var(--muted)", fontSize: 12.5 }}>{t(lang, "totalUsers")}</span><div style={{ fontSize: 20, fontWeight: 800 }}>{formatNum(activeRouter.totalUsers ?? 0, lang)}</div></div>
                    <div><span style={{ color: "var(--muted)", fontSize: 12.5 }}>{t(lang, "online")}</span><div style={{ fontSize: 20, fontWeight: 800, color: "var(--green-600)" }}>{formatNum(activeRouter.onlineUsers ?? 0, lang)}</div></div>
                    <div><span style={{ color: "var(--muted)", fontSize: 12.5 }}>{t(lang, "offline")}</span><div style={{ fontSize: 20, fontWeight: 800, color: "var(--red)" }}>{formatNum(activeRouter.offlineUsers ?? 0, lang)}</div></div>
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          {/* Next 7 Days Expiry Forecast */}
          <div className="card" style={{ marginTop: 16 }}>
            <h3>{t(lang, "expiryForecast")}</h3>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>{t(lang, "dateCol")}</th><th>{t(lang, "countCol")}</th><th>{t(lang, "billAmountCol")}</th></tr>
                </thead>
                <tbody>
                  {d.expiryForecast.map((f) => (
                    <tr key={f.date}>
                      <td>{formatDisplayDate(f.date, lang)}</td>
                      <td>{formatNum(f.count, lang)}</td>
                      <td>{formatMoney(f.totalBillPaisa, lang)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Lower Section: Recent Clients & Open Tickets */}
          <div className="grid-2">
            <div className="card">
              <h3>{t(lang, "recentClients")}</h3>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>{t(lang, "nameCol")}</th><th>PPPoE</th><th>{t(lang, "statusCol")}</th></tr></thead>
                  <tbody>
                    {recentClients.map((c) => (
                      <tr key={c.id}><td>{c.name}</td><td>{c.pppoeUsername}</td><td><span className="pill gray">{formatStatusLabel(c.status, lang)}</span></td></tr>
                    ))}
                    {recentClients.length === 0 && <tr><td colSpan={3} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="card">
              <h3>{t(lang, "openTickets")}</h3>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>{t(lang, "subjectCol")}</th><th>{t(lang, "priorityCol")}</th><th>{t(lang, "statusCol")}</th></tr></thead>
                  <tbody>
                    {openTickets.map((tk) => (
                      <tr key={tk.id}><td>{tk.subject}</td><td>{formatPriorityLabel(tk.priority, lang)}</td><td><span className="pill amber">{formatStatusLabel(tk.status, lang)}</span></td></tr>
                    ))}
                    {openTickets.length === 0 && <tr><td colSpan={3} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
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
              <label>{t(lang, "pppoeUsername")}<input required value={pppoeUsername} onChange={(e) => setPppoeUsername(e.target.value)} /></label>
              <label>{t(lang, "pppoePassword")}<input required type="password" value={pppoePassword} onChange={(e) => setPppoePassword(e.target.value)} /></label>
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
