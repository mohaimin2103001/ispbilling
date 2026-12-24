"use client";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { monthName, monthReport, monthTotal, type MonthMoney } from "../../components/MonthlyMoney";
import { Shell, useAppShell } from "../../components/Shell";
import { methodText, SALE_METHODS } from "../../components/StockParts";
import { TableBox } from "../../components/TableBox";
import { downloadCsv } from "../../lib/csv";
import { formatDateTime, formatDisplayDate, formatMoney, formatNum } from "../../lib/format";
import { t, tf, type DictKey, type Lang } from "../../lib/i18n";
import { reportPeriods } from "../../lib/periods";
import { useApi } from "../../lib/useApi";

const KINDS = ["bill", "due", "advance", "reseller", "fee", "sales"] as const;
type Kind = (typeof KINDS)[number];
interface Row {
  id: string; kind: Kind; at: string; who: string | null; code: string | null; pppoe: string | null; clientId: string | null;
  what: string | null; method: string | null; fromAdvance: boolean; by: string | null; amountPaisa: number;
}
interface Unpaid { clientId: string; code: string; who: string; pppoe: string | null; packageName: string; expiresOn: string | null; billPaisa: number; paidPaisa: number; leftPaisa: number }
interface Report { month: string; current: boolean; kind: Kind | "all" | "unpaid"; kinds: Kind[]; summary: MonthMoney; items: Row[]; unpaid: Unpaid[] }

const NAME: Record<Kind | "all", DictKey> = { all: "mr_total", bill: "mr_bill", due: "mr_due", advance: "mr_advance", reseller: "mr_reseller", fee: "mr_fee", sales: "mr_sales" };
const sumOf = (m: MonthMoney, k: Kind | "all") => ({
  all: monthTotal(m), bill: m.monthlyBillCollectedPaisa, due: m.dueCollectedPaisa, advance: m.advanceCollectedPaisa,
  reseller: m.resellerCollectedPaisa, fee: m.connectionFeePaisa, sales: m.storeSalesPaisa,
}[k]);
const howPaid = (lang: Lang, r: Row) =>
  r.fromAdvance ? t(lang, "mr_fromAdvance") : !r.method ? "—" : (SALE_METHODS as readonly string[]).includes(r.method) ? methodText(lang, r.method) : r.method;

function Client({ id, name }: { id: string | null; name: string | null }) {
  return id ? <Link href={`/clients/profile/?id=${id}`}>{name}</Link> : <>{name ?? "—"}</>;
}

