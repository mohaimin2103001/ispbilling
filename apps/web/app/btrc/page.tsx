"use client";
import Link from "next/link";
import { useMemo, useState } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { TableBox } from "../../components/TableBox";
import { downloadCsv } from "../../lib/csv";
import { formatDisplayDate, formatNum } from "../../lib/format";
import { t, tf } from "../../lib/i18n";
import { reportPeriods, type PeriodKind } from "../../lib/periods";
import { useApi } from "../../lib/useApi";

interface Report {
  columns: string[];
  items: Record<string, string | null>[];
}

export default function BtrcReportPage() {
  const { lang, me } = useAppShell();
  const [status, setStatus] = useState<"active" | "all">("active");
  const [clientType, setClientType] = useState<"Home" | "Corporate" | "none">("Home");
  const [kind, setKind] = useState<PeriodKind>("quarter");
  const [at, setAt] = useState(0);
  const periods = useMemo(() => reportPeriods(kind, lang), [kind, lang]);
  const period = periods[at];
  const allowed = me?.role === "merchant";
  const { data, error } = useApi<Report>(allowed ? `/v1/merchant/clients/btrc-report?status=${status}&clientType=${clientType}${period ? `&to=${period.to}` : ""}` : null);

  const noDate = data?.items.filter((r) => !r.activation_date).length ?? 0;

  const download = () => {
    if (data) downloadCsv(`btrc-report-${period?.key ?? "all"}`, [data.columns, ...data.items.map((r) => data.columns.map((c) => r[c]))]);
  };

  return (
    <Shell>
      <div className="page-head">
        <div>
          <h1>{t(lang, "bt_nav")}</h1>
          <p>{t(lang, "bt_lead")}</p>
        </div>
      </div>
      {me && !allowed ? <div className="error">{t(lang, "bt_onlyMerchant")}</div> : (
        <>
          <form className="form" style={{ maxWidth: "100%" }} onSubmit={(e) => { e.preventDefault(); download(); }}>
            <div className="row" style={{ alignItems: "end" }}>
              <label>{t(lang, "bt_status")}
                <select value={status} onChange={(e) => setStatus(e.target.value as "active" | "all")}>
                  <option value="active">{t(lang, "bt_active")}</option>
                  <option value="all">{t(lang, "bt_all")}</option>
                </select>
              </label>
              <label>client_type
                <select value={clientType} onChange={(e) => setClientType(e.target.value as typeof clientType)}>
                  <option value="Home">Home</option>
                  <option value="Corporate">Corporate</option>
                  <option value="none">{t(lang, "bt_empty")}</option>
                </select>
              </label>
              <label>{t(lang, "bt_period")}
                <select value={kind} onChange={(e) => { setKind(e.target.value as PeriodKind); setAt(0); }}>
                  <option value="quarter">{t(lang, "bt_quarter")}</option>
                  <option value="month">{t(lang, "bt_month")}</option>
                  <option value="all">{t(lang, "bt_today")}</option>
                </select>
              </label>
              {periods.length > 0 && (
                <label>{t(lang, kind === "month" ? "bt_month" : "bt_quarter")}
                  <select value={at} onChange={(e) => setAt(Number(e.target.value))}>
                    {periods.map((p, i) => <option key={p.key} value={i}>{p.label}</option>)}
                  </select>
                </label>
              )}
              <button type="submit" className="sc-btn primary" style={{ justifySelf: "start" }} disabled={!data?.items.length}>{t(lang, "bt_download")}</button>
            </div>
          </form>
          {error && <div className="error" style={{ marginTop: 14 }}>{error}</div>}
          {data && (
            <>
              <p style={{ margin: "18px 0 4px", fontWeight: 600 }}>
                {period
                  ? tf(lang, "bt_count", { n: formatNum(data.items.length, lang), d: formatDisplayDate(period.to, lang) })
                  : tf(lang, "bt_countAll", { n: formatNum(data.items.length, lang) })}
              </p>
              <p className="hint" style={{ margin: "0 0 14px", maxWidth: "90ch" }}>{t(lang, "bt_missing")}</p>
              {noDate > 0 && <div className="notice" style={{ marginBottom: 14 }}>{tf(lang, "bt_noDate", { n: formatNum(noDate, lang) })} <Link href="/clients/">{t(lang, "bt_openClients")}</Link></div>}
              <TableBox>
                <table>
                  <thead><tr>{data.columns.map((c) => <th key={c} className="mono">{c}</th>)}</tr></thead>
                  <tbody>
                    {data.items.map((r, i) => (
                      <tr key={`${r.client_username}-${i}`}>{data.columns.map((c) => <td key={c}>{r[c] ?? "—"}</td>)}</tr>
                    ))}
                    {!data.items.length && <tr><td colSpan={data.columns.length} style={{ color: "var(--muted)" }}>{t(lang, "bt_none")}</td></tr>}
                  </tbody>
                </table>
              </TableBox>
            </>
          )}
        </>
      )}
    </Shell>
  );
}
