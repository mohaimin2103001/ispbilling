"use client";
import { PLAN_FEATURES } from "@isp/domain";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { LogTable, methodLabel, PAY_COLOR, payLabel, StatePill, useAdmin } from "../../../components/AdminShell";
import { ClientStatusDot } from "../../../components/ClientStatusDot";
import { DateInput } from "../../../components/DateInput";
import { featureName } from "../../../components/Pricing";
import { useAppShell } from "../../../components/Shell";
import { CopyBox, Modal } from "../../../components/ui";
import { api } from "../../../lib/api";
import { errText } from "../../../lib/errors";
import { formatDateTime, formatDisplayDate, formatMoney, formatNum, formatStatusLabel } from "../../../lib/format";
import { t, tf, type DictKey, type Lang } from "../../../lib/i18n";
import { SAAS } from "../../../lib/i18n-saas";
import { useApi } from "../../../lib/useApi";
import { TableBox, usePageSize, type SortState } from "../../../components/TableBox";

interface Merchant {
  id: string; name: string; slug: string; status: string; createdAt: string; contactName: string | null; phone: string | null; district: string | null; source: string | null; internalNote: string | null;
  suspendedReason: string | null; planCapacity: number | null; clientLimitOverride: number | null; featureOverrides: Record<string, boolean>;
  state: string; planCode: string; endsAt: string | null; features: string[];
  clientLimit: number | null; staffLimit: number | null; branchLimit: number | null; routerLimit: number | null; resellerLimit: number | null;
  usage: { clients: number; online: number; expired: number; duePaisa: number; staff: number; resellers: number; branches: number; routers: number; olts: number; onus: number; openTickets: number; smsBalancePaisa: number; lastActiveAt: string | null };
  collections: { month: string; amountPaisa: number }[];
  payments: { id: string; description: string; amountPaisa: number; status: string; method: string | null; trxId: string | null; createdAt: string }[];
  routers: { id: string; name: string; reachable: boolean | null; lastPolledAt: string | null; error: string | null; online: number | null; total: number | null }[];
}
const TABS = [["overview", "a_tabOverview"], ["plan", "a_tabPlan"], ["users", "a_tabUsers"], ["clients", "a_tabClients"], ["activity", "a_tabActivity"], ["logins", "a_tabLogins"], ["audit", "a_tabAudit"]] as const;
const dhakaDay = (iso: string) => new Date(new Date(iso).getTime() + 6 * 3_600_000).toISOString().slice(0, 10);
const roleName = (lang: Lang, r: string) => (r === "merchant" ? t(lang, "a_role_owner") : r.replace(/_/g, " "));

