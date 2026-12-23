"use client";
import { planCyclePaisa, planMonthlyPaisa, slidingCapacity, vendorMonthlyBill, type BillingCycle, type PlanPricing } from "@isp/domain";
import Link from "next/link";
import { useState } from "react";
import { formatMoney, formatNum } from "../lib/format";
import { t, tf, type DictKey, type Lang } from "../lib/i18n";
import { SAAS } from "../lib/i18n-saas";
import { useApi } from "../lib/useApi";
import { Icon } from "./Icon";

export interface Plan {
  code: string;
  name: string;
  pricing: PlanPricing;
  pricePaisa: number;
  clientLimit: number | null;
  staffLimit: number | null;
  branchLimit: number | null;
  routerLimit: number | null;
  resellerLimit: number | null;
  features: string[];
}
export interface PublicPlans {
  plans: Plan[];
  signupOpen: boolean;
  trialDays: number;
  trialCapacity: number;
  support: { phone: string | null; whatsapp: string | null; email: string | null };
}

export const usePlans = () => useApi<PublicPlans>("/v1/public/plans");
export const featureName = (lang: Lang, f: string) => (`f_${f}` in SAAS ? t(lang, `f_${f}` as DictKey) : f);
const num = (n: number, lang: Lang) => formatNum(n.toLocaleString("en-IN"), lang);

/** The slider jumps in useful steps: tens for small ISPs, hundreds and thousands for large ones. */
const STEPS = [50, 100, 200, 300, 400, 500, 700, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10_000, 15_000, 20_000, 30_000, 50_000];

export function PriceCalculator({ lang, plans }: { lang: Lang; plans: Plan[] }) {
  const [i, setI] = useState(7);
  const n = STEPS[i]!;
  // The smallest plan that holds this many customers.
  const plan =
    plans.find((p) => p.pricing === "free" && p.clientLimit !== null && n <= p.clientLimit) ??
    plans.find((p) => p.pricing === "flat" && p.clientLimit !== null && n <= p.clientLimit) ??
    plans.find((p) => p.pricing === "sliding");
  const monthly = plan ? (planMonthlyPaisa(plan, n) ?? 0) : vendorMonthlyBill(n);
  return (
    <div className="calc">
      <div>
        <label htmlFor="calc-n" style={{ display: "flex", justifyContent: "space-between", fontWeight: 500, marginBottom: 10, gap: 10 }}>
          <span>{t(lang, "s_calcLabel")}</span>
          <span>{tf(lang, "s_calcClients", { n: num(n, lang) })}</span>
        </label>
        <input id="calc-n" type="range" min={0} max={STEPS.length - 1} step={1} value={i} onChange={(e) => setI(Number(e.target.value))} aria-valuetext={tf(lang, "s_calcClients", { n: num(n, lang) })} />
        <div className="scale"><span>{num(STEPS[0]!, lang)}</span><span>{num(STEPS.at(-1)!, lang)}</span></div>
      </div>
      <div aria-live="polite">
        <div className="hint">{plan?.name}</div>
        <output htmlFor="calc-n">{formatMoney(monthly, lang)}</output>
        <div className="hint" style={{ marginTop: 6 }}>{t(lang, "s_perMonth")}</div>
        {monthly > 0 && (
          <p style={{ margin: "14px 0 0", color: "var(--muted)" }}>
            {tf(lang, "s_calcEach", { p: formatMoney(Math.round(monthly / n), lang, { decimals: true }) })}<br />
            {tf(lang, "s_yearlySave", { p: formatMoney(planCyclePaisa(monthly, "yearly"), lang) })}
          </p>
        )}
      </div>
    </div>
  );
}

export function planPrice(lang: Lang, p: Plan, cycle: BillingCycle) {
  if (p.pricing === "custom") return t(lang, "s_priceTalk");
  const monthly = planMonthlyPaisa(p, p.pricing === "sliding" ? slidingCapacity(0) : null) ?? 0;
  const s = formatMoney(planCyclePaisa(monthly, cycle), lang);
  return p.pricing === "sliding" ? tf(lang, "s_from", { p: s }) : s;
}

export function CycleToggle({ lang, cycle, onChange }: { lang: Lang; cycle: BillingCycle; onChange: (c: BillingCycle) => void }) {
  return (
    <div className="lang-pill" role="group">
      <button type="button" className={cycle === "monthly" ? "active" : ""} aria-pressed={cycle === "monthly"} onClick={() => onChange("monthly")}>{t(lang, "s_monthly")}</button>
      <button type="button" className={cycle === "yearly" ? "active" : ""} aria-pressed={cycle === "yearly"} onClick={() => onChange("yearly")}>{t(lang, "s_yearly")}</button>
    </div>
  );
}

