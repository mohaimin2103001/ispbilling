"use client";
import Link from "next/link";
import { useState } from "react";
import { useAdmin } from "../../../components/AdminShell";
import { useAppShell } from "../../../components/Shell";
import { api } from "../../../lib/api";
import { errText } from "../../../lib/errors";
import { formatDateTime } from "../../../lib/format";
import { t, type DictKey } from "../../../lib/i18n";
import { useApi } from "../../../lib/useApi";

interface Ticket { id: string; subject: string; priority: string; status: string; updatedAt: string; tenantId: string; tenantName: string }
interface Full extends Ticket { messages: { id: string; fromPlatform: boolean; authorName: string; body: string; createdAt: string }[] }

export default function AdminSupport() {
  const { lang } = useAppShell();
  const canReply = useAdmin().abilities.includes("support");
  const [status, setStatus] = useState("open");
  const [id, setId] = useState<string | null>(null);
  const [body, setBody] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const list = useApi<{ items: Ticket[] }>(`/v1/platform/tickets?status=${status}`);
  const one = useApi<Full>(id ? `/v1/platform/tickets/${id}` : null);
  const k = one.data?.id === id ? one.data : null;
  const reply = async (close: boolean) => {
    try {
      await api(`/v1/platform/tickets/${id}/reply`, { method: "POST", json: { body, close } });
      setBody("");
      setErr(null);
      one.reload();
      list.reload();
    } catch (e) {
      setErr(errText(lang, e));
    }
  };
  return (
    <>
      <div className="page-head"><h1>{t(lang, "a_support")}</h1></div>
      <div className="tabs">{["open", "answered", "closed", "all"].map((s) => <button key={s} type="button" className={status === s ? "active" : ""} onClick={() => setStatus(s)}>{t(lang, (s === "all" ? "a_all" : `h_${s}`) as DictKey)}</button>)}</div>
      {list.error && <div className="error">{list.error}</div>}
      <div className="grid-2" style={{ marginTop: 0 }}>
        <section className="card" style={{ alignSelf: "start" }}>
          {list.data?.items.length === 0 && <div className="empty">{t(lang, "a_nothing")}</div>}
          {list.data?.items.map((x) => (
            <div key={x.id} className="line">
              <button type="button" className="link-btn" style={{ textAlign: "left", fontWeight: id === x.id ? 600 : 400 }} onClick={() => (setId(x.id), setBody(""))}>{x.subject}</button>
              <span className="hint" style={{ textAlign: "right" }}>{x.priority === "urgent" && <span className="pill red">{t(lang, "h_urgent").split(":")[0]}</span>} {x.tenantName}<br />{formatDateTime(x.updatedAt, lang)}</span>
            </div>
          ))}
        </section>
        {k && (
          <section className="card">
            <h3>{k.subject}</h3>
            <p className="hint" style={{ marginTop: -6 }}><Link href={`/admin/merchant/?id=${k.tenantId}`}>{k.tenantName}</Link> · {t(lang, `h_${k.status}` as DictKey)}</p>
            <div className="thread">{k.messages.map((m) => <div key={m.id} className={`msg${m.fromPlatform ? " ours" : ""}`}>{m.body}<div className="hint">{m.authorName} · {formatDateTime(m.createdAt, lang)}</div></div>)}</div>
            {canReply && (
              <form className="form" style={{ maxWidth: "none" }} onSubmit={(e) => (e.preventDefault(), void reply(false))}>
                <label>{t(lang, "h_reply")}<textarea rows={4} required maxLength={5000} value={body} onChange={(e) => setBody(e.target.value)} /></label>
                {err && <div className="error" role="alert">{err}</div>}
                <div className="modal-actions"><button type="button" className="sc-btn" disabled={!body.trim()} onClick={() => void reply(true)}>{t(lang, "a_replyClose")}</button><button type="submit" className="sc-btn primary" disabled={!body.trim()}>{t(lang, "h_send")}</button></div>
              </form>
            )}
          </section>
        )}
      </div>
    </>
  );
}