function MonthlyReport() {
  const { lang, me } = useAppShell();
  const router = useRouter();
  const params = useSearchParams();
  const asked = params.get("kind") ?? "all";
  const kind = (["all", "unpaid", ...KINDS] as string[]).includes(asked) ? (asked as Report["kind"]) : "all";
  const months = reportPeriods("month", lang);
  const month = months.some((p) => p.key === params.get("month")) ? params.get("month")! : months[0]!.key;
  const current = month === months[0]!.key;
  const { data: got, error } = useApi<Report>(`/v1/merchant/billing/monthly-report?kind=${kind}&month=${month}`);
  const data = got && got.kind === kind && got.month === month ? got : null; // not the numbers of the tab before
  const tab = kind === "unpaid" ? "bill" : kind;
  const head = got?.month === month ? got.summary : null;
  const go = (k: string, m = month) => router.replace(monthReport(k, m));
  const money = (n: number) => formatMoney(n, lang);

  const tiles: [DictKey, number][] = !head ? []
    : tab === "bill" && current ? [["targetLabel", head.targetPaisa], ["mr_got", head.monthlyBillCollectedPaisa], ["remainingLabel", head.remainingPaisa]]
    : tab === "due" && current ? [["totalDue", head.dueTargetPaisa], ["mr_got", head.dueCollectedPaisa], ["remainingLabel", head.openDuePaisa]]
    : tab === "reseller" && current ? [["mr_resellerAll", head.resellerTargetPaisa], ["mr_got", head.resellerCollectedPaisa], ["remainingLabel", head.resellerDuePaisa]]
    : tab === "all" ? got!.kinds.map((k): [DictKey, number] => [NAME[k], sumOf(head, k)])
    : [["mr_got", sumOf(head, tab)]];

  const showKind = kind === "all", showItem = Boolean(data?.items.some((r) => r.what));
  const showBy = kind !== "fee" && kind !== "reseller";
  const download = () => {
    if (!data) return;
    downloadCsv(`${kind}-${month}`, kind === "unpaid"
      ? [[t(lang, "codeCol"), t(lang, "nameCol"), "PPPoE", t(lang, "packageCol"), t(lang, "expireCol"), t(lang, "billCol"), t(lang, "mr_paid"), t(lang, "remainingLabel")],
        ...data.unpaid.map((r) => [r.code, r.who, r.pppoe, r.packageName, r.expiresOn, r.billPaisa / 100, r.paidPaisa / 100, r.leftPaisa / 100])]
      : [[t(lang, "dateCol"), t(lang, "typeCol"), t(lang, "codeCol"), t(lang, "nameCol"), "PPPoE", t(lang, "mr_item"), t(lang, "methodCol"), t(lang, "receivedByCol"), t(lang, "mr_amount")],
        ...data.items.map((r) => [formatDateTime(r.at, "en"), t(lang, NAME[r.kind]), r.code, r.who, r.pppoe, r.what, r.method || r.fromAdvance ? howPaid(lang, r) : "", r.by, r.amountPaisa / 100])]);
  };
  const rows = kind === "unpaid" ? data?.unpaid.length : data?.items.length;

  return (
    <Shell>
      <div className="page-head">
        <div>
          <h1>{t(lang, "mr_nav")}</h1>
          <p>{t(lang, "mr_lead")}</p>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <select aria-label={t(lang, "bt_month")} value={month} onChange={(e) => go(kind === "unpaid" ? "bill" : kind, e.target.value)}>
            {months.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
          </select>
          {me?.role === "merchant" && <button type="button" className="sc-btn" disabled={!rows} onClick={download}>{t(lang, "bt_download")}</button>}
        </div>
      </div>

      <div className="tabs">
        {(["all", ...KINDS] as const).filter((k) => k === "all" || !got || got.kinds.includes(k)).map((k) => (
          <button key={k} type="button" className={tab === k ? "active" : ""} onClick={() => go(k)}>{t(lang, NAME[k])}</button>
        ))}
      </div>
      {error && <div className="error" style={{ marginBottom: 14 }}>{error}</div>}

      {head && (
        <div className={tab === "all" ? "stats six" : "stats"}>
          {tiles.map(([label, sum]) => (
            <div key={label} className="stat"><div className="label">{t(lang, label)}</div><div className="num">{money(sum)}</div></div>
          ))}
        </div>
      )}

      {tab === "bill" && current && (
        <div className="toolbar">
          <button type="button" className={`sc-btn${kind === "bill" ? " primary" : ""}`} onClick={() => go("bill")}>{t(lang, "mr_paidList")}</button>
          <button type="button" className={`sc-btn${kind === "unpaid" ? " primary" : ""}`} onClick={() => go("unpaid")}>{t(lang, "mr_unpaidList")}</button>
        </div>
      )}
      {tab === "due" && current && <p style={{ margin: "0 0 14px" }}><Link href="/due/">{t(lang, "mr_openDue")}</Link></p>}
      {tab === "reseller" && current && me?.role === "merchant" && <p style={{ margin: "0 0 14px" }}><Link href="/due/?tab=resellers">{t(lang, "mr_openResellerDue")}</Link></p>}
      {kind === "unpaid" && <p className="hint" style={{ margin: "0 0 14px" }}>{t(lang, "mr_unpaidHint")}</p>}

      {data && kind === "unpaid" && (
        <TableBox key="unpaid">
          <table>
            <thead><tr><th>{t(lang, "codeCol")}</th><th>{t(lang, "nameCol")}</th><th>PPPoE</th><th>{t(lang, "packageCol")}</th><th>{t(lang, "expireCol")}</th><th>{t(lang, "billCol")}</th><th>{t(lang, "mr_paid")}</th><th>{t(lang, "remainingLabel")}</th></tr></thead>
            <tbody>
              {data.unpaid.map((r) => (
                <tr key={r.clientId}>
                  <td>{r.code}</td><td><Client id={r.clientId} name={r.who} /></td><td>{r.pppoe ?? "—"}</td><td>{r.packageName}</td>
                  <td>{r.expiresOn ? formatDisplayDate(r.expiresOn, lang) : "—"}</td><td>{money(r.billPaisa)}</td><td>{money(r.paidPaisa)}</td><td><strong>{money(r.leftPaisa)}</strong></td>
                </tr>
              ))}
              {!data.unpaid.length && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "mr_allPaid")}</td></tr>}
            </tbody>
          </table>
        </TableBox>
      )}
      {data && kind !== "unpaid" && (
        <>
          <p style={{ margin: "0 0 10px", fontWeight: 600 }}>{tf(lang, "mr_rows", { m: monthName(month, lang), n: formatNum(data.items.length, lang), s: money(data.items.reduce((s, r) => s + r.amountPaisa, 0)) })}</p>
          <TableBox key={kind}>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "dateCol")}</th>
                  {showKind && <th>{t(lang, "typeCol")}</th>}
                  <th>{t(lang, "nameCol")}</th>
                  {kind !== "reseller" && <th>PPPoE</th>}
                  {showItem && <th>{t(lang, "mr_item")}</th>}
                  {showBy && <th>{t(lang, "methodCol")}</th>}
                  {showBy && <th>{t(lang, "receivedByCol")}</th>}
                  <th>{t(lang, "mr_amount")}</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((r) => (
                  <tr key={`${r.kind}-${r.id}`}>
                    <td style={{ whiteSpace: "nowrap" }}>{formatDateTime(r.at, lang)}</td>
                    {showKind && <td><span className="pill gray">{t(lang, NAME[r.kind])}</span></td>}
                    <td><Client id={r.clientId} name={r.who} /></td>
                    {kind !== "reseller" && <td>{r.pppoe ?? "—"}</td>}
                    {showItem && <td>{r.what ?? "—"}</td>}
                    {showBy && <td>{howPaid(lang, r)}</td>}
                    {showBy && <td>{r.by ?? "—"}</td>}
                    <td><strong>{money(r.amountPaisa)}</strong></td>
                  </tr>
                ))}
                {!data.items.length && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "mr_none")}</td></tr>}
              </tbody>
            </table>
          </TableBox>
        </>
      )}
    </Shell>
  );
}

export default function MonthlyReportPage() {
  return <Suspense fallback={null}><MonthlyReport /></Suspense>;
}
