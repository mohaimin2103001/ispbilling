"use client";
import Link from "next/link";
import { StatePill } from "../../components/AdminShell";
import { useAppShell } from "../../components/Shell";
import { BarChart } from "../../components/ui";
import { api } from "../../lib/api";
import { formatDateTime, formatDisplayDate, formatMoney, formatNum } from "../../lib/format";
import { t, tf, type DictKey } from "../../lib/i18n";
import { SAAS } from "../../lib/i18n-saas";
import { useApi } from "../../lib/useApi";

interface Overview {
  merchants: { total: number; byState: Record<string, number>; byPlan: Record<string, number> };
  mrrPaisa: number;
  totals: Record<"clients" | "online" | "users" | "resellers" | "routers" | "routersDown" | "olts" | "oltsDown" | "revenueMonth" | "pendingPayments" | "openTickets" | "stuckCommands", number>;
  growth: { day: string; merchants: number; clients: number }[];
  collections: { day: string; amountPaisa: number }[];
  ending: { id: string; name: string; state: string; endsAt: string }[];
  quiet: { id: string; name: string; at: string | null }[];
  notices: { id: string; kind: string; message: string; createdAt: string; tenantId: string | null; tenantName: string | null }[];
  jobs: { name: string; at: string }[];
}

export default function AdminOverview() {
  const { lang } = useAppShell();
  const { data: d, error, reload } = useApi<Overview>("/v1/platform/overview");
  const { data: plans } = useApi<{ items: { code: string; name: string }[] }>("/v1/platform/plans");
  if (error) return <div className="error">{error}</div>;
  if (!d) return <div className="empty">{t(lang, "a_loading")}</div>;
  const n = (v: number) => formatNum(v.toLocaleString("en-IN"), lang);
  const x = d.totals;
  const lateMs = (name: string) => (name === "scheduler" ? 10 : 5) * 60_000;
  return (
    <>
      <div className="page-head"><h1>{t(lang, "a_overview")}</h1><Link className="sc-btn primary" href="/admin/merchants/?new=1">{t(lang, "a_new")}</Link></div>
      <div className="stats">
        <Link className="stat clickable" href="/admin/merchants/"><div className="label">{t(lang, "a_merchants")}</div><div className="num">{n(d.merchants.total)}</div></Link>
        <div className="stat"><div className="label">{t(lang, "a_mrr")}</div><div className="num">{formatMoney(d.mrrPaisa, lang)}</div><div className="sub">{t(lang, "a_mrrSub")}</div></div>
        <Link className="stat clickable" href="/admin/payments/"><div className="label">{t(lang, "a_received")}</div><div className="num">{formatMoney(x.revenueMonth, lang)}</div><div className="sub">{t(lang, "a_toCheck")}: {n(x.pendingPayments)}</div></Link>
        <div className="stat"><div className="label">{t(lang, "a_customersTotal")}</div><div className="num">{n(x.clients)}</div><div className="sub">{tf(lang, "a_onlineNow", { n: n(x.online) })}</div></div>
        <div className="stat"><div className="label">{t(lang, "a_devices")}</div><div className="num">{n(x.routers)} / {n(x.olts)}</div><div className="sub">{tf(lang, "a_downCount", { n: n(x.routersDown + x.oltsDown) })}</div></div>
        <Link className="stat clickable" href="/admin/support/"><div className="label">{t(lang, "a_openTickets")}</div><div className="num">{n(x.openTickets)}</div></Link>
      </div>

      <div className="grid-2">
        <div className="card"><BarChart label={t(lang, "a_growth")} format={n} data={d.growth.map((g) => ({ key: g.day, value: g.clients, label: formatDisplayDate(g.day, lang) }))} /></div>
        <div className="card"><BarChart label={t(lang, "a_collected")} format={(v) => formatMoney(v, lang)} data={d.collections.map((g) => ({ key: g.day, value: g.amountPaisa, label: formatDisplayDate(g.day, lang) }))} /></div>
      </div>

      <div className="grid-2">
        <section className="card">
          <h3>{t(lang, "a_notices")}</h3>
          {x.stuckCommands > 0 && <div className="notice" style={{ marginBottom: 10 }}>{tf(lang, "a_stuck", { n: n(x.stuckCommands) })}</div>}
          {!d.notices.length && !x.stuckCommands && <div className="hint">{t(lang, "a_noNotices")}</div>}
          {d.notices.map((m) => (
            <div key={m.id} className="line">
              <div>
                {m.tenantId && <Link href={`/admin/merchant/?id=${m.tenantId}&tab=users`}><strong>{m.tenantName}</strong></Link>} {m.message}
                <div className="hint">{formatDateTime(m.createdAt, lang)}</div>
              </div>
              <button type="button" className="sc-btn" onClick={() => void api(`/v1/platform/notices/${m.id}/read`, { method: "POST" }).then(reload)}>{t(lang, "a_done")}</button>
            </div>
          ))}
        </section>
        <section className="card">
          <h3>{t(lang, "a_jobs")}</h3>
          {!d.jobs.length && <div className="notice">{t(lang, "a_noJobs")}</div>}
          {d.jobs.map((j) => {
            const late = Date.now() - new Date(j.at).getTime() > lateMs(j.name);
            return (
              <div key={j.name} className="line">
                <div>{`a_job_${j.name}` in SAAS ? t(lang, `a_job_${j.name}` as DictKey) : j.name}<div className="hint">{formatDateTime(j.at, lang)}</div></div>
                <span className={`pill ${late ? "red" : "green"}`}>{t(lang, late ? "a_jobLate" : "a_jobOk")}</span>
              </div>
            );
          })}
        </section>
        <section className="card">
          <h3>{t(lang, "a_ending")}</h3>
          {!d.ending.length && <div className="hint">{t(lang, "a_nothing")}</div>}
          {d.ending.map((m) => (
            <div key={m.id} className="line"><Link href={`/admin/merchant/?id=${m.id}&tab=plan`}>{m.name}</Link><span><StatePill state={m.state} lang={lang} /> {formatDisplayDate(m.endsAt, lang)}</span></div>
          ))}
        </section>
        <section className="card">
          <h3>{t(lang, "a_quiet")}</h3>
          {!d.quiet.length && <div className="hint">{t(lang, "a_nothing")}</div>}
          {d.quiet.map((m) => <div key={m.id} className="line"><Link href={`/admin/merchant/?id=${m.id}`}>{m.name}</Link><span className="hint">{m.at ? formatDateTime(m.at, lang) : t(lang, "a_neverActive")}</span></div>)}
        </section>
        <section className="card">
          <h3>{t(lang, "a_byState")}</h3>
          {Object.entries(d.merchants.byState).map(([s, v]) => <div key={s} className="line"><StatePill state={s} lang={lang} /><strong>{n(v)}</strong></div>)}
        </section>
        <section className="card">
          <h3>{t(lang, "a_byPlan")}</h3>
          {Object.entries(d.merchants.byPlan).map(([s, v]) => <div key={s} className="line"><span>{plans?.items.find((p) => p.code === s)?.name ?? s}</span><strong>{n(v)}</strong></div>)}
        </section>
      </div>
    </>
  );
}
