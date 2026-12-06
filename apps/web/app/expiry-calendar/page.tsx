"use client";
import { formatBDT } from "@isp/domain";
import { useEffect, useState } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDisplayDate } from "../../lib/format";
import { t } from "../../lib/i18n";

export default function ExpiryCalendarPage() {
  const { lang } = useAppShell();
  const [days, setDays] = useState<{ date: string; count: number; totalBillPaisa: number }[]>([]);
  const [filter, setFilter] = useState("all");
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [dayUsers, setDayUsers] = useState<{ id: string; name: string; pppoeUsername: string; packageName: string; billPaisa: number; duePaisa: number; paid: boolean; mobile: string }[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [msg, setMsg] = useState<string | null>(null);

  const loadDays = () => {
    const now = new Date();
    api<{ days: typeof days }>(`/v1/merchant/billing/expiry-calendar?year=${now.getFullYear()}&month=${now.getMonth() + 1}&filter=${filter}`)
      .then((r) => setDays(r.days))
      .catch(() => {});
  };

  useEffect(() => {
    loadDays();
  }, [filter]);

  const openDay = (d: string) => {
    setSelectedDay(d);
    setPicked(new Set());
    api<{ items: typeof dayUsers }>(`/v1/merchant/billing/expiry-calendar/day/${d}`)
      .then((r) => setDayUsers(r.items))
      .catch(() => {});
  };

  const todayIso = new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 10);
  const isPastDay = Boolean(selectedDay && selectedDay < todayIso);

  const togglePick = (id: string) => {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const makeInactive = async () => {
    if (picked.size === 0) return;
    if (!window.confirm(`${t(lang, "confirmMakeInactivePrefix")} ${picked.size}?`)) return;
    const res = await api<{ affected: number }>("/v1/merchant/billing/expiry-calendar/bulk-action", {
      method: "POST",
      json: { action: "make_inactive", clientIds: [...picked] },
    });
    setMsg(`${t(lang, "makeInactiveBtn")}: ${res.affected}`);
    setPicked(new Set());
    if (selectedDay) openDay(selectedDay);
    loadDays();
  };

  return (
    <Shell>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      <div className="toolbar">
        <select value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="all">{t(lang, "allStatus")}</option>
          <option value="unpaid">{t(lang, "unpaidStatus")}</option>
          <option value="due">{t(lang, "dueCard")}</option>
          <option value="free">{t(lang, "freeStatus")}</option>
          <option value="vip">{t(lang, "vipStatus")}</option>
        </select>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(140px,1fr))", gap: 10 }}>
        {days.map((d) => (
          <div key={d.date} className="stat clickable" onClick={() => openDay(d.date)}>
            <div className="label">{formatDisplayDate(d.date, lang)}</div>
            <div className="num" style={{ fontSize: 20 }}>{d.count}</div>
            <div className="sub">{formatBDT(d.totalBillPaisa)}</div>
          </div>
        ))}
      </div>
      {selectedDay && (
        <div className="card" style={{ marginTop: 16 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
            <h3>{t(lang, "expiringOnLabel")}: {formatDisplayDate(selectedDay, lang)}</h3>
            {isPastDay && picked.size > 0 && (
              <button type="button" className="sc-btn primary" onClick={makeInactive}>
                {t(lang, "makeInactiveBtn")} ({picked.size})
              </button>
            )}
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  {isPastDay && <th />}
                  <th>{t(lang, "nameCol")}</th><th>PPPoE</th><th>{t(lang, "packageCol")}</th><th>{t(lang, "billCol")}</th><th>{t(lang, "dueAmountCol")}</th><th>{t(lang, "statusCol")}</th><th>{t(lang, "phone")}</th>
                </tr>
              </thead>
              <tbody>
                {dayUsers.map((u) => (
                  <tr key={u.id}>
                    {isPastDay && (
                      <td>
                        <input type="checkbox" checked={picked.has(u.id)} onChange={() => togglePick(u.id)} />
                      </td>
                    )}
                    <td>{u.name}</td><td>{u.pppoeUsername}</td><td>{u.packageName}</td>
                    <td>{formatBDT(Number(u.billPaisa))}</td><td>{formatBDT(Number(u.duePaisa))}</td>
                    <td><span className={`pill ${u.paid ? "green" : "red"}`}>{u.paid ? t(lang, "paidStatus") : t(lang, "unpaidStatus")}</span></td>
                    <td>{u.mobile}</td>
                  </tr>
                ))}
                {dayUsers.length === 0 && <tr><td colSpan={isPastDay ? 8 : 7} style={{ color: "var(--muted)" }}>{t(lang, "noUsersExpiring")}</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Shell>
  );
}
