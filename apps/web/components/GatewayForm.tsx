"use client";
import { useState, type FormEvent } from "react";
import { errText } from "../lib/errors";
import { t, tf, type DictKey, type Lang } from "../lib/i18n";
import { Icon } from "./Icon";

export type GatewayKind = "sms" | "voice" | "call";
export interface GatewayFieldRow { in: "query" | "body" | "header"; key: string; value: string; saved?: boolean }
/** What the server tells about a saved gateway: the names of the fields, never a secret value. */
export interface GatewayView { method: "GET" | "POST"; format: "form" | "json" | "raw_json"; host: string; successText: string; hasBody: boolean; fields: GatewayFieldRow[] }
export interface GatewayPreset {
  code: string; channel: "sms" | "voice"; name: string; docs: string;
  asks: { key: string; label: "api_key" | "sender_id"; optional?: boolean }[];
  config: { method: "GET" | "POST"; url: string; format: "form" | "json" | "raw_json"; successText: string; fields: GatewayFieldRow[] };
}
export interface GatewayDraft { method: "GET" | "POST"; format: "form" | "json" | "raw_json"; url: string; host: string; successText: string; body: string | null; hasBody: boolean; fields: (GatewayFieldRow & { id: number; typed?: string })[] }

let nextId = 1;
const MARKS: Record<GatewayKind, string[]> = {
  sms: ["number", "number11", "message", "id"],
  voice: ["number", "number11", "audio", "id"],
  call: ["number", "number11", "extension", "call_id"],
};
const STARTERS: Record<GatewayKind, GatewayFieldRow[]> = {
  sms: [{ in: "body", key: "api_key", value: "" }, { in: "body", key: "number", value: "{number}" }, { in: "body", key: "message", value: "{message}" }],
  voice: [{ in: "body", key: "api_key", value: "" }, { in: "body", key: "number", value: "{number}" }, { in: "body", key: "audio", value: "{audio}" }],
  call: [{ in: "body", key: "api_key", value: "" }, { in: "body", key: "agent", value: "{extension}" }, { in: "body", key: "customer", value: "{number11}" }],
};
const withIds = (f: GatewayFieldRow[]) => f.map((x) => ({ ...x, id: nextId++ }));

export const gatewayDraft = (kind: GatewayKind, saved?: GatewayView | null): GatewayDraft =>
  saved
    ? { method: saved.method, format: saved.format, url: "", host: saved.host, successText: saved.successText, body: null, hasBody: saved.hasBody, fields: withIds(saved.fields) }
    : { method: "POST", format: "form", url: "", host: "", successText: "", body: null, hasBody: false, fields: withIds(STARTERS[kind]) };

/** A saved value that was left alone is only named, so the server keeps it. */
export const gatewayPayload = (d: GatewayDraft) => ({
  method: d.method, format: d.method === "GET" ? "form" as const : d.format, url: d.url.trim(), successText: d.successText.trim(),
  ...(d.method === "POST" && d.format === "raw_json" && d.body !== null ? { body: d.body } : {}),
  fields: d.fields.filter((f) => f.key.trim()).map((f) => (f.saved && !f.typed
    ? { in: f.in, key: f.key, value: "", saved: true }
    : { in: f.in, key: f.key.trim(), value: f.saved ? f.typed! : f.value })),
});