function MerchantInner() {
  const { lang } = useAppShell();
  const admin = useAdmin();
  const params = useSearchParams();
  const id = params.get("id") ?? "";
  const [tab, setTab] = useState(params.get("tab") ?? "overview");
  const { data: m, error, reload } = useApi<Merchant>(id ? `/v1/platform/merchants/${encodeURIComponent(id)}` : null);
  const [dialog, setDialog] = useState<"open" | "suspend" | "topup" | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const can = (a: string) => admin.abilities.includes(a);
  const n = (v: number) => formatNum(v.toLocaleString("en-IN"), lang);
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      setMsg({ ok: true, text: t(lang, "a_saved") });
      setDialog(null);
      reload();
    } catch (e) {
      setMsg({ ok: false, text: errText(lang, e) });
    }
  };
  const note = msg && <div className={msg.ok ? "success" : "error"} role="status" style={{ marginBottom: 14 }}>{msg.text}</div>;
  if (error || !id) return <div className="error">{error ?? t(lang, "a_nothing")}</div>;
  if (!m) return <div className="empty">{t(lang, "a_loading")}</div>;
  return (
    <>
      <div className="page-head">
        <div>
          <h1>{m.name}</h1>
          <p style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <StatePill state={m.state} lang={lang} />
            <code>{m.slug}</code>
            {m.endsAt && <span>{tf(lang, m.state === "trial" ? "p_endsTrial" : "p_endsPaid", { d: formatDisplayDate(dhakaDay(m.endsAt), lang) })}</span>}
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {can("billing") && <button type="button" className="sc-btn" onClick={() => setDialog("topup")}>{t(lang, "a_topup")}</button>}
          {can("merchants") && (m.status === "suspended"
            ? <button type="button" className="sc-btn" onClick={() => void run(() => api(`/v1/platform/merchants/${id}/reactivate`, { method: "POST" }))}>{t(lang, "a_reactivate")}</button>
            : <button type="button" className="sc-btn danger" onClick={() => setDialog("suspend")}>{t(lang, "a_suspend")}</button>)}
          {can("support") && m.status !== "suspended" && <button type="button" className="sc-btn primary" onClick={() => setDialog("open")}>{t(lang, "a_openAs")}</button>}
        </div>
      </div>
      {m.suspendedReason && <div className="error" style={{ marginBottom: 14 }}>{tf(lang, "a_suspendedFor", { r: m.suspendedReason })}</div>}
      {!dialog && note}
      <div className="tabs" role="tablist">{TABS.map(([k, label]) => <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? "active" : ""} onClick={() => (setTab(k), setMsg(null))}>{t(lang, label)}</button>)}</div>

      {tab === "overview" && (
        <>
          <div className="stats">
            <Stat label={t(lang, "a_colClients")} value={n(m.usage.clients)} sub={tf(lang, "a_onlineNow", { n: n(m.usage.online) })} />
            <Stat label={t(lang, "a_dueTotal")} value={formatMoney(m.usage.duePaisa, lang)} />
            <Stat label={t(lang, "a_people")} value={`${n(m.usage.staff)} / ${n(m.usage.resellers)}`} />
            <Stat label={t(lang, "a_devices")} value={`${n(m.usage.routers)} / ${n(m.usage.olts)}`} sub={`ONU: ${n(m.usage.onus)}`} />
            <Stat label={t(lang, "a_smsBal")} value={formatMoney(m.usage.smsBalancePaisa, lang)} />
            <Stat label={t(lang, "a_colActive")} value={m.usage.lastActiveAt ? formatDateTime(m.usage.lastActiveAt, lang) : t(lang, "a_neverActive")} />
          </div>
          <div className="grid-2">
            <section className="card">
              <h3>{t(lang, "a_collections")}</h3>
              {m.collections.map((c) => {
                const max = Math.max(1, ...m.collections.map((x) => x.amountPaisa));
                return <div key={c.month} className="line"><span style={{ width: 80 }}>{formatDisplayDate(`${c.month}-01`, lang).replace(/^\S+ /, "")}</span><span className="progress-track" style={{ flex: 1 }}><span className="progress-fill" style={{ display: "block", width: `${(c.amountPaisa / max) * 100}%`, background: "var(--chart-1)" }} /></span><strong>{formatMoney(c.amountPaisa, lang)}</strong></div>;
              })}
            </section>
            <EditDetails key={`${m.name}${m.phone}${m.internalNote}`} m={m} lang={lang} editable={can("merchants")} run={run} />
            <section className="card">
              <h3>{t(lang, "a_routersT")}</h3>
              {!m.routers.length && <div className="hint">{t(lang, "a_nothing")}</div>}
              {m.routers.map((r) => (
                <div key={r.id} className="line">
                  <span>{r.name}<span className="hint" style={{ display: "block" }}>{r.lastPolledAt ? formatDateTime(r.lastPolledAt, lang) : "—"}{r.error ? ` · ${r.error}` : ""}</span></span>
                  <span className={`pill ${r.reachable === null ? "gray" : r.reachable ? "green" : "red"}`}>{r.reachable === null ? formatStatusLabel("unknown", lang) : formatStatusLabel(r.reachable ? "online" : "offline", lang)}</span>
                </div>
              ))}
            </section>
            <section className="card">
              <h3>{t(lang, "a_paymentsT")}</h3>
              {!m.payments.length && <div className="hint">{t(lang, "p_noHistory")}</div>}
              {m.payments.map((p) => (
                <div key={p.id} className="line"><span>{p.description}<span className="hint" style={{ display: "block" }}>{formatDateTime(p.createdAt, lang)} · {methodLabel(lang, p.method)} {p.trxId}</span></span><span>{formatMoney(p.amountPaisa, lang)} <span className={`pill ${PAY_COLOR[p.status] ?? "gray"}`}>{payLabel(lang, p.status)}</span></span></div>
              ))}
            </section>
          </div>
        </>
      )}
      {tab === "plan" && <PlanTab key={JSON.stringify([m.planCode, m.endsAt, m.status, m.clientLimitOverride, m.featureOverrides, m.planCapacity])} m={m} lang={lang} run={run} canBill={can("billing")} canGive={can("merchants")} />}
      {tab === "users" && <Users id={id} lang={lang} />}
      {tab === "clients" && <Clients id={id} lang={lang} />}
      {tab === "activity" && <LogTable path="activity" lang={lang} showMerchant={false} filter={`merchant=${id}`} />}
      {tab === "audit" && <LogTable path="audit" lang={lang} showMerchant={false} filter={`merchant=${id}`} />}
      {tab === "logins" && <Logins id={id} lang={lang} />}

      {dialog === "open" && (
        <ReasonDialog title={t(lang, "a_openAs")} text={t(lang, "a_openAsSub")} button={t(lang, "a_openAs")} lang={lang} err={note} onClose={() => (setDialog(null), setMsg(null))}
          extra={can("merchants") ? <label className="check"><input type="checkbox" name="write" />{t(lang, "a_canChange")}</label> : null}
          onSubmit={(f) => run(async () => {
            await api(`/v1/platform/merchants/${id}/support-login`, { method: "POST", json: { readOnly: !f.get("write"), reason: String(f.get("reason")) } });
            localStorage.setItem("isp_signed_in", "1");
            window.location.href = "/dashboard/";
          })} />
      )}
      {dialog === "suspend" && (
        <ReasonDialog title={t(lang, "a_suspend")} text={t(lang, "a_suspendSub")} button={t(lang, "a_suspend")} danger lang={lang} err={note} onClose={() => (setDialog(null), setMsg(null))}
          onSubmit={(f) => run(() => api(`/v1/platform/merchants/${id}/suspend`, { method: "POST", json: { reason: String(f.get("reason")) } }))} />
      )}
      {dialog === "topup" && (
        <Modal title={t(lang, "a_topup")} lang={lang} onClose={() => (setDialog(null), setMsg(null))}>
          <form className="form" onSubmit={(e: FormEvent<HTMLFormElement>) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void run(() => api(`/v1/platform/merchants/${id}/sms-topup`, { method: "POST", json: { amountTaka: Number(f.get("amount")), note: String(f.get("note")) } }));
          }}>
            <label>{t(lang, "p_smsAmount")}<input name="amount" type="number" min={1} max={1000000} step="0.01" required /></label>
            <label>{t(lang, "a_topupNote")}<input name="note" required minLength={2} maxLength={200} /></label>
            {note}
            <div className="modal-actions"><button type="submit" className="sc-btn primary">{t(lang, "a_save")}</button></div>
          </form>
        </Modal>
      )}
    </>
  );
}

