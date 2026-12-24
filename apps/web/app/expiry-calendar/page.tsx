"use client";
import { useCallback, useEffect, useState } from "react";
import { ClientStatusDot } from "../../components/ClientStatusDot";
import { RechargeModal } from "../../components/RechargeModal";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDisplayDate, formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";
import { ClientBulkBar, PickPage, PickRow, usePicks } from "../../components/ClientBulkBar";
import { TableBox, useTableRows } from "../../components/TableBox";
import { downloadCsv } from "../../lib/csv";

interface ExpiryClientRow {
  id: string;
  name: string;
  pppoeUsername: string;
  isOnline?: boolean | null;
  packageName: string;
  billPaisa: number;
  duePaisa: number;
  paid: boolean;
  status: string;
  mobile: string;
  expiresOn: string | null;
  isOverdueUnrecharged?: boolean;
}

export default function ExpiryCalendarPage() {
  const { lang, me } = useAppShell();
  const [days, setDays] = useState<{ date: string; count: number; totalBillPaisa: number }[]>([]);
  const [summary, setSummary] = useState({
    expiringToday: 0,
    expiringTomorrow: 0,
    expiredUnrecharged: 0,
    expiringThisMonth: 0,
  });
  const [monthClients, setMonthClients] = useState<ExpiryClientRow[]>([]);
  const [filter, setFilter] = useState("all");
  const [q, setQ] = useState("");
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [dayUsers, setDayUsers] = useState<ExpiryClientRow[]>([]);
  const picks = usePicks();
  const [rechargeClient, setRechargeClient] = useState<ExpiryClientRow | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const loadCalendar = useCallback(() => {
    const now = new Date();
    const params = new URLSearchParams({
      year: String(now.getFullYear()),
      month: String(now.getMonth() + 1),
      filter,
    });
    if (q.trim()) params.set("q", q.trim());
    api<{
      days: typeof days;
      summary: typeof summary;
      monthClients: ExpiryClientRow[];
    }>(`/v1/merchant/billing/expiry-calendar?${params}`)
      .then((r) => {
        setDays(r.days);
        if (r.summary) setSummary(r.summary);
        if (r.monthClients) setMonthClients(r.monthClients);
      })
      .catch(() => {});
  }, [filter, q]);

  useEffect(() => {
    const timer = setTimeout(loadCalendar, 180);
    return () => clearTimeout(timer);
  }, [loadCalendar]);

  const openDay = (d: string) => {
    setSelectedDay(d);
    picks.set([]);
    api<{ items: ExpiryClientRow[] }>(`/v1/merchant/billing/expiry-calendar/day/${d}`)
      .then((r) => setDayUsers(r.items))
      .catch(() => {});
  };

  // The dashboard opens a day directly: ?day=2026-12-24
  useEffect(() => {
    const day = new URLSearchParams(window.location.search).get("day") ?? "";
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) openDay(day);
  }, []);

  const todayIso = new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 10);
  const isPastDay = Boolean(selectedDay && selectedDay < todayIso);

  const makeInactive = async () => {
    if (picks.ids.size === 0) return;
    if (!window.confirm(`${t(lang, "confirmMakeInactivePrefix")} ${formatNum(picks.ids.size, lang)}?`)) return;
    const res = await api<{ affected: number }>("/v1/merchant/billing/expiry-calendar/bulk-action", {
      method: "POST",
      json: { action: "make_inactive", clientIds: [...picks.ids] },
    });
    setMsg(`${t(lang, "makeInactiveBtn")}: ${formatNum(res.affected, lang)}`);
    picks.set([]);
    if (selectedDay) openDay(selectedDay);
    loadCalendar();
  };

  const shownClients = selectedDay ? dayUsers : monthClients;
  const table = useTableRows(shownClients, {
    name: (u) => u.name, login: (u) => u.pppoeUsername, package: (u) => u.packageName, expires: (u) => u.expiresOn,
    bill: (u) => u.billPaisa, due: (u) => u.duePaisa, status: (u) => (u.paid ? "paid" : u.status),
  });

  return (
    <Shell>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}

      {/* Point 27: 4 Summary Cards */}
      <div className="stats">
        <div className="stat clickable" onClick={() => { setSelectedDay(todayIso); openDay(todayIso); }}>
          <div className="label">{t(lang, "expiringToday")}</div>
          <div className="num">{formatNum(summary.expiringToday, lang)}</div>
        </div>
        <div className="stat">
          <div className="label">{t(lang, "expiringTomorrowLabel")}</div>
          <div className="num">{formatNum(summary.expiringTomorrow, lang)}</div>
        </div>
        <div className="stat clickable" onClick={() => { setSelectedDay(null); setFilter("expired_unrecharged"); }}>
          <div className="label" style={{ color: "var(--red)" }}>{t(lang, "expiredUnrechargedLabel")}</div>
          <div className="num" style={{ color: "var(--red)" }}>{formatNum(summary.expiredUnrecharged, lang)}</div>
        </div>
        <div className="stat clickable" onClick={() => { setSelectedDay(null); setFilter("all"); }}>
          <div className="label">{t(lang, "expiringMonthLabel")}</div>
          <div className="num">{formatNum(summary.expiringThisMonth, lang)}</div>
        </div>
      </div>

      {/* Filter + Full-Month Search */}
      <div className="toolbar">
        <input type="search"
          placeholder={t(lang, "monthSearchClientsPh")}
          value={q}
          onChange={(e) => { setQ(e.target.value); setSelectedDay(null); }}
        />
        <select value={filter} onChange={(e) => { setFilter(e.target.value); setSelectedDay(null); }}>
          <option value="all">{t(lang, "allStatus")}</option>
          <option value="expired_unrecharged">{t(lang, "expiredMakeInactivePriority")}</option>
          <option value="unpaid">{t(lang, "unpaidStatus")}</option>
          <option value="due">{t(lang, "dueCard")}</option>
        </select>
        {selectedDay && (
          <button type="button" className="sc-btn" onClick={() => setSelectedDay(null)}>{t(lang, "showFullMonthBtn")}</button>
        )}
      </div>

      {/* Daily Grid */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(130px,1fr))", gap: 10, marginBottom: 16 }}>
        {days.map((d) => {
          const past = d.date < todayIso;
          return (
            <div
              key={d.date}
              className="stat clickable"
              style={{
                borderColor: selectedDay === d.date ? "var(--green-600)" : past && d.count > 0 ? "var(--red)" : undefined,
              }}
              onClick={() => openDay(d.date)}
            >
              <div className="label">{formatDisplayDate(d.date, lang)}</div>
              <div className="num" style={{ fontSize: 19, color: past && d.count > 0 ? "var(--red)" : undefined }}>{formatNum(d.count, lang)}</div>
              <div className="sub">{formatMoney(d.totalBillPaisa, lang)}</div>
            </div>
          );
        })}
      </div>

      {/* Client Table (Selected Day or Full Month / Overdue) */}
      <div className="card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
          <h3>
            {selectedDay ? `${t(lang, "expiringOnLabel")}: ${formatDisplayDate(selectedDay, lang)}` : t(lang, "monthOverdueExpiryTitle")} ({formatNum(shownClients.length, lang)})
          </h3>
          {picks.ids.size > 0 && (
            <button type="button" className="sc-btn danger" onClick={makeInactive}>
              {t(lang, "makeInactiveBtn")} ({formatNum(picks.ids.size, lang)})
            </button>
          )}
        </div>
        <TableBox
          pager={table.pager}
          sort={table.sort}
          left={
            <ClientBulkBar
              picks={picks}
              allIds={shownClients.map((u) => u.id)}
              onDone={() => {
                if (selectedDay) openDay(selectedDay);
                loadCalendar();
              }}
              onExport={() => downloadCsv("expiry", [
                [t(lang, "nameCol"), "PPPoE", t(lang, "phone"), t(lang, "packageCol"), t(lang, "expireDate"), t(lang, "billCol"), t(lang, "dueAmountCol"), t(lang, "statusCol")],
                ...shownClients.filter((u) => picks.ids.has(u.id)).map((u) => [
                  u.name, u.pppoeUsername, u.mobile, u.packageName, u.expiresOn, u.billPaisa / 100, u.duePaisa / 100, u.paid ? t(lang, "paid") : formatStatusLabel(u.status, lang),
                ]),
              ])}
            />
          }
        >
          <table>
            <thead>
              <tr>
                <th><PickPage picks={picks} ids={table.shown.map((u) => u.id)} /></th>
                <th data-key="name">{t(lang, "nameCol")}</th>
                <th data-key="login">PPPoE</th>
                <th data-key="package">{t(lang, "packageCol")}</th>
                <th data-key="expires">{t(lang, "expireDate")}</th>
                <th data-key="bill">{t(lang, "billCol")}</th>
                <th data-key="due">{t(lang, "dueAmountCol")}</th>
                <th data-key="status">{t(lang, "statusCol")}</th>
                <th>{t(lang, "actionsCol")}</th>
              </tr>
            </thead>
            <tbody>
              {table.shown.map((u) => {
                const overdue = Boolean(u.isOverdueUnrecharged || (u.expiresOn && u.expiresOn < todayIso && !u.paid));
                return (
                  <tr key={u.id} style={overdue ? { background: "var(--red-bg)" } : undefined}>
                    <td>
                      <PickRow picks={picks} id={u.id} label={u.name} />
                    </td>
                    <td>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <ClientStatusDot online={u.isOnline} lang={lang} />
                        <strong>{u.name}</strong>
                      </span>
                      <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{formatNum(u.mobile, lang)}</div>
                    </td>
                    <td>{u.pppoeUsername}</td>
                    <td>{u.packageName}</td>
                    <td>{formatDisplayDate(u.expiresOn, lang)}</td>
                    <td>{formatMoney(u.billPaisa, lang)}</td>
                    <td style={{ color: u.duePaisa > 0 ? "var(--red)" : "var(--green-600)", fontWeight: 700 }}>{formatMoney(u.duePaisa, lang)}</td>
                    <td>
                      <span className={`pill ${overdue ? "red" : u.paid ? "green" : "amber"}`}>
                        {overdue ? t(lang, "expiredNotRechargedPill") : u.paid ? t(lang, "paid") : formatStatusLabel(u.status, lang)}
                      </span>
                    </td>
                    <td>
                      <button type="button" className="sc-btn primary" onClick={() => setRechargeClient(u)}>
                        {t(lang, "rechargeBtn")}
                      </button>
                    </td>
                  </tr>
                );
              })}
              {shownClients.length === 0 && (
                <tr><td colSpan={9} style={{ color: "var(--muted)" }}>{isPastDay ? t(lang, "noData") : t(lang, "noData")}</td></tr>
              )}
            </tbody>
          </table>
        </TableBox>
      </div>

      {rechargeClient && (
        <RechargeModal
          client={{
            id: rechargeClient.id,
            name: rechargeClient.name,
            pppoeUsername: rechargeClient.pppoeUsername,
            isOnline: rechargeClient.isOnline,
            monthlyBillPaisa: rechargeClient.billPaisa,
            duePaisa: rechargeClient.duePaisa,
            expiresOn: rechargeClient.expiresOn,
          }}
          lang={lang}
          receivedByName={me?.name ?? t(lang, "staffDefaultLabel")}
          partialDueCapPaisa={me?.partialDueCapPaisa ?? 20000}
          onClose={() => setRechargeClient(null)}
          onSuccess={() => {
            setMsg(`${rechargeClient.name}: ${t(lang, "rechargeBtn")} ✓`);
            loadCalendar();
            if (selectedDay) openDay(selectedDay);
          }}
        />
      )}
    </Shell>
  );
}
