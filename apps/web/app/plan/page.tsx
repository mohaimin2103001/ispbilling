"use client";
import { readyName } from "../../lib/readyNames";
import { planCyclePaisa, planMonthlyPaisa, slidingCapacity, type BillingCycle } from "@isp/domain";
import { useEffect, useState, type FormEvent } from "react";
import { methodLabel, PAY_COLOR, payLabel, StatePill } from "../../components/AdminShell";
import { CycleToggle, planPoints, planPrice, type Plan } from "../../components/Pricing";
import { Shell, useAppShell } from "../../components/Shell";
import { Modal } from "../../components/ui";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDateTime, formatDisplayDate, formatMoney, formatNum } from "../../lib/format";
import { t, tf, type DictKey, type Lang } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";
import { TableBox } from "../../components/TableBox";

interface Sub {
  planCode: string; planName: string; chosenPlanCode: string; state: string; endsAt: string | null; clientLimit: number | null; staffLimit: number | null; branchLimit: number | null; routerLimit: number | null; resellerLimit: number | null;
  planCapacity: number | null; monthlyPaisa: number | null; packsMonthlyPaisa: number; usage: Record<"clients" | "staff" | "resellers" | "branches" | "routers", number>;
  payments: { id: string; description: string; amountPaisa: number; status: string; method: string | null; trxId: string | null; createdAt: string; periodEnd: string | null; reviewNote: string | null }[];
  payTo: { bkashNumber: string | null; nagadNumber: string | null; bankDetails: string | null } | null;
  plans: Plan[];
}
type Order = { title: string; totalPaisa: number; json: Record<string, unknown> };

