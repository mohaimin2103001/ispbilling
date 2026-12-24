"use client";
import Link from "next/link";
import { useState } from "react";
import { methodLabel, PAY_COLOR, payLabel, useAdmin } from "../../../components/AdminShell";
import { useAppShell } from "../../../components/Shell";
import { Modal } from "../../../components/ui";
import { api } from "../../../lib/api";
import { errText } from "../../../lib/errors";
import { formatDateTime, formatDisplayDate, formatMoney, formatNum } from "../../../lib/format";
import { t } from "../../../lib/i18n";
import { useApi } from "../../../lib/useApi";
import { TableBox, usePageSize, type SortState } from "../../../components/TableBox";

interface Row { id: string; tenantId: string; tenantName: string; description: string; amountPaisa: number; status: string; method: string | null; trxId: string | null; senderNumber: string | null; createdAt: string; reviewNote: string | null; reviewedBy: string | null; periodEnd: string | null }

export default function AdminPayments() {
  const { lang } = useAppShell();
  const admin = useAdmin();
  const [status, setStatus] = useState("pending");
  const [page, setPage] = useState(1);
  const [pageSize] = usePageSize();
  const [by, setBy] = useState<SortState | null>(null);
  const [open, setOpen] = useState<{ row: Row; approve: boolean } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { data, error, reload } = useApi<{ items: Row[]; total: number; pageSize: number }>(`/v1/platform/payments?${new URLSearchParams({ status, page: String(page), pageSize: String(pageSize), ...(by ? { by: by.key, dir: by.dir } : {}) })}`);
  const close = () => (setOpen(null), setErr(null));
  return (
    <>
      <div className="page-head"><h1>{t(lang, "a_payments")}</h1></div>
      <div className="tabs">{["pending", "paid", "rejected", "all"].map((s) => <button key={s} type="button" className={status === s ? "active" : ""} onClick={() => (setStatus(s), setPage(1))}>{payLabel(lang, s)}</button>)}</div>
      {error && <div className="error">{error}</div>}
      <TableBox pager={{ page, total: data?.total ?? 0, onPage: setPage }} sort={{ value: by, onSort: (s) => (setBy(s), setPage(1)) }}>
        <table>
          <thead><tr><th data-key="merchant">{t(lang, "a_colMerchant")}</th><th data-key="what">{t(lang, "p_what")}</th><th className="num" data-key="amount">{t(lang, "a_amount")}</th><th data-key="trx">{t(lang, "p_trx")}</th><th data-key="time">{t(lang, "a_colTime")}</th><th data-key="status">{t(lang, "a_colState")}</th><th /></tr></thead>
          <tbody>
            {data?.items.map((p) => (
              <tr key={p.id}>
                <td><Link href={`/admin/merchant/?id=${p.tenantId}`}>{p.tenantName}</Link></td>
                <td>{p.description}{p.periodEnd && <div className="hint">→ {formatDisplayDate(p.periodEnd, lang)}</div>}</td>
                <td className="num"><strong>{formatMoney(p.amountPaisa, lang)}</strong></td>
                <td>{methodLabel(lang, p.method)} <code>{p.trxId ?? "—"}</code>{p.senderNumber && <div className="hint">{formatNum(p.senderNumber, lang)}</div>}</td>
                <td>{formatDateTime(p.createdAt, lang)}</td>
                <td><span className={`pill ${PAY_COLOR[p.status] ?? "gray"}`}>{payLabel(lang, p.status)}</span>{(p.reviewedBy || p.reviewNote) && <div className="hint">{[p.reviewedBy, p.reviewNote].filter(Boolean).join(": ")}</div>}</td>
                <td>{p.status === "pending" && admin.abilities.includes("billing") && (
                  <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                    <button type="button" className="sc-btn" onClick={() => setOpen({ row: p, approve: false })}>{t(lang, "a_reject")}</button>
                    <button type="button" className="sc-btn primary" onClick={() => setOpen({ row: p, approve: true })}>{t(lang, "a_approve")}</button>
                  </div>)}</td>
              </tr>
            ))}
            {data?.items.length === 0 && <tr><td colSpan={7} className="empty">{t(lang, "a_nothing")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
      {open && (
        <Modal title={t(lang, open.approve ? "a_approve" : "a_reject")} lang={lang} onClose={close}>
          <dl className="kv">
            <dt>{t(lang, "a_colMerchant")}</dt><dd>{open.row.tenantName}</dd>
            <dt>{t(lang, "p_what")}</dt><dd>{open.row.description}</dd>
            <dt>{t(lang, "a_amount")}</dt><dd><strong>{formatMoney(open.row.amountPaisa, lang)}</strong></dd>
            <dt>{methodLabel(lang, open.row.method)}</dt><dd><code>{open.row.trxId}</code> {open.row.senderNumber && formatNum(open.row.senderNumber, lang)}</dd>
          </dl>
          <form className="form" style={{ marginTop: 14 }} onSubmit={async (e) => {
            e.preventDefault();
            const note = String(new FormData(e.currentTarget).get("note") ?? "").trim();
            setBusy(true);
            try {
              await api(`/v1/platform/payments/${open.row.id}/${open.approve ? "approve" : "reject"}`, { method: "POST", json: open.approve ? {} : { note } });
              close();
              reload();
            } catch (ex) {
              setErr(errText(lang, ex));
            } finally {
              setBusy(false);
            }
          }}>
            {open.approve ? <div className="notice">{t(lang, "a_approveSub")}</div> : <label>{t(lang, "a_rejectReason")}<input name="note" required minLength={3} maxLength={300} /></label>}
            {err && <div className="error" role="alert">{err}</div>}
            <div className="modal-actions"><button type="button" className="sc-btn" onClick={close}>{t(lang, "a_cancel")}</button><button type="submit" className={`sc-btn ${open.approve ? "primary" : "danger"}`} disabled={busy}>{t(lang, open.approve ? "a_approve" : "a_reject")}</button></div>
          </form>
        </Modal>
      )}
    </>
  );
}
