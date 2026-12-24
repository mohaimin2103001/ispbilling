"use client";
import Link from "next/link";
import { useState } from "react";
import { api } from "../lib/api";
import { errText } from "../lib/errors";
import { formatDateTime, formatMoney, formatNum, formatStatusLabel } from "../lib/format";
import { t, type Lang } from "../lib/i18n";
import { useApi } from "../lib/useApi";
import { methodLabel } from "./AdminShell";
import { Modal } from "./ui";
import { TableBox } from "./TableBox";

interface Claim { id: string; provider: string; trxId: string; senderNumber: string; claimedAmountPaisa: number | string; status: string; reviewNote: string | null; createdAt: string; reviewedBy: string | null; clientId: string; clientCode: string; clientName: string; duePaisa: number | string }

/** TrxIDs customers typed on their own page. Staff check the statement; only then does money count. */
export function PortalClaims({ lang }: { lang: Lang }) {
  const [status, setStatus] = useState<"pending" | "closed">("pending");
  const { data, error, reload } = useApi<{ items: Claim[] }>(`/v1/merchant/payments/portal-claims?status=${status}`);
  const [open, setOpen] = useState<{ c: Claim; approve: boolean } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <section style={{ marginBottom: 32 }}>
      <div className="page-head" style={{ marginBottom: 12 }}><div><h2>{t(lang, "q_title")}</h2><p>{t(lang, "q_sub")}</p></div></div>
      <div className="tabs">
        <button type="button" className={status === "pending" ? "active" : ""} onClick={() => setStatus("pending")}>{t(lang, "a_pending")}</button>
        <button type="button" className={status === "closed" ? "active" : ""} onClick={() => setStatus("closed")}>{formatStatusLabel("done", lang)}</button>
      </div>
      {done && <div className="success" role="status" style={{ marginBottom: 12 }}>{done}</div>}
      {error && <div className="error">{error}</div>}
      {data?.items.length === 0 && <div className="card empty">{t(lang, "q_none")}</div>}
      {data && data.items.length > 0 && (
        <TableBox><table>
          <thead><tr><th>{t(lang, "q_client")}</th><th>{t(lang, "trxIdLabel")}</th><th className="num">{t(lang, "q_claimed")}</th><th className="num">{t(lang, "a_colDue")}</th><th>{t(lang, "a_colTime")}</th><th /></tr></thead>
          <tbody>{data.items.map((c) => (
            <tr key={c.id}>
              <td><Link href={`/clients/profile/?id=${c.clientId}`}>{c.clientName}</Link><div className="hint">{c.clientCode}</div></td>
              <td>{methodLabel(lang, c.provider)} <code>{c.trxId}</code><div className="hint">{formatNum(c.senderNumber, lang)}</div></td>
              <td className="num">{formatMoney(c.claimedAmountPaisa, lang)}</td>
              <td className="num">{formatMoney(c.duePaisa, lang)}</td>
              <td>{formatDateTime(c.createdAt, lang)}</td>
              <td>{c.status === "pending" ? (
                <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                  <button type="button" className="sc-btn" onClick={() => setOpen({ c, approve: false })}>{t(lang, "q_reject")}</button>
                  <button type="button" className="sc-btn primary" onClick={() => setOpen({ c, approve: true })}>{t(lang, "q_approve")}</button>
                </div>) : <><span className={`pill ${c.status === "rejected" ? "red" : "green"}`}>{formatStatusLabel(c.status, lang)}</span><div className="hint">{[c.reviewedBy, c.reviewNote].filter(Boolean).join(": ")}</div></>}</td>
            </tr>
          ))}</tbody>
        </table></TableBox>
      )}
      {open && (
        <Modal title={t(lang, open.approve ? "q_approve" : "q_reject")} lang={lang} onClose={() => (setOpen(null), setErr(null))}>
          <p style={{ marginTop: 0 }}>{open.c.clientName} · <code>{open.c.trxId}</code> · {t(lang, "q_claimed")}: {formatMoney(open.c.claimedAmountPaisa, lang)}</p>
          <form className="form" onSubmit={async (e) => {
            e.preventDefault();
            const v = String(new FormData(e.currentTarget).get("v") ?? "").trim();
            setBusy(true);
            try {
              await api(`/v1/merchant/payments/portal-claims/${open.c.id}/${open.approve ? "approve" : "reject"}`, { method: "POST", json: open.approve ? { amountTaka: Number(v) } : { note: v } });
              setDone(`${open.c.clientName}: ${t(lang, open.approve ? "q_done" : "q_rejected")}`);
              setOpen(null);
              setErr(null);
              reload();
            } catch (ex) {
              setErr(errText(lang, ex));
            } finally {
              setBusy(false);
            }
          }}>
            {open.approve ? <label>{t(lang, "q_arrived")}<input name="v" type="number" min={1} step="0.01" required /></label> : <label>{t(lang, "q_rejectWhy")}<input name="v" required minLength={3} maxLength={300} /></label>}
            {err && <div className="error" role="alert">{err}</div>}
            <div className="modal-actions"><button type="submit" className={`sc-btn ${open.approve ? "primary" : "danger"}`} disabled={busy}>{t(lang, open.approve ? "q_approve" : "q_reject")}</button></div>
          </form>
        </Modal>
      )}
    </section>
  );
}
