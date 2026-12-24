"use client";
import { useEffect, useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { errText } from "../lib/errors";
import { formatDateTime } from "../lib/format";
import { t, tf, type DictKey, type Lang } from "../lib/i18n";
import { useApi } from "../lib/useApi";
import { GatewayFields, gatewayDraft, gatewayPayload, type GatewayDraft } from "./GatewayForm";
import { Icon } from "./Icon";
import { CopyBox } from "./ui";

const WAYS = [["asterisk_ami", "ami", 5038], ["freepbx", "freepbx", 5038], ["asterisk_ari", "ari", 8088], ["http_api", "http", 443]] as const;
type Provider = (typeof WAYS)[number][0] | "generic";
const FIELDS = ["callId", "direction", "caller", "receiver", "extension", "status", "duration", "recording"] as const;
const STATUSES = ["ringing", "answered", "busy", "no_answer", "missed", "completed", "failed"] as const;
/** Names only, to save typing. None of them publishes an API guide, and the screen says so. */
const COMPANIES = ["Agni Systems", "AKNET", "Amber IT", "ICC Communication", "Link3", "MetroNet"];

interface Settings {
  id: string | null; provider: Provider; company: string; host: string; port: number; username: string; dialContext: string; defaultTrunk: string; enabled: boolean;
  status: "connected" | "disconnected" | "error"; hasSecret: boolean; hasCallApi: boolean; callApiHost: string;
  fieldMap: Record<string, string>; statusMap: Record<string, string>; lastEventAt: string | null; lastEventOk: boolean | null; lastEventFields: Record<string, string> | null;
}

/** Any phone company: an Asterisk of one's own, or the company's own API, and the address it reports calls to. */
export function PbxPanel({ lang }: { lang: Lang }) {
  const { data, error, reload } = useApi<Settings>("/v1/merchant/cti/settings");
  const [f, setF] = useState<Settings | null>(null);
  const [secret, setSecret] = useState("");
  const [api_, setApi] = useState<GatewayDraft | null>(null);
  const [words, setWords] = useState<{ word: string; status: string }[]>([]);
  const [hook, setHook] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!data) return;
    setF(data);
    setSecret("");
    setApi(data.provider === "http_api" && !data.hasCallApi ? gatewayDraft("call") : null);
    setWords(Object.entries(data.statusMap).map(([word, status]) => ({ word, status })));
    if (!data.id) setHook(null);
  }, [data]);
  if (!f) return error ? <div className="error">{error}</div> : null;

  const set = (p: Partial<Settings>) => setF({ ...f, ...p });
  const http = f.provider === "http_api";
  const run = async (fn: () => Promise<{ ok: boolean; text: string } | null>) => {
    setBusy(true);
    setMsg(null);
    try {
      setMsg(await fn());
    } catch (e) {
      setMsg({ ok: false, text: errText(lang, e) });
    } finally {
      setBusy(false);
    }
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api("/v1/merchant/cti/settings", {
        method: "PUT",
        json: {
          provider: f.provider, company: f.company, host: http ? "" : f.host, port: f.port, username: f.username, dialContext: f.dialContext, defaultTrunk: f.defaultTrunk, enabled: f.enabled,
          fieldMap: f.fieldMap, statusMap: Object.fromEntries(words.filter((w) => w.word.trim()).map((w) => [w.word.trim(), w.status])),
          ...(secret ? { secret } : {}), ...(http && api_ ? { callApi: gatewayPayload(api_) } : {}),
        },
      });
      reload();
      return { ok: true, text: t(lang, "a_saved") };
    });
  };
  const test = () => run(async () => {
    const r = await api<{ ok: boolean; message?: string }>("/v1/merchant/cti/settings/test", { method: "POST" });
    reload();
    return { ok: r.ok, text: r.ok ? t(lang, http ? "px_testSaved" : "px_testOk") : tf(lang, "px_testBad", { n: r.message ?? "" }) };
  });
  const showHook = (renew: boolean) => run(async () => {
    setHook((await api<{ url: string }>("/v1/merchant/cti/settings/hook", { method: "POST", json: { renew } })).url);
    return null;
  });
  const names = Object.keys(f.lastEventFields ?? {});

  return (
    <div className="grid-2" style={{ marginTop: 0 }}>
      <form className="card form" style={{ maxWidth: "none", alignContent: "start" }} onSubmit={save} autoComplete="off">
        <div className="line"><h3 style={{ margin: 0 }}>{t(lang, "ctiPbxTab")}</h3>{f.id && !http && <span className={`pill ${f.status === "connected" ? "green" : f.status === "error" ? "red" : "gray"}`}>{t(lang, `px_${f.status}`)}</span>}</div>
        <p className="hint" style={{ margin: 0 }}>{t(lang, "px_lead")}</p>
        <label>{t(lang, "px_company")}<input list="pbx-companies" maxLength={80} value={f.company} onChange={(e) => set({ company: e.target.value })} /><datalist id="pbx-companies">{COMPANIES.map((c) => <option key={c} value={c} />)}</datalist><span className="hint">{t(lang, "px_companyHint")}</span></label>
        <strong>{t(lang, "px_how")}</strong>
        <div className="rs-picks">
          {WAYS.map(([p, k, port]) => (
            <label key={p} className={`rs-pick${f.provider === p || (f.provider === "generic" && p === "asterisk_ami") ? " on" : ""}`}>
              <input type="radio" name="way" checked={f.provider === p || (f.provider === "generic" && p === "asterisk_ami")} onChange={() => (set({ provider: p, port }), setApi(p === "http_api" && !f.hasCallApi ? gatewayDraft("call") : null))} />
              <span><strong>{t(lang, `px_${k}`)}</strong><small>{t(lang, `px_${k}Hint`)}</small></span>
            </label>
          ))}
        </div>
        {http ? (
          <>
            <strong>{t(lang, "px_call")}</strong>
            <p className="hint" style={{ margin: 0 }}>{t(lang, "px_callHint")}</p>
            {f.hasCallApi && !api_
              ? <div className="line"><span>{f.callApiHost}</span><button type="button" className="sc-btn" onClick={() => setApi(gatewayDraft("call"))}>{t(lang, "editBtn")}</button></div>
              : api_ && <GatewayFields lang={lang} kind="call" draft={api_} onChange={setApi} />}
          </>
        ) : (
          <>
            <div className="row">
              <label>{t(lang, "px_host")}<input required value={f.host} onChange={(e) => set({ host: e.target.value })} spellCheck={false} /></label>
              <label>{t(lang, "px_port")}<input required type="number" min={1} max={65535} value={f.port} onChange={(e) => set({ port: Number(e.target.value) })} /></label>
              <label>{t(lang, "px_user")}<input required value={f.username} onChange={(e) => set({ username: e.target.value })} autoComplete="off" spellCheck={false} /></label>
              <label>{t(lang, "px_secret")}<input type="password" required={!f.hasSecret} value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="new-password" placeholder={f.hasSecret ? t(lang, "gf_keep") : ""} /></label>
            </div>
            <label>{t(lang, "px_context")}<input required value={f.dialContext} pattern="[A-Za-z0-9_\-]{1,40}" onChange={(e) => set({ dialContext: e.target.value })} spellCheck={false} /><span className="hint">{t(lang, "px_contextHint")}</span></label>
          </>
        )}
        <label className="check"><input type="checkbox" checked={f.enabled} onChange={(e) => set({ enabled: e.target.checked })} />{t(lang, "px_on")}</label>
        {msg && <div className={msg.ok ? "success" : "error"} role={msg.ok ? "status" : "alert"}>{msg.text}</div>}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="submit" className="sc-btn primary" disabled={busy}>{t(lang, "a_save")}</button>
          {f.id && <button type="button" className="sc-btn" disabled={busy} onClick={() => void test()}>{t(lang, "mg_g_test")}</button>}
          {f.id && <button type="button" className="sc-btn danger" disabled={busy} onClick={() => window.confirm(t(lang, "px_delAsk")) && void run(async () => { await api("/v1/merchant/cti/settings", { method: "DELETE" }); reload(); return null; })}>{t(lang, "deleteBtn")}</button>}
        </div>
      </form>

      <section className="card form" style={{ maxWidth: "none", alignContent: "start" }}>
        <h3 style={{ margin: 0 }}>{t(lang, "px_hook")}</h3>
        <p className="hint" style={{ margin: 0 }}>{t(lang, "px_hookLead")}</p>
        {!f.id ? <div className="notice">{t(lang, "px_hookSaveFirst")}</div> : hook ? (
          <><CopyBox text={hook} lang={lang} /><div><button type="button" className="sc-btn" onClick={() => window.confirm(t(lang, "px_hookNewAsk")) && void showHook(true)}>{t(lang, "px_hookNew")}</button></div></>
        ) : <div><button type="button" className="sc-btn" onClick={() => void showHook(false)}>{t(lang, "px_hookShow")}</button></div>}
        {f.id && (f.lastEventAt ? (
          <>
            <div className="line"><span>{tf(lang, "px_last", { d: formatDateTime(f.lastEventAt, lang) })}</span><span className={`pill ${f.lastEventOk ? "green" : "red"}`}>{t(lang, f.lastEventOk ? "px_lastOk" : "px_lastBad")}</span></div>
            <dl className="kv">{Object.entries(f.lastEventFields ?? {}).map(([k, v]) => [<dt key={`${k}t`}><code>{k}</code></dt>, <dd key={`${k}d`}>{v}</dd>])}</dl>
          </>
        ) : <span className="hint">{t(lang, "px_lastNone")}</span>)}
        {f.id && <div><button type="button" className="sc-btn" onClick={reload}>{t(lang, "s_retry")}</button></div>}
        <strong>{t(lang, "px_map")}</strong>
        <p className="hint" style={{ margin: 0 }}>{t(lang, "px_mapHint")}</p>
        <div className="row">{FIELDS.map((k) => <label key={k}>{t(lang, `px_f_${k}` as DictKey)}<input list="pbx-fields" maxLength={80} spellCheck={false} value={f.fieldMap[k] ?? ""} onChange={(e) => set({ fieldMap: { ...f.fieldMap, [k]: e.target.value } })} /></label>)}</div>
        <datalist id="pbx-fields">{names.map((k) => <option key={k} value={k} />)}</datalist>
        <strong>{t(lang, "px_words")}</strong>
        <p className="hint" style={{ margin: 0 }}>{t(lang, "px_wordsHint")}</p>
        {words.map((w, i) => (
          <div key={i} style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,1fr) auto", gap: 8, alignItems: "center" }}>
            <input aria-label={t(lang, "px_word")} placeholder={t(lang, "px_word")} maxLength={40} value={w.word} onChange={(e) => setWords(words.map((x, j) => (j === i ? { ...x, word: e.target.value } : x)))} />
            <select aria-label={t(lang, "px_f_status")} value={w.status} onChange={(e) => setWords(words.map((x, j) => (j === i ? { ...x, status: e.target.value } : x)))}>{STATUSES.map((s) => <option key={s} value={s}>{t(lang, `px_s_${s}`)}</option>)}</select>
            <button type="button" className="icon-btn" aria-label={t(lang, "gf_remove")} onClick={() => setWords(words.filter((_, j) => j !== i))}><Icon name="close" size={16} /></button>
          </div>
        ))}
        <div><button type="button" className="sc-btn" onClick={() => setWords([...words, { word: "", status: "completed" }])}><Icon name="plus" size={15} /> {t(lang, "px_wordAdd")}</button></div>
        <div><button type="button" className="sc-btn primary" disabled={busy || !f.id} onClick={(e) => save(e as unknown as FormEvent)}>{t(lang, "a_save")}</button></div>
      </section>
    </div>
  );
}
