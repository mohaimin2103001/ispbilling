"use client";
import Link from "next/link";
import type { ReactNode } from "react";
import { formatMoney, formatNum, formatPercent } from "../lib/format";
import { t, tf, type DictKey, type Lang } from "../lib/i18n";
import { reportPeriods } from "../lib/periods";

export interface MonthMoney {
  month: string;
  billableClients: number;
  targetPaisa: number;
  achievedPaisa: number;
  monthlyBillCollectedPaisa: number;
  remainingPaisa: number;
  percent: number;
  dueCollectedPaisa: number;
  openDuePaisa: number;
  dueTargetPaisa: number;
  duePercent: number;
  advanceCollectedPaisa: number;
  connectionFeePaisa: number;
  storeSalesPaisa: number;
  resellerCollectedPaisa: number;
  resellerDuePaisa: number;
  resellerTargetPaisa: number;
  resellerPercent: number;
}

export const monthTotal = (m: MonthMoney) => m.achievedPaisa + m.resellerCollectedPaisa + m.connectionFeePaisa + m.storeSalesPaisa;
export const monthName = (key: string, lang: Lang) => reportPeriods("month", lang).find((p) => p.key === key)?.label ?? formatNum(key, lang);
export const monthReport = (kind: string, month?: string) => `/monthly-report/?kind=${kind}${month ? `&month=${month}` : ""}`;

/** A link when this person may open the report, plain text otherwise. */
function Go({ href, className, children, label }: { href: string | null; className?: string; children: ReactNode; label?: string }) {
  return href ? <Link href={href} className={className} aria-label={label}>{children}</Link> : <span className={className}>{children}</span>;
}

/** The dashboard's month: three boxes with a target, four without. Each number opens the report behind it. */
export function MonthlyMoney({ m, lang, can, isReseller }: { m: MonthMoney; lang: Lang; can: (perm: string) => boolean; isReseller: boolean }) {
  const open = can("billing.view");
  const to = (kind: string) => (open ? monthReport(kind) : null);
  const money = (n: number) => formatMoney(n, lang);

  const targets: { key: string; name: DictKey; got: number; pct: number; color: string; href: string | null; whole: [DictKey, number, string | null]; left: [DictKey, number, string | null] }[] = [
    { key: "bill", name: "mr_bill", got: m.monthlyBillCollectedPaisa, pct: m.percent, color: "var(--ok)", href: to("bill"), whole: ["targetLabel", m.targetPaisa, to("unpaid")], left: ["remainingLabel", m.remainingPaisa, to("unpaid")] },
    { key: "due", name: "mr_due", got: m.dueCollectedPaisa, pct: m.duePercent, color: "var(--chart-3)", href: to("due"), whole: ["totalDue", m.dueTargetPaisa, open ? "/due/" : null], left: ["remainingLabel", m.openDuePaisa, open ? "/due/" : null] },
    {
      key: "reseller", name: "mr_reseller", got: m.resellerCollectedPaisa, pct: m.resellerPercent, color: "var(--chart-5)", href: can("resellers.view") ? to("reseller") : null,
      whole: ["mr_resellerAll", m.resellerTargetPaisa, open && !isReseller && can("resellers.view") ? "/due/?tab=resellers" : null],
      left: ["remainingLabel", m.resellerDuePaisa, open && !isReseller && can("resellers.view") ? "/due/?tab=resellers" : null],
    },
  ];
  const plain: { key: string; name: DictKey; hint: DictKey; sum: number; href: string | null }[] = [
    { key: "advance", name: "mr_advance", hint: "mr_advanceHint", sum: m.advanceCollectedPaisa, href: to("advance") },
    { key: "fee", name: "mr_fee", hint: "mr_feeHint", sum: m.connectionFeePaisa, href: to("fee") },
    ...(isReseller ? [] : [{ key: "sales", name: "mr_sales" as const, hint: "mr_salesHint" as const, sum: m.storeSalesPaisa, href: can("inventory.view") ? to("sales") : null }]),
    { key: "all", name: "mr_total", hint: "mr_totalHint", sum: monthTotal(m), href: to("all") },
  ];

  return (
    <section className="mm" aria-label={t(lang, "mr_title")}>
      <header className="mm-head">
        <h3>{t(lang, "mr_title")}</h3>
        <span>{monthName(m.month, lang)} · {tf(lang, "mr_clients", { n: formatNum(m.billableClients, lang) })}</span>
      </header>
      <div className="mm-targets">
        {targets.map((b) => (
          <div key={b.key} className={`mm-box${b.href ? " go" : ""}`}>
            <div className="mm-name">
              <Go href={b.href} className="mm-main">{t(lang, b.name)}</Go>
              <b style={{ color: b.color }}>{formatPercent(b.pct, lang)}</b>
            </div>
            <div className="mm-sum">{money(b.got)}</div>
            <div className="mm-bar" role="progressbar" aria-valuenow={b.pct} aria-valuemin={0} aria-valuemax={100} aria-label={t(lang, b.name)}>
              <i style={{ width: `${b.pct}%`, background: b.color }} />
            </div>
            <div className="mm-foot">
              {[b.whole, b.left].map(([label, sum, href], i) => (
                <Go key={i} href={href} className="mm-side">{t(lang, label)} <strong>{money(sum)}</strong></Go>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="mm-plain">
        {plain.map((b) => (
          <div key={b.key} className={`mm-box${b.href ? " go" : ""}${b.key === "all" ? " total" : ""}`}>
            <div className="mm-name"><Go href={b.href} className="mm-main">{t(lang, b.name)}</Go></div>
            <div className="mm-sum">{money(b.sum)}</div>
            <div className="mm-hint">{t(lang, b.hint)}</div>
          </div>
        ))}
      </div>
    </section>
  );
}
