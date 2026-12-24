"use client";
import Link from "next/link";
import { Suspense, useEffect, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { SectionTrash } from "../../components/SectionTrash";
import { Shell, useAppShell } from "../../components/Shell";
import { BulkSms, Placeholders, SmsLength, smsMoney, SmsRoute, templateName, type SmsCost } from "../../components/SmsCompose";
import { SmsGateways } from "../../components/SmsGateways";
import { TableBox } from "../../components/TableBox";
import { Modal } from "../../components/ui";
import { api, ApiError } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDateTime, formatNum } from "../../lib/format";
import { t, tf, type DictKey, type Lang } from "../../lib/i18n";
import { SAAS } from "../../lib/i18n-saas";
import { useApi } from "../../lib/useApi";

interface Way { source: "platform" | "own"; name: string | null; ready: boolean }
interface Wallet { balancePaisa: number; ratePaisa: number; voiceRatePaisa: number; voicePulseSec: number; textSpentPaisa: number; voiceSpentPaisa: number; sms: Way; voice: Way }
interface Msg { id: string; to: string; body: string; segments: number; costPaisa: string | number; status: string; createdAt: string; source: "platform" | "own" | null; failReason: string | null; bulk: boolean }
interface Template { key: string; title: string | null; body: string; own: boolean }
interface Variable { key: string; sample: string; labelBn: string; labelEn: string }
interface VoiceConfig {
  voiceEnabled: boolean; audioMode: "system_default" | "uploaded" | "link"; audioFilename: string | null; audioMime: string | null; audioDataUrl: string | null; audioRef: string | null; audioDurationSec: number | null;
  remindBeforeExpiry: boolean; beforeDays: number; remindAfterExpiry: boolean; afterDays: number; dueVoiceEnabled: boolean; resellerVoiceEnabled: boolean;
}
interface VoiceLog { id: string; toPhone: string; recipientName: string | null; triggerType: string; audioSource: string; durationSec: number; pulses: number; costPaisa: string; status: string; createdAt: string; source: "platform" | "own" | null; failReason: string | null }
interface Quote { source: "platform" | "own"; durationSec: number; pulses: number; costPaisa: number; problem: string | null }

type Tab = "send" | "bulk" | "voice" | "templates" | "gateways";
const COLOR: Record<string, string> = { sent: "green", answered: "green", failed: "red", no_answer: "gray" };

export default function SmsPage() {
  return <Suspense><Sms /></Suspense>;
}