/** The request itself: address, method and what is sent. */
export function GatewayFields({ lang, kind, draft: d, onChange }: { lang: Lang; kind: GatewayKind; draft: GatewayDraft; onChange: (d: GatewayDraft) => void }) {
  const set = (p: Partial<GatewayDraft>) => onChange({ ...d, ...p });
  const row = (id: number, p: Partial<GatewayDraft["fields"][number]>) => set({ fields: d.fields.map((f) => (f.id === id ? { ...f, ...p } : f)) });
  const raw = d.method === "POST" && d.format === "raw_json";
  return (
    <>
      <label>{t(lang, "gf_url")}
        <input type="text" inputMode="url" required={!d.host} value={d.url} onChange={(e) => set({ url: e.target.value })} placeholder={d.host ? tf(lang, "gf_urlSaved", { h: d.host }) : "https://"} autoComplete="off" spellCheck={false} />
        <span className="hint">{t(lang, "gf_urlHint")}</span>
      </label>
      <div className="hint" style={{ display: "flex", flexWrap: "wrap", gap: "4px 14px" }}>
        <strong>{t(lang, "gf_marks")}:</strong>
        {MARKS[kind].map((m) => <span key={m}><code>{`{${m}}`}</code> {t(lang, `gf_m_${m}` as DictKey)}</span>)}
      </div>
      <div className="row">
        <label>{t(lang, "gf_method")}
          <select value={d.method} onChange={(e) => {
            const method = e.target.value as "GET" | "POST";
            // A GET request has no body, so what was in it moves to the address.
            set({ method, fields: d.fields.map((f) => ({ ...f, in: method === "GET" && f.in === "body" && !f.saved ? "query" as const : f.in })) });
          }}><option value="POST">POST</option><option value="GET">GET</option></select>
        </label>
        {d.method === "POST" && (
          <label>{t(lang, "gf_format")}
            <select value={d.format} onChange={(e) => set({ format: e.target.value as GatewayDraft["format"] })}>
              <option value="form">{t(lang, "gf_form")}</option><option value="json">{t(lang, "gf_json")}</option><option value="raw_json">{t(lang, "gf_raw")}</option>
            </select>
          </label>
        )}
      </div>
      {raw && <label>{t(lang, "gf_raw")}<textarea rows={5} spellCheck={false} required={!d.hasBody} value={d.body ?? ""} onChange={(e) => set({ body: e.target.value || (d.hasBody ? null : "") })} placeholder={d.hasBody ? t(lang, "gf_bodySaved") : `{"to": "{number}", "text": "{message}"}`} style={{ fontFamily: "ui-monospace, monospace" }} /></label>}
      <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 8, minWidth: 0 }}>
        <legend style={{ fontWeight: 500, fontSize: 13.5, padding: 0, marginBottom: 6 }}>{t(lang, "gf_fields")}</legend>
        {d.fields.map((f) => (
          <div key={f.id} style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,1.6fr) minmax(0,.9fr) auto", gap: 8, alignItems: "center" }}>
            <input aria-label={t(lang, "gf_key")} placeholder={t(lang, "gf_key")} value={f.key} disabled={f.saved} onChange={(e) => row(f.id, { key: e.target.value })} autoComplete="off" spellCheck={false} />
            <input aria-label={`${t(lang, "gf_value")}: ${f.key}`} value={f.saved ? f.typed ?? "" : f.value} placeholder={f.saved ? t(lang, "gf_keep") : t(lang, "gf_value")} onChange={(e) => row(f.id, f.saved ? { typed: e.target.value } : { value: e.target.value })} autoComplete="off" spellCheck={false} />
            <select aria-label={`${t(lang, "gf_place")}: ${f.key}`} value={f.in} disabled={f.saved} onChange={(e) => row(f.id, { in: e.target.value as GatewayFieldRow["in"] })}>
              {(d.method === "POST" || f.in === "body") && !raw && <option value="body">{t(lang, "gf_body")}</option>}
              <option value="query">{t(lang, "gf_query")}</option><option value="header">{t(lang, "gf_header")}</option>
            </select>
            <button type="button" className="icon-btn" aria-label={`${t(lang, "gf_remove")}: ${f.key}`} title={t(lang, "gf_remove")} onClick={() => set({ fields: d.fields.filter((x) => x.id !== f.id) })}><Icon name="close" size={16} /></button>
          </div>
        ))}
        <div><button type="button" className="sc-btn" onClick={() => set({ fields: [...d.fields, { id: nextId++, in: raw ? "header" : d.method === "GET" ? "query" : "body", key: "", value: "" }] })}><Icon name="plus" size={15} /> {t(lang, "gf_addField")}</button></div>
        <span className="hint">{t(lang, "gf_secret")}</span>
      </fieldset>
      <label>{t(lang, "gf_success")}<input value={d.successText} onChange={(e) => set({ successText: e.target.value })} autoComplete="off" spellCheck={false} /><span className="hint">{t(lang, "gf_successHint")}</span></label>
    </>
  );
}