const Stat = ({ label, value, sub }: { label: string; value: string; sub?: string }) => <div className="stat"><div className="label">{label}</div><div className="num" style={{ fontSize: 21 }}>{value}</div>{sub && <div className="sub">{sub}</div>}</div>;

function ReasonDialog({ title, text, button, danger, extra, lang, err, onClose, onSubmit }: { title: string; text: string; button: string; danger?: boolean; extra?: ReactNode; lang: Lang; err: ReactNode; onClose: () => void; onSubmit: (f: FormData) => Promise<void> }) {
  return (
    <Modal title={title} lang={lang} onClose={onClose}>
      <p style={{ marginTop: 0, color: "var(--muted)" }}>{text}</p>
      <form className="form" onSubmit={(e) => (e.preventDefault(), void onSubmit(new FormData(e.currentTarget)))}>
        <label>{t(lang, "a_reason")}<input name="reason" required minLength={3} maxLength={300} /></label>
        {extra}
        {err}
        <div className="modal-actions"><button type="button" className="sc-btn" onClick={onClose}>{t(lang, "a_cancel")}</button><button type="submit" className={`sc-btn ${danger ? "danger" : "primary"}`}>{button}</button></div>
      </form>
    </Modal>
  );
}

function EditDetails({ m, lang, editable, run }: { m: Merchant; lang: Lang; editable: boolean; run: (f: () => Promise<unknown>) => Promise<void> }) {
  return (
    <form className="card form" style={{ maxWidth: "none" }} onSubmit={(e) => {
      e.preventDefault();
      const f = new FormData(e.currentTarget);
      const g = (k: string) => String(f.get(k) ?? "").trim() || null;
      void run(() => api(`/v1/platform/merchants/${m.id}`, { method: "PATCH", json: { name: g("name"), phone: g("phone"), district: g("district"), internalNote: g("note") } }));
    }}>
      <h3>{t(lang, "a_contact")}</h3>
      <fieldset disabled={!editable} style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 13, minWidth: 0 }}>
        <div className="row">
          <label>{t(lang, "s_company")}<input name="name" defaultValue={m.name} required minLength={2} maxLength={80} /></label>
          <label>{t(lang, "s_mobile")}<input name="phone" defaultValue={m.phone ?? ""} /></label>
          <label>{t(lang, "s_district")}<input name="district" defaultValue={m.district ?? ""} maxLength={60} /></label>
        </div>
        <label>{t(lang, "a_note")}<textarea name="note" rows={3} defaultValue={m.internalNote ?? ""} maxLength={4000} /><span className="hint">{t(lang, "a_noteHint")}</span></label>
      </fieldset>
      <div className="line" style={{ border: 0 }}>
        <span className="hint">{t(lang, "a_colJoined")}: {formatDisplayDate(m.createdAt, lang)}{m.source && `a_source_${m.source}` in SAAS ? ` · ${t(lang, `a_source_${m.source}` as DictKey)}` : ""}</span>
        {editable && <button type="submit" className="sc-btn primary">{t(lang, "a_save")}</button>}
      </div>
    </form>
  );
}