function Sms() {
  const { lang, me } = useAppShell();
  const owner = me?.role === "merchant";
  const can = (p: string) => owner || Boolean(me?.permissions.includes(p));
  const wanted = useSearchParams().get("tab") as Tab | null;
  const [tab, setTab] = useState<Tab>("send");
  const [note, setNote] = useState<string | null>(null);
  const wallet = useApi<Wallet>("/v1/merchant/sms/wallet/summary");
  const msgs = useApi<{ items: Msg[] }>(tab === "send" || tab === "bulk" ? "/v1/merchant/sms/messages" : null);
  const templates = useApi<{ items: Template[]; variables: Variable[] }>("/v1/merchant/sms/templates");
  const tabs: Tab[] = ["send", ...(can("sms.send") ? ["bulk" as const] : []), "voice", ...(can("sms.manage") ? ["templates" as const] : []), ...(owner ? ["gateways" as const] : [])];
  const known = tabs.join();
  useEffect(() => { if (wanted && known.split(",").includes(wanted)) setTab(wanted); }, [wanted, known]);

  // Messages leave a few seconds after they were written, so the list is looked at again while some wait.
  const waiting = msgs.data?.items.some((m) => m.source && (m.status === "queued" || m.status === "sending"));
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(() => (msgs.reload(), wallet.reload()), 5000);
    return () => clearInterval(id);
  }, [waiting, msgs.reload, wallet.reload]);

  const w = wallet.data;
  const sent = (text: string) => (setNote(text), msgs.reload(), wallet.reload());
  const cost: SmsCost | null = w && { source: w.sms.source, gatewayName: w.sms.name, ready: w.sms.ready, ratePaisa: w.sms.source === "own" ? 0 : w.ratePaisa, balancePaisa: w.balancePaisa };
  const usesOurs = w && ((w.sms.source === "platform" && w.sms.ready) || (w.voice.source === "platform" && w.voice.ready));
  return (
    <Shell>
      <div className="page-head">
        <h1>{t(lang, "smsNav")}</h1>
        <div style={{ display: "flex", gap: 8 }}>
          {can("sms.manage") && <SectionTrash section="sms" lang={lang} onRestored={templates.reload} />}
          {owner && <Link className="sc-btn primary" href="/plan/">{t(lang, "mg_recharge")}</Link>}
        </div>
      </div>
      {wallet.error && <div className="error" style={{ marginBottom: 12 }}>{wallet.error}</div>}
      {w && (
        <div className="stats">
          <div className="stat"><div className="label">{t(lang, "mg_balance")}</div><div className="num" style={usesOurs && w.balancePaisa <= 0 ? { color: "var(--red)" } : undefined}>{smsMoney(w.balancePaisa, lang)}</div></div>
          <div className="stat"><div className="label">{t(lang, "mg_perPart")}</div><div className="num">{w.sms.source === "own" ? "—" : smsMoney(w.ratePaisa, lang)}</div><div className="hint">{w.sms.source === "own" ? tf(lang, "mg_viaOwn", { n: w.sms.name ?? "" }) : t(lang, "mg_viaOurs")}</div></div>
          <div className="stat"><div className="label">{tf(lang, "mg_perPulse", { s: formatNum(w.voicePulseSec, lang) })}</div><div className="num">{w.voice.source === "own" ? "—" : smsMoney(w.voiceRatePaisa, lang)}</div><div className="hint">{w.voice.source === "own" ? tf(lang, "mg_viaOwn", { n: w.voice.name ?? "" }) : t(lang, "mg_viaOurs")}</div></div>
          <div className="stat"><div className="label">{t(lang, "textSpentCard")}</div><div className="num">{smsMoney(w.textSpentPaisa, lang)}</div></div>
          <div className="stat"><div className="label">{t(lang, "voiceSpentCard")}</div><div className="num">{smsMoney(w.voiceSpentPaisa, lang)}</div></div>
        </div>
      )}
      {usesOurs && w.balancePaisa <= 0 && <div className="banner danger" style={{ marginBottom: 14 }}>{t(lang, "mg_lowBalance")}</div>}
      <div className="tabs">{tabs.map((k) => <button key={k} type="button" className={tab === k ? "active" : ""} onClick={() => (setTab(k), setNote(null))}>{t(lang, `mg_t_${k}`)}</button>)}</div>
      {note && <div className="success" role="status" style={{ marginBottom: 12 }}>{note}</div>}

      {tab === "send" && can("sms.send") && <SendOne lang={lang} cost={cost} templates={templates.data?.items ?? []} onSent={() => sent(t(lang, "mg_queued"))} />}
      {tab === "bulk" && <div className="card" style={{ marginBottom: 16 }}><BulkSms lang={lang} onSent={sent} /></div>}
      {(tab === "send" || tab === "bulk") && msgs.data && <Messages lang={lang} items={tab === "bulk" ? msgs.data.items.filter((m) => m.bulk) : msgs.data.items} />}
      {tab === "voice" && <Voice lang={lang} canSend={can("sms.send")} canEdit={can("sms.manage")} own={w?.voice.source === "own"} onSent={sent} />}
      {tab === "templates" && templates.data && <Templates lang={lang} items={templates.data.items} variables={templates.data.variables} reload={templates.reload} />}
      {tab === "gateways" && <SmsGateways lang={lang} onChanged={wallet.reload} />}
    </Shell>
  );
}