export function planPoints(lang: Lang, p: Plan): string[] {
  const n = (v: number) => num(v, lang);
  return [
    p.clientLimit === null ? t(lang, "s_limitClientsNone") : tf(lang, p.pricing === "sliding" ? "s_limitClientsFrom" : "s_limitClients", { n: n(p.clientLimit) }),
    p.staffLimit === null ? t(lang, "s_limitStaffNone") : tf(lang, "s_limitStaff", { n: n(p.staffLimit) }),
    p.routerLimit === null ? t(lang, "s_limitResellersNone") : tf(lang, "s_limitRouters", { n: n(p.routerLimit) }),
    ...(p.resellerLimit ? [tf(lang, "s_limitResellers", { n: n(p.resellerLimit) })] : []),
    t(lang, "s_allCore"),
  ];
}

export function PlanCards({ lang, data }: { lang: Lang; data: PublicPlans }) {
  const [cycle, setCycle] = useState<BillingCycle>("monthly");
  const contact = data.support.whatsapp ? `https://wa.me/${data.support.whatsapp.replace(/\D/g, "")}` : data.support.phone ? `tel:${data.support.phone}` : data.support.email ? `mailto:${data.support.email}` : "/signup/";
  return (
    <>
      <div style={{ marginBottom: 18 }}><CycleToggle lang={lang} cycle={cycle} onChange={setCycle} /></div>
      <div className="plans">
        {data.plans.map((p) => (
          <article key={p.code} className={`plan${p.pricing === "sliding" ? " pick" : ""}`}>
            <div>
              <h3>{p.name}</h3>
              <div className="hint">{`s_planFor_${p.code}` in SAAS ? t(lang, `s_planFor_${p.code}` as DictKey) : ""}</div>
            </div>
            <div className="price">
              {planPrice(lang, p, cycle)} {p.pricing !== "custom" && p.pricing !== "free" && <small>{t(lang, cycle === "yearly" ? "s_perYear" : "s_perMonth")}</small>}
            </div>
            <ul>{planPoints(lang, p).map((x) => <li key={x}><Icon name="check" size={15} />{x}</li>)}</ul>
            {p.pricing === "custom"
              ? <a className="sc-btn big" href={contact}>{t(lang, "s_contact")}</a>
              : <Link className={`sc-btn big${p.pricing === "sliding" ? " primary" : ""}`} href="/signup/">{t(lang, "s_startFree")}</Link>}
          </article>
        ))}
      </div>
    </>
  );
}

export function CompareTable({ lang, plans }: { lang: Lang; plans: Plan[] }) {
  const all = [...new Set(plans.flatMap((p) => p.features))];
  const lim = (v: number | null, from = false) => (v === null ? t(lang, "s_noLimit") : from ? `${num(v, lang)}+` : num(v, lang));
  return (
    <div className="compare">
      <table>
        <thead><tr><th />{plans.map((p) => <th key={p.code}>{p.name}</th>)}</tr></thead>
        <tbody>
          <tr><td>{t(lang, "s_customers")}</td>{plans.map((p) => <td key={p.code}>{lim(p.clientLimit, p.pricing === "sliding")}</td>)}</tr>
          <tr><td>{t(lang, "s_staff")}</td>{plans.map((p) => <td key={p.code}>{lim(p.staffLimit)}</td>)}</tr>
          <tr><td>{t(lang, "s_branches")}</td>{plans.map((p) => <td key={p.code}>{lim(p.branchLimit)}</td>)}</tr>
          <tr><td>{t(lang, "s_routers")}</td>{plans.map((p) => <td key={p.code}>{lim(p.routerLimit)}</td>)}</tr>
          <tr><td>{t(lang, "s_resellersRow")}</td>{plans.map((p) => <td key={p.code}>{lim(p.resellerLimit)}</td>)}</tr>
          {all.filter((f) => f !== "resellers").map((f) => (
            <tr key={f}>
              <td>{featureName(lang, f)}</td>
              {plans.map((p) => {
                const has = p.features.includes(f);
                return <td key={p.code} style={{ color: has ? "var(--ok)" : "var(--faint)" }}><Icon name={has ? "check" : "minus"} size={17} /><span className="sr-only">{t(lang, has ? "s_included" : "s_notIncluded")}</span></td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
