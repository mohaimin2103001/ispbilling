"use client";
import { activityText } from "../../../lib/activityText";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { monthName } from "../../../components/MonthSelect";
import { Shell, useAppShell } from "../../../components/Shell";
import { TableBox } from "../../../components/TableBox";
import { formatDateTime, formatDisplayDate, formatMoney, formatNum, formatStatusLabel } from "../../../lib/format";
import { saveDataUrl } from "../../../lib/image";
import { t, tf, type DictKey } from "../../../lib/i18n";
import { useApi } from "../../../lib/useApi";

interface Profile {
  employee: {
    id: string; employeeCode: string | null; name: string; username: string | null; email: string; phone: string | null; presentAddress: string | null;
    nidNumber: string | null; idCardNumber: string | null; photoDataUrl: string | null; joiningDate: string | null; salaryPaisa: number; roleName: string;
    active: boolean; createdAt: string; homeBranchName: string | null; managedBranchName: string | null; specificClientsOnly: boolean; branches: string[];
    clientCount: number; lastLoginAt: string | null;
  };
  work: { collectedMonthPaisa: number; collectionsMonth: number; openTickets: number; jobsDoneMonth: number };
  payroll: { month: string; salaryPaisa: number; advancePaisa: number; paidPaisa: number; status: string; paidAt: string | null }[];
  activity: { seq: string; action: string; entity: string; createdAt: string }[];
}

export default function EmployeeProfilePage() {
  const { lang, me } = useAppShell();
  const [id, setId] = useState<string | null>(null);
  useEffect(() => setId(new URLSearchParams(window.location.search).get("id")), []);
  const { data, error } = useApi<Profile>(id && /^[0-9a-f-]{36}$/i.test(id) ? `/v1/merchant/employees/${id}/profile` : null);
  const e = data?.employee;
  const canManage = me?.role === "merchant" || !!me?.permissions.includes("employees.manage");
  const line = (label: DictKey, value: ReactNode) => <><dt>{t(lang, label)}</dt><dd>{value || "—"}</dd></>;

  return (
    <Shell>
      <div className="page-head">
        <h1>{t(lang, "em_profile")}</h1>
        <div style={{ display: "flex", gap: 8 }}>
          <Link className="sc-btn" href="/employees/">{t(lang, "em_back")}</Link>
          {e && canManage && <Link className="sc-btn primary" href={`/employees/?edit=${e.id}`}>{t(lang, "editBtn")}</Link>}
        </div>
      </div>
      {error && <div className="error">{error}</div>}
      {data && e && (
        <>
          <div className="card emp-head">
            <div className="emp-photo">{e.photoDataUrl ? <img src={e.photoDataUrl} alt={e.name} /> : <span>{e.name.trim().slice(0, 2).toUpperCase()}</span>}</div>
            <div style={{ minWidth: 0 }}>
              <h2 style={{ margin: 0 }}>{e.name}</h2>
              <p style={{ margin: "4px 0 10px", color: "var(--muted)" }}>{[e.roleName, e.employeeCode, e.homeBranchName].filter(Boolean).join(" · ")}</p>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <span className={`pill ${e.active ? "green" : "gray"}`}>{formatStatusLabel(e.active ? "active" : "inactive", lang)}</span>
                {e.phone && <a className="sc-btn" href={`tel:${e.phone}`}>{formatNum(e.phone, lang)}</a>}
                {e.photoDataUrl && <button type="button" className="sc-btn" onClick={() => saveDataUrl(`${e.employeeCode ?? e.name}-photo`, e.photoDataUrl!)}>{t(lang, "em_photoDownload")}</button>}
              </div>
            </div>
          </div>
          <div className="stats" style={{ marginTop: 16 }}>
            <div className="stat"><div className="label">{t(lang, "em_collected")}</div><div className="num">{formatMoney(data.work.collectedMonthPaisa, lang)}</div><div className="sub">{tf(lang, "em_times", { n: formatNum(data.work.collectionsMonth, lang) })}</div></div>
            <div className="stat"><div className="label">{t(lang, "em_tickets")}</div><div className="num">{formatNum(data.work.openTickets, lang)}</div></div>
            <div className="stat"><div className="label">{t(lang, "em_jobs")}</div><div className="num">{formatNum(data.work.jobsDoneMonth, lang)}</div></div>
            <div className="stat"><div className="label">{t(lang, "empSalaryCol")}</div><div className="num">{formatMoney(e.salaryPaisa, lang)}</div></div>
          </div>
          <div className="grid-2" style={{ marginTop: 0, marginBottom: 22 }}>
            <div className="card">
              <h3>{t(lang, "empPersonalDetailsGroup")}</h3>
              <dl className="kv">
                {line("em_idCardNo", e.idCardNumber)}
                {line("empNidLabel", e.nidNumber)}
                {line("phone", e.phone && formatNum(e.phone, lang))}
                {line("emailLabel", e.email)}
                {line("empAddressLabel", e.presentAddress)}
                {line("empJoiningDateLabel", e.joiningDate && formatDisplayDate(e.joiningDate, lang))}
              </dl>
            </div>
            <div className="card">
              <h3>{t(lang, "empJobGroup")}</h3>
              <dl className="kv">
                {line("empUsernameLabel", e.username)}
                {line("roleLabel", e.roleName)}
                {line("empHomeBranchCol", e.homeBranchName)}
                {line("em_manages", e.managedBranchName)}
                {line("empBranchAccessCol", e.branches.join(", "))}
                {line("em_sees", e.specificClientsOnly ? tf(lang, "em_onlyClients", { n: formatNum(e.clientCount, lang) }) : t(lang, "em_allClients"))}
                {line("em_lastLogin", e.lastLoginAt && formatDateTime(e.lastLoginAt, lang))}
              </dl>
            </div>
          </div>
          <h3>{t(lang, "em_payroll")}</h3>
          <TableBox style={{ marginBottom: 22 }}>
            <table>
              <thead><tr><th>{t(lang, "ac_month")}</th><th>{t(lang, "empSalaryCol")}</th><th>{t(lang, "em_advance")}</th><th>{t(lang, "em_paid")}</th><th>{t(lang, "statusCol")}</th><th>{t(lang, "em_paidAt")}</th></tr></thead>
              <tbody>
                {data.payroll.map((p) => (
                  <tr key={p.month}>
                    <td>{monthName(p.month, lang)}</td><td>{formatMoney(p.salaryPaisa, lang)}</td><td>{formatMoney(p.advancePaisa, lang)}</td><td><strong>{formatMoney(p.paidPaisa, lang)}</strong></td>
                    <td><span className={`pill ${p.status === "paid" ? "green" : "amber"}`}>{formatStatusLabel(p.status, lang)}</span></td>
                    <td>{p.paidAt ? formatDateTime(p.paidAt, lang) : "—"}</td>
                  </tr>
                ))}
                {!data.payroll.length && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "em_noPayroll")}</td></tr>}
              </tbody>
            </table>
          </TableBox>
          {data.activity.length > 0 && (
            <>
              <h3>{t(lang, "em_activity")}</h3>
              <TableBox>
                <table>
                  <thead><tr><th>{t(lang, "timeCol")}</th><th>{t(lang, "actionCol")}</th></tr></thead>
                  <tbody>{data.activity.map((a) => <tr key={a.seq}><td>{formatDateTime(a.createdAt, lang)}</td><td title={a.action}>{activityText(a.action, lang)}</td></tr>)}</tbody>
                </table>
              </TableBox>
            </>
          )}
        </>
      )}
    </Shell>
  );
}