export default function PlanPage() {
  const { lang, me } = useAppShell();
  const { data: s, error, reload } = useApi<Sub>(me?.role === "merchant" ? "/v1/merchant/subscription" : null);
  const services = useApi<{ items: { code: string; name: string; pricePaisa: number; active: boolean; stackable: boolean; billingCycle: string; description: string }[] }>(me?.role === "merchant" ? "/v1/merchant/settings/extra-services" : null).data?.items ?? [];
  const [cycle, setCycle] = useState<BillingCycle>("monthly");
  const [cap, setCap] = useState(1000);
  const [sms, setSms] = useState("500");
  const [order, setOrder] = useState<Order | null>(null);
  const [sent, setSent] = useState(false);
  useEffect(() => {
    if (s) setCap(slidingCapacity(Math.max(s.planCapacity ?? 0, s.usage.clients)));
  }, [s === null]);
  const n = (v: number) => formatNum(v.toLocaleString("en-IN"), lang);
  if (!s) return <Shell>{error ? <div className="error">{error}</div> : <div className="empty">{t(lang, "a_loading")}</div>}</Shell>;
  const use: [DictKey, number, number | null][] = [["s_customers", s.usage.clients, s.clientLimit], ["s_staff", s.usage.staff, s.staffLimit], ["s_resellersRow", s.usage.resellers, s.resellerLimit], ["s_branches", s.usage.branches, s.branchLimit], ["s_routers", s.usage.routers, s.routerLimit]];
  const priceOf = (p: Plan) => planCyclePaisa(planMonthlyPaisa(p, cap) ?? 0, cycle) + planCyclePaisa(s.packsMonthlyPaisa, cycle);
  return (
    <Shell>
      <div className="page-head">
        <div><h1>{s.planName}</h1>
          <p style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}><StatePill state={s.state} lang={lang} />
            <span>{s.endsAt ? tf(lang, s.state === "trial" ? "p_endsTrial" : "p_endsPaid", { d: formatDisplayDate(new Date(new Date(s.endsAt).getTime() + 6 * 3_600_000).toISOString(), lang) }) : t(lang, "p_noEnd")}</span>
            {s.monthlyPaisa ? <span>{tf(lang, "p_monthly", { p: formatMoney(s.monthlyPaisa, lang) })}</span> : null}</p></div>
      </div>
      {sent && <div className="success" role="status" style={{ marginBottom: 14 }}>{t(lang, "p_sent")}</div>}

      <section className="card">
        <h3>{t(lang, "p_usage")}</h3>
        <div className="stats" style={{ margin: 0 }}>
          {use.map(([k, used, max]) => (
            <div key={k}><div className="hint">{t(lang, k)}</div><strong style={{ fontSize: 17, fontWeight: 500 }}>{max === null ? n(used) : tf(lang, "p_of", { a: n(used), b: n(max) })}</strong>
              {max !== null && max > 0 && <div className="progress-track" style={{ marginTop: 8, height: 5 }}><div className={`progress-fill${used / max >= 0.9 ? " warn" : ""}`} style={{ width: `${Math.min(100, (used / max) * 100)}%` }} /></div>}</div>
          ))}
        </div>
      </section>

      <div className="page-head" style={{ marginTop: 30, alignItems: "center" }}><h2>{t(lang, "p_change")}</h2><CycleToggle lang={lang} cycle={cycle} onChange={setCycle} /></div>
      <div className="plans">
        {s.plans.map((p) => {
          const current = p.code === s.chosenPlanCode;
          return (
            <article key={p.code} className={`plan${current ? " pick" : ""}`}>
              <div><h3>{p.name}</h3>{current && <span className="pill gray">{t(lang, "p_currentPlan")}</span>}</div>
              <div className="price">{p.pricing === "sliding" ? formatMoney(planCyclePaisa(planMonthlyPaisa(p, cap) ?? 0, cycle), lang) : planPrice(lang, p, cycle)} {p.pricing !== "custom" && p.pricing !== "free" && <small>{t(lang, cycle === "yearly" ? "s_perYear" : "s_perMonth")}</small>}</div>
              {p.pricing === "sliding" && (
                <label style={{ display: "grid", gap: 6 }}><span style={{ display: "flex", justifyContent: "space-between" }}><span className="hint">{t(lang, "p_capacity")}</span><strong>{n(cap)}</strong></span>
                  <input type="range" min={1000} max={50000} step={500} value={cap} onChange={(e) => setCap(slidingCapacity(Number(e.target.value)))} /></label>
              )}
              <ul>{planPoints(lang, p).map((x) => <li key={x}>{x}</li>)}</ul>
              {p.pricing === "custom" ? <a className="sc-btn big" href="/platform-support/">{t(lang, "s_contact")}</a>
                : p.pricing === "free" ? null
                : <button type="button" className={`sc-btn big${current ? " primary" : ""}`} onClick={() => setOrder({ title: p.name, totalPaisa: priceOf(p), json: { kind: "plan", planCode: p.code, cycle, ...(p.pricing === "sliding" ? { capacity: cap } : {}) } })}>{t(lang, current ? "p_renew" : "s_choose")}</button>}
            </article>
          );
        })}
      </div>

      <div className="grid-2">
        <section className="card">
          <h3>{t(lang, "p_smsTitle")}</h3>
          <form className="form" onSubmit={(e) => (e.preventDefault(), setOrder({ title: t(lang, "p_smsTitle"), totalPaisa: Number(sms) * 100, json: { kind: "sms", amountTaka: Number(sms) } }))}>
            <label>{t(lang, "p_smsAmount")}<input type="number" min={100} max={500000} step={1} required value={sms} onChange={(e) => setSms(e.target.value)} /></label>
            <div><button type="submit" className="sc-btn primary">{t(lang, "p_buy")}</button></div>
          </form>
        </section>
        {services.some((x) => x.pricePaisa > 0) && (
          <section className="card">
            <h3>{t(lang, "p_servicesTitle")}</h3>
            {services.filter((x) => x.pricePaisa > 0).map((x) => (
              <div key={x.code} className="line"><span>{readyName(x.name, lang)}<span className="hint" style={{ display: "block" }}>{formatMoney(x.pricePaisa, lang)}{x.billingCycle === "monthly" ? ` ${t(lang, "s_perMonth")}` : ""}</span></span>
                {x.active && !x.stackable ? <span className="pill green">{t(lang, "a_on")}</span> : <button type="button" className="sc-btn" onClick={() => setOrder({ title: readyName(x.name, lang), totalPaisa: x.pricePaisa, json: { kind: "service", serviceCode: x.code, quantity: 1 } })}>{t(lang, "p_buy")}</button>}</div>
            ))}
          </section>
        )}
      </div>

      <h2 style={{ margin: "30px 0 14px" }}>{t(lang, "p_history")}</h2>
      {s.payments.length === 0 ? <div className="card empty">{t(lang, "p_noHistory")}</div> : (
        <TableBox><table>
          <thead><tr><th>{t(lang, "a_colTime")}</th><th>{t(lang, "p_what")}</th><th className="num">{t(lang, "a_amount")}</th><th>{t(lang, "p_trx")}</th><th>{t(lang, "a_colState")}</th></tr></thead>
          <tbody>{s.payments.map((p) => (
            <tr key={p.id}><td>{formatDateTime(p.createdAt, lang)}</td><td>{p.description}</td><td className="num">{formatMoney(p.amountPaisa, lang)}</td><td>{methodLabel(lang, p.method)} <code>{p.trxId ?? ""}</code></td>
              <td><span className={`pill ${PAY_COLOR[p.status] ?? "gray"}`}>{payLabel(lang, p.status)}</span>{p.reviewNote && <div className="hint">{p.reviewNote}</div>}</td></tr>
          ))}</tbody>
        </table></TableBox>
      )}
      {order && <PayDialog order={order} payTo={s.payTo} packs={order.json.kind === "plan" ? planCyclePaisa(s.packsMonthlyPaisa, cycle) : 0} lang={lang} onClose={() => setOrder(null)} onSent={() => (setOrder(null), setSent(true), reload(), window.scrollTo({ top: 0 }))} />}
    </Shell>
  );
}