/**
 * One gateway from start to save. A company whose public API guide was read needs only its key;
 * every other company uses the general form.
 */
export function GatewayForm({ lang, channel, presets, initial, onSave, onCancel, children }: {
  lang: Lang;
  channel: "sms" | "voice";
  presets: GatewayPreset[];
  initial?: { name: string; preset: string; config: GatewayView } | undefined;
  onSave: (json: ReturnType<typeof gatewayPayload> & { channel: "sms" | "voice"; name: string; preset: string }) => Promise<void>;
  onCancel?: () => void;
  children?: React.ReactNode;
}) {
  const mine = presets.filter((p) => p.channel === channel);
  const [code, setCode] = useState(initial?.preset ?? mine[0]?.code ?? "custom");
  const [name, setName] = useState(initial?.name ?? "");
  const [draft, setDraft] = useState(() => gatewayDraft(channel, initial?.config));
  const [asks, setAsks] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const preset = mine.find((p) => p.code === code);
  const isSaved = (key: string) => initial?.preset === code && Boolean(initial.config.fields.find((f) => f.key === key)?.saved);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const request = preset
        ? {
            method: preset.config.method, format: preset.config.format, url: preset.config.url, successText: preset.config.successText,
            fields: preset.config.fields.map((f) => {
              const ask = preset.asks.find((a) => a.key === f.key);
              if (!ask) return { in: f.in, key: f.key, value: f.value };
              const typed = asks[f.key]?.trim() ?? "";
              return !typed && isSaved(f.key) ? { in: f.in, key: f.key, value: "", saved: true } : { in: f.in, key: f.key, value: typed };
            }),
          }
        : gatewayPayload(draft);
      await onSave({ ...request, channel, preset: code, name: name.trim() || preset?.name || "" });
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="form" style={{ maxWidth: "none" }} onSubmit={submit} autoComplete="off">
      {mine.length > 0 && (
        <label>{t(lang, "gf_company")}
          <select value={code} onChange={(e) => setCode(e.target.value)}>
            {mine.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}
            <option value="custom">{t(lang, "gf_other")}</option>
          </select>
        </label>
      )}
      {channel === "voice" && !mine.length && <p className="hint" style={{ margin: 0 }}>{t(lang, "mg_g_noVoice")}</p>}
      <label>{t(lang, "gf_name")}<input required={!preset} minLength={2} maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder={preset?.name ?? ""} /></label>
      {preset ? (
        <>
          {preset.asks.map((a) => (
            <label key={a.key}>{t(lang, `gf_${a.label}`)}{a.optional ? ` (${t(lang, "gf_optional")})` : ""}
              <input required={!a.optional && !isSaved(a.key)} value={asks[a.key] ?? ""} onChange={(e) => setAsks({ ...asks, [a.key]: e.target.value })} placeholder={isSaved(a.key) ? t(lang, "gf_keep") : ""} autoComplete="off" spellCheck={false} />
            </label>
          ))}
          <span className="hint">{t(lang, "gf_docs")}: <a href={preset.docs} target="_blank" rel="noreferrer">{preset.docs}</a>. {t(lang, "gf_secret")}</span>
        </>
      ) : <GatewayFields lang={lang} kind={channel} draft={draft} onChange={setDraft} />}
      {children}
      {err && <div className="error" role="alert">{err}</div>}
      <div className="modal-actions" style={{ marginTop: 0 }}>
        {onCancel && <button type="button" className="sc-btn" onClick={onCancel}>{t(lang, "a_cancel")}</button>}
        <button type="submit" className="sc-btn primary" disabled={busy}>{t(lang, "a_save")}</button>
      </div>
    </form>
  );
}
