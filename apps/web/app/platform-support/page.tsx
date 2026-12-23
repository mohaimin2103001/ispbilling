"use client";
import { useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { Modal } from "../../components/ui";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDateTime } from "../../lib/format";
import { t, type DictKey } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

interface Ticket { id: string; subject: string; priority: string; status: string; updatedAt: string; messages: { id: string; fromPlatform: boolean; authorName: string; body: string; createdAt: string }[] }
const COLOR: Record<string, string> = { open: "amber", answered: "green", closed: "gray" };

export default function PlatformSupportPage() {
  const { lang, me } = useAppShell();
  const { data, error, reload } = useApi<{ items: Ticket[] }>(me?.role === "merchant" ? "/v1/merchant/platform-support" : null);
  const [id, setId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [body, setBody] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const k = data?.items.find((x) => x.id === id);
  const send = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      setBody("");
      setAdding(false);
      setErr(null);
      reload();
    } catch (e) {
      setErr(errText(lang, e));
    }
  };
  return (
    <Shell>
      <div className="page-head"><div><h1>{t(lang, "h_title")}</h1><p>{t(lang, "h_sub")}</p></div><button type="button" className="sc-btn primary" onClick={() => setAdding(true)}>{t(lang, "h_new")}</button></div>
      {error && <div className="error">{error}</div>}
      <div className="grid-2" style={{ marginTop: 0 }}>
        <section className="card" style={{ alignSelf: "start" }}>
          {data?.items.length === 0 && <div className="empty">{t(lang, "h_none")}</div>}
          {data?.items.map((x) => (
            <div key={x.id} className="line">
              <button type="button" className="link-btn" style={{ textAlign: "left", fontWeight: id === x.id ? 600 : 400 }} onClick={() => (setId(x.id), setBody(""))}>{x.subject}</button>
              <span style={{ textAlign: "right" }}><span className={`pill ${COLOR[x.status]}`}>{t(lang, `h_${x.status}` as DictKey)}</span><span className="hint" style={{ display: "block" }}>{formatDateTime(x.updatedAt, lang)}</span></span>
            </div>
          ))}
        </section>
        {k && (
          <section className="card">
            <h3>{k.subject}</h3>
            <div className="thread">{k.messages.map((m) => <div key={m.id} className={`msg${m.fromPlatform ? "" : " ours"}`}>{m.body}<div className="hint">{m.fromPlatform ? "AutoNovaQ" : m.authorName} · {formatDateTime(m.createdAt, lang)}</div></div>)}</div>
            <form className="form" style={{ maxWidth: "none" }} onSubmit={(e) => (e.preventDefault(), void send(() => api(`/v1/merchant/platform-support/${k.id}/reply`, { method: "POST", json: { body } })))}>
              <label>{t(lang, "h_reply")}<textarea rows={3} required maxLength={5000} value={body} onChange={(e) => setBody(e.target.value)} /></label>
              {err && !adding && <div className="error" role="alert">{err}</div>}
              <div className="modal-actions"><button type="submit" className="sc-btn primary">{t(lang, "h_send")}</button></div>
            </form>
          </section>
        )}
      </div>
      {adding && (
        <Modal title={t(lang, "h_new")} lang={lang} onClose={() => (setAdding(false), setErr(null))}>
          <form className="form" onSubmit={(e: FormEvent<HTMLFormElement>) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            void send(() => api("/v1/merchant/platform-support", { method: "POST", json: { subject: String(f.get("subject")), body: String(f.get("body")), priority: f.has("urgent") ? "urgent" : "normal" } }));
          }}>
            <label>{t(lang, "h_subject")}<input name="subject" required minLength={3} maxLength={150} /></label>
            <label>{t(lang, "h_body")}<textarea name="body" rows={5} required minLength={3} maxLength={5000} /></label>
            <label className="check"><input type="checkbox" name="urgent" />{t(lang, "h_urgent")}</label>
            {err && <div className="error" role="alert">{err}</div>}
            <div className="modal-actions"><button type="button" className="sc-btn" onClick={() => (setAdding(false), setErr(null))}>{t(lang, "a_cancel")}</button><button type="submit" className="sc-btn primary">{t(lang, "h_send")}</button></div>
          </form>
        </Modal>
      )}
    </Shell>
  );
}