function PayDialog({ order, payTo, packs, lang, onClose, onSent }: { order: Order; payTo: Sub["payTo"]; packs: number; lang: Lang; onClose: () => void; onSent: () => void }) {
  const ways = ([["bkash", payTo?.bkashNumber], ["nagad", payTo?.nagadNumber], ["bank", payTo?.bankDetails]] as const).filter(([, v]) => v);
  const [method, setMethod] = useState<string>(ways[0]?.[0] ?? "");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const target = ways.find(([m]) => m === method)?.[1];
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const sender = String(f.get("sender") ?? "").trim();
    setBusy(true);
    try {
      await api("/v1/merchant/subscription/payments", { method: "POST", json: { ...order.json, method, trxId: String(f.get("trx")).trim(), ...(sender ? { senderNumber: sender } : {}) } });
      onSent();
    } catch (ex) {
      setErr(errText(lang, ex));
      setBusy(false);
    }
  }
  return (
    <Modal title={t(lang, "p_payTitle")} lang={lang} onClose={onClose}>
      <div className="line"><span>{order.title}</span><strong style={{ fontSize: 20 }}>{formatMoney(order.totalPaisa, lang)}</strong></div>
      {packs > 0 && <p className="hint" style={{ margin: 0 }}>{tf(lang, "p_packs", { p: formatMoney(packs, lang) })}</p>}
      {!ways.length ? <div className="notice" style={{ marginTop: 12 }}>{t(lang, "p_payNone")}</div> : (
        <form className="form" onSubmit={submit} style={{ marginTop: 8 }}>
          <p style={{ margin: 0, color: "var(--muted)" }}>{tf(lang, "p_payHow", { p: formatMoney(order.totalPaisa, lang) })}</p>
          <label>{t(lang, "p_method")}<select value={method} onChange={(e) => setMethod(e.target.value)}>{ways.map(([m]) => <option key={m} value={m}>{methodLabel(lang, m)}</option>)}</select></label>
          <div className="msg" style={{ maxWidth: "none", fontSize: 17, fontWeight: 500 }}>{target}</div>
          <label>{t(lang, "p_trx")}<input name="trx" required minLength={4} maxLength={40} pattern="[A-Za-z0-9\-]+" autoComplete="off" /></label>
          {method !== "bank" && <label>{t(lang, "p_sender")}<input name="sender" type="tel" required placeholder="01XXXXXXXXX" /></label>}
          {err && <div className="error" role="alert">{err}</div>}
          <div className="modal-actions"><button type="button" className="sc-btn" onClick={onClose}>{t(lang, "a_cancel")}</button><button type="submit" className="sc-btn primary" disabled={busy}>{t(lang, "p_send")}</button></div>
        </form>
      )}
    </Modal>
  );
}