function SendOne({ lang, cost, templates, onSent }: { lang: Lang; cost: SmsCost | null; templates: Template[]; onSent: () => void }) {
  const [to, setTo] = useState("");
  const [body, setBody] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function send(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api("/v1/merchant/sms/send", { method: "POST", json: { to: to.trim(), body: body.trim() } });
      setBody("");
      setTo("");
      onSent();
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setBusy(false);
    }
  }
  // A template with blanks for a client belongs in the client's profile; here nobody would fill them in.
  const plain = templates.filter((x) => !/\{\w+\}/.test(x.body));
  return (
    <form className="card form" style={{ maxWidth: "none", marginBottom: 16 }} onSubmit={send}>
      <div className="row">
        <label>{t(lang, "phone")}<input type="tel" required value={to} onChange={(e) => setTo(e.target.value)} placeholder="01XXXXXXXXX" /></label>
        {plain.length > 0 && (
          <label>{t(lang, "mg_t_templates")}
            <select value={plain.find((x) => x.body === body)?.key ?? ""} onChange={(e) => setBody(plain.find((x) => x.key === e.target.value)?.body ?? "")}>
              <option value="">{t(lang, "mg_own")}</option>{plain.map((x) => <option key={x.key} value={x.key}>{templateName(lang, x)}</option>)}
            </select>
          </label>
        )}
      </div>
      <label>{t(lang, "mg_text")}<textarea rows={3} required maxLength={1000} value={body} onChange={(e) => setBody(e.target.value)} /></label>
      <SmsLength lang={lang} body={body} cost={cost} />
      {cost && <SmsRoute lang={lang} cost={cost} />}
      {err && <div className="error" role="alert">{err}</div>}
      <div><button type="submit" className="sc-btn primary" disabled={busy || !cost?.ready || !body.trim()}>{t(lang, busy ? "mg_sending" : "mg_send")}</button></div>
    </form>
  );
}

/** Rows from before gateways existed were never handed to anyone, and are not shown as if they were on their way. */
function StatusCell({ lang, r }: { lang: Lang; r: { status: string; source: string | null; failReason: string | null } }) {
  if (!r.source) return <span className="pill gray" title={t(lang, "mg_oldHint")}>{t(lang, "mg_st_old")}</span>;
  return <><span className={`pill ${COLOR[r.status] ?? "amber"}`}>{`mg_st_${r.status}` in SAAS ? t(lang, `mg_st_${r.status}` as DictKey) : r.status}</span>{r.failReason && <div className="hint" style={{ maxWidth: 240, overflowWrap: "anywhere" }}>{r.failReason}</div>}</>;
}
const via = (lang: Lang, s: "platform" | "own" | null) => (s ? t(lang, s === "own" ? "mg_yours" : "mg_ours") : "—");

