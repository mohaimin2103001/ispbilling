"use client";
import { useState } from "react";
import { PortalClaims } from "../../components/PortalClaims";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatHoldReason, formatMoney, formatNum } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";
import { TableBox } from "../../components/TableBox";

interface Transfer { id: string; provider: string; trxId: string; senderMsisdn: string | null; reference: string | null; amountPaisa: string | number; holdReasonKey?: string | null; createdAt: string }
interface Client { id: string; code: string; name: string; pppoeUsername: string }

export default function UnmatchedPage() {
  const { lang } = useAppShell();
  const { data, error, reload } = useApi<{ items: Transfer[] }>("/v1/merchant/payments/unmatched");
  const [pick, setPick] = useState<Record<string, string>>({});
  const [q, setQ] = useState("");
  const results = useApi<{ items: Client[] }>(q.length >= 3 ? `/v1/merchant/clients?q=${encodeURIComponent(q)}` : null);
  const [msg, setMsg] = useState<string | null>(null);

  async function assign(tItem: Transfer) {
    const clientId = pick[tItem.id];
    if (!clientId) return;
    try {
      await api(`/v1/merchant/payments/unmatched/${tItem.id}/assign`, { method: "POST", json: { clientId } });
      setMsg(t(lang, "assignedToClientMsg"));
      reload();
    } catch (e) {
      setMsg(`${t(lang, "failedLabel")}: ${errText(lang, e)}`);
    }
  }

  return (
    <Shell>
      <PortalClaims lang={lang} />
      <div className="page-head" style={{ marginBottom: 12 }}><div><h2>{t(lang, "unmatchedPaymentsNav")}</h2><p>{t(lang, "unmatchedHint")}</p></div></div>
      <div className="toolbar"><input type="search" placeholder={t(lang, "clientSearchPlaceholder")} value={q} onChange={(e) => setQ(e.target.value)} /></div>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {error && <div className="error">{error}</div>}
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "providerCol")}</th><th>{t(lang, "trxIdLabel")}</th><th>{t(lang, "senderCol")}</th><th>{t(lang, "referenceCol")}</th><th>{t(lang, "amountTakaLabel")}</th><th>{t(lang, "selectClientLabel")}</th><th /></tr></thead>
          <tbody>
            {(data?.items ?? []).map((tItem) => (
              <tr key={tItem.id}>
                <td>{tItem.provider}</td><td>{tItem.trxId}</td><td>{tItem.senderMsisdn ? formatNum(tItem.senderMsisdn, lang) : "—"}</td><td>{tItem.reference ?? "—"}</td>
                <td>
                  {formatMoney(Number(tItem.amountPaisa), lang)}
                  <div style={{ fontSize: 12, color: "var(--muted)" }}>{formatHoldReason(tItem.holdReasonKey, lang)}</div>
                </td>
                <td>
                  <select value={pick[tItem.id] ?? ""} onChange={(e) => setPick({ ...pick, [tItem.id]: e.target.value })}>
                    <option value="">{t(lang, "selectShort")}</option>
                    {(results.data?.items ?? []).map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name} · {c.pppoeUsername}</option>)}
                  </select>
                </td>
                <td><button className="sc-btn primary" disabled={!pick[tItem.id]} onClick={() => assign(tItem)}>{t(lang, "assignBtn")}</button></td>
              </tr>
            ))}
            {data && data.items.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "allMatchedMsg")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
    </Shell>
  );
}