function PlanTab({ m, lang, run, canBill, canGive }: { m: Merchant; lang: Lang; run: (f: () => Promise<unknown>) => Promise<void>; canBill: boolean; canGive: boolean }) {
  const plans = useApi<{ items: { code: string; name: string; pricing: string; features: string[] }[] }>("/v1/platform/plans").data?.items ?? [];
  const [plan, setPlan] = useState(m.planCode);
  const [status, setStatus] = useState(m.state === "trial" || m.state === "trial_ended" ? "trial" : "active");
  const [ends, setEnds] = useState(m.endsAt ? dhakaDay(m.endsAt) : "");
  const [cap, setCap] = useState(String(m.planCapacity ?? ""));
  const [limit, setLimit] = useState(String(m.clientLimitOverride ?? ""));
  const [mods, setMods] = useState<Record<string, boolean>>(m.featureOverrides ?? {});
  const chosen = plans.find((p) => p.code === plan);
  const n = (v: number | null) => (v === null ? t(lang, "s_noLimit") : formatNum(v.toLocaleString("en-IN"), lang));
  const use: [DictKey, number, number | null][] = [["s_customers", m.usage.clients, m.clientLimit], ["s_staff", m.usage.staff, m.staffLimit], ["s_resellersRow", m.usage.resellers, m.resellerLimit], ["s_branches", m.usage.branches, m.branchLimit], ["s_routers", m.usage.routers, m.routerLimit]];
  return (
    <div className="grid-2" style={{ marginTop: 0 }}>
      <form className="card form" style={{ maxWidth: "none", alignContent: "start" }} onSubmit={(e) => {
        e.preventDefault();
        void run(() => api(`/v1/platform/merchants/${m.id}/subscription`, {
          method: "PATCH",
          json: {
            planCode: plan, ...(cap ? { planCapacity: Number(cap) } : {}), ...(m.status === "suspended" ? {} : { status }), endsAt: ends ? `${ends}T23:59:59+06:00` : null,
            ...(canGive ? { clientLimitOverride: limit ? Number(limit) : null, featureOverrides: mods } : {}),
          },
        }));
      }}>
        <h3>{t(lang, "a_subscription")}</h3>
        <fieldset disabled={!canBill} style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 13, minWidth: 0 }}>
          <div className="row">
            <label>{t(lang, "a_colPlan")}<select value={plan} onChange={(e) => setPlan(e.target.value)}>{plans.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</select></label>
            <label>{t(lang, "a_colState")}<select value={status} disabled={m.status === "suspended"} onChange={(e) => setStatus(e.target.value)}><option value="trial">{t(lang, "a_statusTrial")}</option><option value="active">{t(lang, "a_statusActive")}</option></select></label>
            <label>{t(lang, "a_endDate")}<DateInput value={ends} onChange={setEnds} required={status === "trial"} /><span className="hint">{t(lang, "a_endHint")}</span></label>
            {chosen?.pricing === "sliding" && <label>{t(lang, "a_capacity")}<input type="number" min={1} max={1000000} value={cap} onChange={(e) => setCap(e.target.value)} /></label>}
            {canGive && <label>{t(lang, "a_override")}<input type="number" min={1} max={1000000} value={limit} onChange={(e) => setLimit(e.target.value)} /><span className="hint">{t(lang, "a_overrideHint")}</span></label>}
          </div>
          {canGive && (
            <div>
              <h4>{t(lang, "a_modules")}</h4>
              <p className="hint" style={{ margin: "4px 0 10px" }}>{t(lang, "a_modulesHint")}</p>
              {PLAN_FEATURES.map((f) => (
                <label key={f} className="line" style={{ display: "flex", fontWeight: 400 }}>
                  <span>{featureName(lang, f)}</span>
                  <select style={{ width: "auto" }} value={f in mods ? (mods[f] ? "on" : "off") : ""} onChange={(e) => {
                    const { [f]: _gone, ...rest } = mods;
                    setMods(e.target.value ? { ...rest, [f]: e.target.value === "on" } : rest);
                  }}>
                    <option value="">{t(lang, "a_byPlanOpt")} ({t(lang, chosen?.features.includes(f) ? "a_on" : "a_off")})</option>
                    <option value="on">{t(lang, "a_on")}</option>
                    <option value="off">{t(lang, "a_off")}</option>
                  </select>
                </label>
              ))}
            </div>
          )}
        </fieldset>
        {canBill && <div className="modal-actions"><button type="submit" className="sc-btn primary">{t(lang, "a_save")}</button></div>}
      </form>
      <section className="card" style={{ alignSelf: "start" }}>
        <h3>{t(lang, "p_usage")}</h3>
        {use.map(([k, used, max]) => <div key={k} className="line"><span>{t(lang, k)}</span><strong>{max === null ? n(used) : tf(lang, "p_of", { a: n(used), b: n(max) })}</strong></div>)}
      </section>
    </div>
  );
}