function Messages({ lang, items }: { lang: Lang; items: Msg[] }) {
  return (
    <TableBox>
      <table>
        <thead><tr><th>{t(lang, "dateCol")}</th><th>{t(lang, "numberCol")}</th><th>{t(lang, "mg_text")}</th><th className="num">{t(lang, "segmentCol")}</th><th className="num">{t(lang, "costLabel")}</th><th>{t(lang, "mg_gateway")}</th><th>{t(lang, "statusCol")}</th></tr></thead>
        <tbody>
          {items.map((m) => (
            <tr key={m.id}>
              <td style={{ whiteSpace: "nowrap" }}>{formatDateTime(m.createdAt, lang)}</td><td>{formatNum(m.to, lang)}</td><td style={{ maxWidth: 420 }}>{m.body}</td>
              <td className="num">{formatNum(m.segments, lang)}</td><td className="num">{smsMoney(Number(m.costPaisa), lang)}</td><td>{via(lang, m.source)}</td><td><StatusCell lang={lang} r={m} /></td>
            </tr>
          ))}
          {!items.length && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
        </tbody>
      </table>
    </TableBox>
  );
}

function Templates({ lang, items, variables, reload }: { lang: Lang; items: Template[]; variables: Variable[]; reload: () => void }) {
  const [open, setOpen] = useState<Template | "new" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  return (
    <>
      {err && <div className="error" role="alert" style={{ marginBottom: 12 }}>{err}</div>}
      <div style={{ marginBottom: 12 }}><button type="button" className="sc-btn primary" onClick={() => setOpen("new")}>{t(lang, "mg_newTpl")}</button></div>
      <div className="grid-2" style={{ marginTop: 0 }}>
        {items.map((x) => (
          <section key={x.key} className="card" style={{ display: "grid", gap: 10, alignContent: "space-between" }}>
            <div><strong>{templateName(lang, x)}</strong><p style={{ margin: "6px 0 0", whiteSpace: "pre-wrap" }}>{x.body}</p></div>
            <div style={{ display: "flex", gap: 6 }}>
              <button type="button" className="sc-btn" onClick={() => setOpen(x)}>{t(lang, "editBtn")}</button>
              {x.own && <button type="button" className="sc-btn danger" onClick={() => window.confirm(tf(lang, "mg_tplDelAsk", { n: templateName(lang, x) })) && void api(`/v1/merchant/sms/templates/${x.key}`, { method: "DELETE" }).then(() => (setErr(null), reload())).catch((e) => setErr(errText(lang, e)))}>{t(lang, "deleteBtn")}</button>}
            </div>
          </section>
        ))}
      </div>
      {open && <TemplateForm lang={lang} x={open === "new" ? null : open} variables={variables} onClose={() => setOpen(null)} onSaved={() => (setOpen(null), reload())} />}
    </>
  );
}

function TemplateForm({ lang, x, variables, onClose, onSaved }: { lang: Lang; x: Template | null; variables: Variable[]; onClose: () => void; onSaved: () => void }) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState(x?.body ?? "");
  const [err, setErr] = useState<string | null>(null);
  const example = body.replace(/\{(\w+)\}/g, (all, k: string) => variables.find((v) => v.key === k)?.sample ?? all);
  async function save(e: FormEvent) {
    e.preventDefault();
    try {
      await (x ? api(`/v1/merchant/sms/templates/${x.key}`, { method: "PUT", json: { body: body.trim() } }) : api("/v1/merchant/sms/templates", { method: "POST", json: { title: title.trim(), body: body.trim() } }));
      onSaved();
    } catch (ex) {
      setErr(errText(lang, ex));
    }
  }
  return (
    <Modal title={x ? templateName(lang, x) : t(lang, "mg_newTpl")} lang={lang} wide onClose={onClose}>
      <form className="form" style={{ maxWidth: "none" }} onSubmit={save}>
        {!x && <label>{t(lang, "mg_tplTitle")}<input required minLength={2} maxLength={60} value={title} onChange={(e) => setTitle(e.target.value)} /></label>}
        <label>{t(lang, "mg_text")}<textarea rows={4} required maxLength={1000} value={body} onChange={(e) => setBody(e.target.value)} /></label>
        <Placeholders lang={lang} items={variables} onPick={(k) => setBody((b) => `${b}${b && !b.endsWith(" ") ? " " : ""}{${k}}`)} />
        {body.trim() && <div><span className="hint">{t(lang, "mg_example")}</span><div style={{ whiteSpace: "pre-wrap" }}>{example}</div><SmsLength lang={lang} body={example} /></div>}
        {err && <div className="error" role="alert">{err}</div>}
        <div className="modal-actions" style={{ marginTop: 0 }}><button type="button" className="sc-btn" onClick={onClose}>{t(lang, "a_cancel")}</button><button type="submit" className="sc-btn primary">{t(lang, "a_save")}</button></div>
      </form>
    </Modal>
  );
}

