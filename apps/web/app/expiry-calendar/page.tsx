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

  useEffect(() => {
    const now = new Date();
    api<{ days: typeof days }>(`/v1/merchant/billing/expiry-calendar?year=${now.getFullYear()}&month=${now.getMonth() + 1}&filter=${filter}`)
      .then((r) => setDays(r.days))
      .catch(() => {});
  }, [filter]);

  const openDay = (d: string) => {
    setSelectedDay(d);
    api<{ items: typeof dayUsers }>(`/v1/merchant/billing/expiry-calendar/day/${d}`)
      .then((r) => setDayUsers(r.items))
      .catch(() => {});
  };

  return (
    <Shell>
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
          <h3>{t(lang, "expiringOnLabel")}: {formatDisplayDate(selectedDay, lang)}</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th>{t(lang, "nameCol")}</th><th>PPPoE</th><th>{t(lang, "packageCol")}</th><th>{t(lang, "billCol")}</th><th>{t(lang, "dueAmountCol")}</th><th>{t(lang, "statusCol")}</th><th>{t(lang, "phone")}</th></tr></thead>
              <tbody>
                {dayUsers.map((u) => (
                  <tr key={u.id}>
                    <td>{u.name}</td><td>{u.pppoeUsername}</td><td>{u.packageName}</td>
                    <td>{formatBDT(Number(u.billPaisa))}</td><td>{formatBDT(Number(u.duePaisa))}</td>
                    <td><span className={`pill ${u.paid ? "green" : "red"}`}>{u.paid ? t(lang, "paidStatus") : t(lang, "unpaidStatus")}</span></td>
                    <td>{u.mobile}</td>
                  </tr>
                ))}
                {dayUsers.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noUsersExpiring")}</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Shell>
  );
}
