"use client";
import { useState } from "react";
import { TableBox } from "../../components/TableBox";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDateTime, formatMoney, formatStatusLabel } from "../../lib/format";
import { t, type Lang } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

/** Cash the staff collected and still hold, and their requests to hand it in. */
export function StaffCash({ lang, canManage }: { lang: Lang; canManage: boolean }) {
  const cash = useApi<{ items: { employeeId: string; fullName: string; givenPaisa: number; collectedPaisa: number; expensePaisa: number; depositedPaisa: number; inHandPaisa: number }[] }>("/v1/merchant/accounts/cash-balances");
  const deposits = useApi<{ items: { id: string; fullName: string; amountPaisa: number; method: string; status: string; createdAt: string }[] }>("/v1/merchant/accounts/deposits");
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const run = async (path: string, json: unknown, done: string) => {
    setErr(null);
    try {
      await api(`/v1/merchant/accounts/${path}`, { method: "POST", json });
      setMsg(done);
      cash.reload();
      deposits.reload();
    } catch (e) {
      setErr(errText(lang, e));
    }
  };
  const error = err ?? cash.error ?? deposits.error;
  return (
    <>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {error && <div className="error" style={{ marginBottom: 12 }}>{error}</div>}
      <h3>{t(lang, "employeeCashTitle")}</h3>
      <TableBox style={{ marginBottom: 22 }}>
        <table>
          <thead><tr><th>{t(lang, "fullName")}</th><th>{t(lang, "givenByMerchantCol")}</th><th>{t(lang, "collectedRechargeCol")}</th><th>{t(lang, "expenseLabel")}</th><th>{t(lang, "depositedCol")}</th><th>{t(lang, "inHandCol")}</th>{canManage && <th>{t(lang, "actionsCol")}</th>}</tr></thead>
          <tbody>
            {(cash.data?.items ?? []).map((r) => (
              <tr key={r.employeeId}>
                <td>{r.fullName}</td><td>{formatMoney(r.givenPaisa, lang)}</td><td>{formatMoney(r.collectedPaisa, lang)}</td><td>{formatMoney(r.expensePaisa, lang)}</td><td>{formatMoney(r.depositedPaisa, lang)}</td>
                <td><strong>{formatMoney(r.inHandPaisa, lang)}</strong></td>
                {canManage && <td><button type="button" className="sc-btn" disabled={r.inHandPaisa <= 0} onClick={() => void run(`cash-balances/${r.employeeId}/notify`, {}, `${r.fullName}: ${t(lang, "ac_reminded")}`)}>{t(lang, "notifyBtn")}</button></td>}
              </tr>
            ))}
          </tbody>
        </table>
      </TableBox>
      <h3>{t(lang, "depositRequestsTitle")}</h3>
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "fullName")}</th><th>{t(lang, "amountTakaLabel")}</th><th>{t(lang, "timeCol")}</th><th>{t(lang, "statusCol")}</th>{canManage && <th>{t(lang, "actionCol")}</th>}</tr></thead>
          <tbody>
            {(deposits.data?.items ?? []).map((d) => (
              <tr key={d.id}>
                <td>{d.fullName}</td><td>{formatMoney(Number(d.amountPaisa), lang)}</td><td>{formatDateTime(d.createdAt, lang)}</td>
                <td><span className={`pill ${d.status === "approved" ? "green" : d.status === "rejected" ? "red" : "amber"}`}>{formatStatusLabel(d.status, lang)}</span></td>
                {canManage && (
                  <td>{d.status === "pending" && (
                    <div style={{ display: "flex", gap: 6 }}>
                      <button type="button" className="sc-btn primary" onClick={() => void run(`deposits/${d.id}/resolve`, { decision: "approve" }, `${d.fullName}: ${formatStatusLabel("approved", lang)}`)}>{t(lang, "approveBtn")}</button>
                      <button type="button" className="sc-btn danger" onClick={() => void run(`deposits/${d.id}/resolve`, { decision: "reject" }, `${d.fullName}: ${formatStatusLabel("rejected", lang)}`)}>{t(lang, "rejectBtn")}</button>
                    </div>
                  )}</td>
                )}
              </tr>
            ))}
            {deposits.data?.items.length === 0 && <tr><td colSpan={5} style={{ color: "var(--muted)" }}>{t(lang, "noDepositRequests")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
    </>
  );
}