function Voice({ lang, canSend, canEdit, own, onSent }: { lang: Lang; canSend: boolean; canEdit: boolean; own: boolean; onSent: (text: string) => void }) {
  const cfg = useApi<VoiceConfig>("/v1/merchant/sms/voice/config");
  const quote = useApi<Quote>("/v1/merchant/sms/voice/quote");
  const logs = useApi<{ items: VoiceLog[] }>("/v1/merchant/sms/voice/logs");
  const [f, setF] = useState<VoiceConfig | null>(null);
  const [to, setTo] = useState("");
  const [name, setName] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // There is no recording of ours to fall back on: without a file or a link nothing can be played.
  useEffect(() => { if (cfg.data) setF({ ...cfg.data, audioMode: cfg.data.audioMode === "link" ? "link" : "uploaded" }); }, [cfg.data]);
  const waiting = logs.data?.items.some((m) => m.source && (m.status === "queued" || m.status === "sending"));
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(logs.reload, 5000);
    return () => clearInterval(id);
  }, [waiting, logs.reload]);
  const run = async (fn: () => Promise<string | null>) => {
    setBusy(true);
    setMsg(null);
    try {
      const text = await fn();
      if (text) setMsg({ ok: true, text });
    } catch (e) {
      setMsg({ ok: false, text: errText(lang, e) });
    } finally {
      setBusy(false);
    }
  };
  if (!f) return cfg.error ? <div className="error">{cfg.error}</div> : null;
  const q = quote.data;
  const price = q ? (q.source === "own" ? t(lang, "mg_free") : smsMoney(q.costPaisa, lang)) : "—";
  const set = (p: Partial<VoiceConfig>) => setF({ ...f, ...p });
  const pick = (file: File | undefined) => {
    if (!file) return;
    if (file.size > 1_000_000) return setMsg({ ok: false, text: t(lang, "vo_big") });
    const r = new FileReader();
    r.onload = () => set({ audioMode: "uploaded", audioFilename: file.name, audioMime: file.type || null, audioDataUrl: String(r.result) });
    r.readAsDataURL(file);
  };
  const days = (key: "beforeDays" | "afterDays") => <select aria-label={t(lang, "voiceDaysLabel")} value={f[key]} onChange={(e) => set({ [key]: Number(e.target.value) })} style={{ width: "auto" }}>{[1, 2, 3, 4, 5, 6, 7].map((d) => <option key={d} value={d}>{formatNum(d, lang)}</option>)}</select>;
  const tick = (key: "voiceEnabled" | "remindBeforeExpiry" | "remindAfterExpiry" | "dueVoiceEnabled" | "resellerVoiceEnabled", label: DictKey) => <label className="check"><input type="checkbox" checked={f[key]} onChange={(e) => set({ [key]: e.target.checked })} />{t(lang, label)}</label>;
  return (
    <>
      <p className="hint" style={{ marginTop: 0 }}>{t(lang, "vo_lead")}</p>
      {msg && <div className={msg.ok ? "success" : "error"} role={msg.ok ? "status" : "alert"} style={{ marginBottom: 12 }}>{msg.text}</div>}
      <div className="grid-2" style={{ marginTop: 0, marginBottom: 16 }}>
        <form className="card form" style={{ maxWidth: "none", alignContent: "start" }} onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const { audioDurationSec: _, ...json } = f;
            await api("/v1/merchant/sms/voice/config", { method: "PUT", json });
            cfg.reload();
            quote.reload();
            return t(lang, "a_saved");
          });
        }}>
          <fieldset disabled={!canEdit} style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 13, minWidth: 0 }}>
            {tick("voiceEnabled", "vo_on")}
            <label>{t(lang, "vo_audio")}<select value={f.audioMode} onChange={(e) => set({ audioMode: e.target.value as VoiceConfig["audioMode"] })}><option value="uploaded">{t(lang, "vo_file")}</option><option value="link">{t(lang, "vo_link")}</option></select></label>
            {f.audioMode === "link" ? (
              <label>{t(lang, "vo_link")}<input maxLength={300} value={f.audioRef ?? ""} onChange={(e) => set({ audioRef: e.target.value })} spellCheck={false} />{!own && <span className="hint">{t(lang, "vo_linkOnly")}</span>}</label>
            ) : (
              <>
                <label>{t(lang, "vo_upload")}<input type="file" accept=".wav,.mp3,audio/wav,audio/mpeg" onChange={(e) => pick(e.target.files?.[0])} /></label>
                {f.audioDataUrl ? <div><span className="hint">{f.audioFilename}{f.audioDataUrl === cfg.data?.audioDataUrl && f.audioDurationSec ? ` · ${tf(lang, "vo_sec", { n: formatNum(f.audioDurationSec, lang) })}` : ""}</span><audio controls src={f.audioDataUrl} style={{ width: "100%" }} /></div> : <span className="hint">{t(lang, "vo_none")}</span>}
              </>
            )}
            <div className="line">{tick("remindBeforeExpiry", "voiceBeforeExpLabel")}{days("beforeDays")}</div>
            <div className="line">{tick("remindAfterExpiry", "voiceAfterExpLabel")}{days("afterDays")}</div>
            {tick("dueVoiceEnabled", "voiceDueToggleLabel")}
            {tick("resellerVoiceEnabled", "voiceResellerToggleLabel")}
            {canEdit && <div><button type="submit" className="sc-btn primary" disabled={busy}>{t(lang, "a_save")}</button></div>}
          </fieldset>
        </form>
        {canSend && (
          <form className="card form" style={{ maxWidth: "none", alignContent: "start" }} onSubmit={(e) => {
            e.preventDefault();
            if (!window.confirm(tf(lang, "vo_sendAsk", { n: formatNum(to, lang), p: price }))) return;
            void run(async () => {
              await api("/v1/merchant/sms/voice/send", { method: "POST", json: { to: to.trim(), ...(name.trim() ? { recipientName: name.trim() } : {}), triggerType: "manual" } });
              setTo("");
              setName("");
              logs.reload();
              onSent(t(lang, "mg_queued"));
              return null;
            });
          }}>
            <h3 style={{ margin: 0 }}>{t(lang, "vo_send")}</h3>
            {q?.problem ? <div className="notice">{t(lang, `e_${q.problem}` as DictKey)}</div> : q && q.durationSec > 0 && <span className="hint">{tf(lang, "vo_cost", { s: formatNum(q.durationSec, lang), p: formatNum(q.pulses, lang), c: price })}</span>}
            <label>{t(lang, "phone")}<input type="tel" required value={to} onChange={(e) => setTo(e.target.value)} placeholder="01XXXXXXXXX" /></label>
            <label>{t(lang, "nameCol")}<input maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></label>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button type="submit" className="sc-btn primary" disabled={busy || !q || Boolean(q.problem)}>{t(lang, "sendBtn")}</button>
              <button type="button" className="sc-btn" disabled={busy || !q || Boolean(q.problem)} onClick={() => window.confirm(tf(lang, "vo_runAsk", { p: price })) && void run(async () => {
                const r = await api<{ sent: number; stoppedReason: string | null; stoppedCode: string | null }>("/v1/merchant/sms/voice/run-reminders", { method: "POST" });
                logs.reload();
                onSent(tf(lang, "vo_ran", { n: formatNum(r.sent, lang) }));
                if (r.stoppedReason) throw new ApiError(422, r.stoppedReason, r.stoppedCode ?? undefined);
                return null;
              })}>{t(lang, "voiceRunRemindersBtn")}</button>
            </div>
          </form>
        )}
      </div>
      {logs.data && (
        <TableBox>
          <table>
            <thead><tr><th>{t(lang, "dateCol")}</th><th>{t(lang, "numberCol")}</th><th>{t(lang, "nameCol")}</th><th>{t(lang, "voiceTriggerCol")}</th><th>{t(lang, "vo_audio")}</th><th className="num">{t(lang, "vo_length")}</th><th className="num">{t(lang, "costLabel")}</th><th>{t(lang, "mg_gateway")}</th><th>{t(lang, "statusCol")}</th></tr></thead>
            <tbody>
              {logs.data.items.map((v) => (
                <tr key={v.id}>
                  <td style={{ whiteSpace: "nowrap" }}>{formatDateTime(v.createdAt, lang)}</td><td>{formatNum(v.toPhone, lang)}</td><td>{v.recipientName ?? "—"}</td>
                  <td>{`vo_t_${v.triggerType}` in SAAS ? t(lang, `vo_t_${v.triggerType}` as DictKey) : v.triggerType}</td><td>{v.audioSource || "—"}</td>
                  <td className="num">{v.source && v.durationSec ? tf(lang, "vo_sec", { n: formatNum(v.durationSec, lang) }) : "—"}</td><td className="num">{smsMoney(Number(v.costPaisa), lang)}</td><td>{via(lang, v.source)}</td><td><StatusCell lang={lang} r={v} /></td>
                </tr>
              ))}
              {!logs.data.items.length && <tr><td colSpan={9} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
            </tbody>
          </table>
        </TableBox>
      )}
    </>
  );
}