interface UserRow { id: string; name: string; email: string; username: string | null; phone: string | null; role: string; active: boolean; hardLocked: boolean; lockedUntil: string | null; parentName: string | null; lastLoginAt: string | null; clients: number }
function Users({ id, lang }: { id: string; lang: Lang }) {
  const admin = useAdmin();
  const { data, error, reload } = useApi<{ items: UserRow[] }>(`/v1/platform/merchants/${id}/users`);
  const [link, setLink] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      setErr(null);
      reload();
    } catch (e) {
      setErr(errText(lang, e));
    }
  };
  if (error) return <div className="error">{error}</div>;
  return (
    <>
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "a_colName")}</th><th>{t(lang, "a_colRole")}</th><th className="num">{t(lang, "a_colClients")}</th><th>{t(lang, "a_colLogin")}</th><th>{t(lang, "a_colState")}</th><th /></tr></thead>
          <tbody>
            {data?.items.map((u) => {
              const locked = u.hardLocked || (u.lockedUntil && new Date(u.lockedUntil) > new Date());
              return (
                <tr key={u.id}>
                  <td><strong>{u.name}</strong><div className="hint">{[u.username ?? u.email, u.phone && formatNum(u.phone, lang)].filter(Boolean).join(" · ")}</div></td>
                  <td>{roleName(lang, u.role)}{u.parentName && <div className="hint">{tf(lang, "a_under", { n: u.parentName })}</div>}</td>
                  <td className="num">{u.clients ? formatNum(u.clients, lang) : "—"}</td>
                  <td>{u.lastLoginAt ? formatDateTime(u.lastLoginAt, lang) : formatStatusLabel("never", lang)}</td>
                  <td><span className={`pill ${!u.active ? "gray" : locked ? "red" : "green"}`}>{!u.active ? formatStatusLabel("disabled", lang) : locked ? t(lang, "a_locked") : formatStatusLabel("active", lang)}</span></td>
                  <td>
                    <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                      {locked && admin.abilities.includes("support") && <button type="button" className="sc-btn" onClick={() => void act(() => api(`/v1/platform/users/${u.id}/unlock`, { method: "POST" }))}>{t(lang, "a_unlock")}</button>}
                      {u.active && admin.abilities.includes("support") && <button type="button" className="sc-btn" onClick={() => void act(async () => setLink((await api<{ url: string }>(`/v1/platform/users/${u.id}/reset-link`, { method: "POST" })).url))}>{t(lang, "a_resetLink")}</button>}
                      {admin.abilities.includes("merchants") && <button type="button" className={`sc-btn${u.active ? " danger" : ""}`} onClick={() => void act(() => api(`/v1/platform/users/${u.id}/active`, { method: "POST", json: { active: !u.active } }))}>{t(lang, u.active ? "a_disable" : "a_enable")}</button>}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableBox>
      {link && <Modal title={t(lang, "a_resetReady")} lang={lang} onClose={() => setLink(null)}><p>{t(lang, "a_linkHelp")}</p><CopyBox text={link} lang={lang} /></Modal>}
    </>
  );
}

interface ClientRow { id: string; code: string; name: string; phone: string | null; pppoeUsername: string; status: string; isOnline: boolean | null; duePaisa: number; expiresOn: string | null; packageName: string | null; resellerName: string | null }
function Clients({ id, lang }: { id: string; lang: Lang }) {
  const [q, setQ] = useState("");
  const [asked, setAsked] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize] = usePageSize();
  const [by, setBy] = useState<SortState | null>(null);
  useEffect(() => {
    const x = setTimeout(() => (setAsked(q.trim()), setPage(1)), 250);
    return () => clearTimeout(x);
  }, [q]);
  const { data, error } = useApi<{ items: ClientRow[]; total: number; pageSize: number }>(`/v1/platform/merchants/${id}/clients?${new URLSearchParams({ q: asked, page: String(page), pageSize: String(pageSize), ...(by ? { by: by.key, dir: by.dir } : {}) })}`);
  return (
    <>
      <div className="toolbar"><input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t(lang, "clientSearchPlaceholder")} aria-label={t(lang, "clientSearchPlaceholder")} /></div>
      {error && <div className="error">{error}</div>}
      <TableBox pager={{ page, total: data?.total ?? 0, onPage: setPage }} sort={{ value: by, onSort: (s) => (setBy(s), setPage(1)) }}>
        <table>
          <thead><tr><th data-key="name">{t(lang, "a_colName")}</th><th data-key="pppoe">PPPoE</th><th data-key="package">{t(lang, "a_colPackage")}</th><th data-key="reseller">{t(lang, "s_resellersRow")}</th><th data-key="status">{t(lang, "a_colState")}</th><th data-key="expires">{t(lang, "a_colEnds")}</th><th className="num" data-key="due">{t(lang, "a_colDue")}</th></tr></thead>
          <tbody>
            {data?.items.map((c) => (
              <tr key={c.id}>
                <td><strong>{c.name}</strong><div className="hint">{c.code}{c.phone ? ` · ${formatNum(c.phone, lang)}` : ""}</div></td>
                <td><ClientStatusDot online={c.isOnline ?? undefined} lang={lang} /> {c.pppoeUsername}</td>
                <td>{c.packageName ?? "—"}</td>
                <td>{c.resellerName ?? "—"}</td>
                <td><span className={`pill ${c.status === "active" ? "green" : c.status === "expired" || c.status === "blocked" ? "red" : "gray"}`}>{formatStatusLabel(c.status, lang)}</span></td>
                <td>{formatDisplayDate(c.expiresOn, lang)}</td>
                <td className="num">{formatMoney(c.duePaisa, lang)}</td>
              </tr>
            ))}
            {data?.items.length === 0 && <tr><td colSpan={7} className="empty">{t(lang, "a_nothing")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
    </>
  );
}

function Logins({ id, lang }: { id: string; lang: Lang }) {
  const { data, error } = useApi<{ items: { id: number; email: string; ip: string | null; ok: boolean; at: string }[] }>(`/v1/platform/merchants/${id}/logins`);
  if (error) return <div className="error">{error}</div>;
  return (
    <TableBox>
      <table>
        <thead><tr><th>{t(lang, "a_colTime")}</th><th>{t(lang, "a_colWho")}</th><th>{t(lang, "a_colIp")}</th><th>{t(lang, "a_colState")}</th></tr></thead>
        <tbody>
          {data?.items.map((l) => <tr key={l.id}><td>{formatDateTime(l.at, lang)}</td><td>{l.email}</td><td>{l.ip ?? "—"}</td><td><span className={`pill ${l.ok ? "green" : "red"}`}>{t(lang, l.ok ? "a_ok" : "a_failed")}</span></td></tr>)}
          {data?.items.length === 0 && <tr><td colSpan={4} className="empty">{t(lang, "a_nothing")}</td></tr>}
        </tbody>
      </table>
    </TableBox>
  );
}

export default function MerchantPage() {
  return <Suspense><MerchantInner /></Suspense>;
}
