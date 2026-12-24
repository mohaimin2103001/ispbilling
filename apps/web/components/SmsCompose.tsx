"use client";
import { smsInfo } from "@isp/domain";
import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { errText } from "../lib/errors";
import { formatMoney, formatNum } from "../lib/format";
import { t, tf, type DictKey, type Lang } from "../lib/i18n";
import { SAAS } from "../lib/i18n-saas";
import { useApi, uuid } from "../lib/useApi";
import { Modal } from "./ui";

export interface SmsTemplate { key: string; title: string | null; body: string }
export interface SmsCost { source: "platform" | "own"; gatewayName: string | null; ready: boolean; ratePaisa: number; balancePaisa: number | null }

export const templateName = (lang: Lang, x: { key: string; title: string | null }) => x.title ?? (`mg_tpl_${x.key}` in SAAS ? t(lang, `mg_tpl_${x.key}` as DictKey) : x.key);
export const smsMoney = (paisa: number, lang: Lang) => formatMoney(paisa, lang, { decimals: true });

/** Length, parts and price of what is written now, before anything is sent. */
export function SmsLength({ lang, body, cost }: { lang: Lang; body: string; cost?: SmsCost | null }) {
  const info = smsInfo(body);
  return (
    <div className="hint" role="status" style={{ display: "flex", flexWrap: "wrap", gap: "2px 14px" }}>
      <span>{tf(lang, "mg_chars", { n: formatNum(info.chars, lang) })}</span>
      <span>{tf(lang, "mg_parts", { n: formatNum(info.segments, lang) })}</span>
      {cost && <strong>{cost.source === "own" ? t(lang, "mg_free") : tf(lang, "mg_price", { n: smsMoney(info.segments * cost.ratePaisa, lang) })}</strong>}
      {info.encoding === "UCS-2" && <span>{t(lang, "mg_bangla")}</span>}
    </div>
  );
}

/** Which gateway is used and what is left; says so when nothing can be sent. */
export function SmsRoute({ lang, cost, needPaisa = 0 }: { lang: Lang; cost: SmsCost; needPaisa?: number }) {
  if (!cost.ready) return <div className="error">{t(lang, "mg_notReady")}</div>;
  const short = cost.source === "platform" && cost.balancePaisa !== null && (cost.balancePaisa <= 0 || cost.balancePaisa < needPaisa);
  return (
    <div className="hint" style={{ display: "flex", flexWrap: "wrap", gap: "4px 14px", alignItems: "center" }}>
      <span>{cost.source === "own" ? tf(lang, "mg_viaOwn", { n: cost.gatewayName ?? "" }) : t(lang, "mg_viaOurs")}</span>
      {cost.source === "platform" && cost.balancePaisa !== null && <span style={short ? { color: "var(--red)" } : undefined}>{tf(lang, "mg_balanceLeft", { n: smsMoney(cost.balancePaisa, lang) })}</span>}
      {short && <Link href="/plan/">{t(lang, "mg_recharge")}</Link>}
    </div>
  );
}

/** SMS to one client: first the saved templates with this client's values, then the text, which can still be changed. */
export function ClientSmsModal({ clientId, name, lang, onClose, onSent }: { clientId: string; name: string; lang: Lang; onClose: () => void; onSent: () => void }) {
  const { data, error } = useApi<SmsCost & { phone: string; templates: SmsTemplate[] }>(`/v1/merchant/sms/client/${clientId}`);
  const [pick, setPick] = useState<string | null>(null);
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const choose = (key: string, text: string) => (setPick(key), setBody(text));
  const need = data ? smsInfo(body).segments * data.ratePaisa : 0;
  async function send(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api(`/v1/merchant/sms/client/${clientId}`, { method: "POST", json: { body: body.trim() } });
      onSent();
    } catch (ex) {
      setErr(errText(lang, ex));
      setBusy(false);
    }
  }
  return (
    <Modal title={tf(lang, "mg_smsTo", { n: name })} lang={lang} wide onClose={onClose}>
      {error && <div className="error" role="alert">{error}</div>}
      {data && (
        <form className="form" style={{ maxWidth: "none" }} onSubmit={send}>
          <div className="line"><span>{formatNum(data.phone, lang)}</span><SmsRoute lang={lang} cost={data} needPaisa={need} /></div>
          <strong>{t(lang, "mg_pickTpl")}</strong>
          <div className="rs-picks">
            {data.templates.map((x) => (
              <label key={x.key} className={`rs-pick${pick === x.key ? " on" : ""}`}>
                <input type="radio" name="tpl" checked={pick === x.key} onChange={() => choose(x.key, x.body)} />
                <span><strong>{templateName(lang, x)}</strong><small>{x.body}</small></span>
              </label>
            ))}
            <label className={`rs-pick${pick === "" ? " on" : ""}`}>
              <input type="radio" name="tpl" checked={pick === ""} onChange={() => choose("", "")} />
              <span><strong>{t(lang, "mg_own")}</strong><small>{t(lang, "mg_ownHint")}</small></span>
            </label>
          </div>
          {pick !== null && (
            <>
              <label>{t(lang, "mg_text")}<textarea rows={4} required maxLength={1000} value={body} onChange={(e) => setBody(e.target.value)} /></label>
              <SmsLength lang={lang} body={body} cost={data} />
            </>
          )}
          {err && <div className="error" role="alert">{err}</div>}
          <div className="modal-actions" style={{ marginTop: 0 }}>
            <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "a_cancel")}</button>
            <button type="submit" className="sc-btn primary" disabled={busy || !data.ready || !body.trim()}>{t(lang, busy ? "mg_sending" : "mg_send")}</button>
          </div>
        </form>
      )}
    </Modal>
  );
}

interface Place { id: string; name: string; popId?: string | null; zoneId?: string | null }
interface Preview extends SmsCost { people: number; badNumbers: number; repeated: number; parts: number; costPaisa: number; sample: string | null }
const STATUSES = ["all", "active", "expired", "due", "inactive"] as const;

function PlacePicks({ title, items, picked, onChange, lang }: { title: string; items: Place[]; picked: string[]; onChange: (ids: string[]) => void; lang: Lang }) {
  const all = items.length > 0 && picked.length === items.length;
  return (
    <div className="rs-group" style={{ marginBottom: 0 }}>
      <div className="rs-group-head">
        <strong>{title}{picked.length > 0 && ` (${formatNum(picked.length, lang)})`}</strong>
        {items.length > 0 && <button type="button" className="link-btn" onClick={() => onChange(all ? [] : items.map((x) => x.id))}>{t(lang, all ? "mg_b_none" : "mg_b_all")}</button>}
      </div>
      <div style={{ maxHeight: 210, overflow: "auto", padding: "8px 15px", display: "grid", gap: 7 }}>
        {items.map((x) => (
          <label key={x.id} className="check"><input type="checkbox" checked={picked.includes(x.id)} onChange={(e) => onChange(e.target.checked ? [...picked, x.id] : picked.filter((id) => id !== x.id))} />{x.name}</label>
        ))}
        {!items.length && <span className="hint">{t(lang, "mg_b_nothing")}</span>}
      </div>
    </div>
  );
}

/** SMS to many people. Nothing leaves before the number of people and the price were shown and confirmed twice. */
export function BulkSms({ lang, clientIds, onSent }: { lang: Lang; clientIds?: string[]; onSent: (text: string) => void }) {
  const places = useApi<{ pops: Place[]; zones: Place[]; areas: Place[] }>(clientIds ? null : "/v1/merchant/hierarchy/options");
  const templates = useApi<{ items: SmsTemplate[]; variables: { key: string; labelBn: string; labelEn: string }[] }>("/v1/merchant/sms/templates");
  const [pops, setPops] = useState<string[]>([]);
  const [zones, setZones] = useState<string[]>([]);
  const [areas, setAreas] = useState<string[]>([]);
  const [status, setStatus] = useState<(typeof STATUSES)[number]>("all");
  const [body, setBody] = useState("");
  const [preview, setPreview] = useState<(Preview & { batchId: string }) | null>(null);
  const [sure, setSure] = useState(false);
  const [yes, setYes] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const d = places.data;
  const zoneList = (d?.zones ?? []).filter((z) => !pops.length || pops.includes(z.popId ?? ""));
  const areaList = (d?.areas ?? []).filter((a) => (!pops.length || pops.includes(a.popId ?? "")) && (!zones.length || zones.includes(a.zoneId ?? "")));
  // A place that is no longer listed must not stay chosen unseen.
  const zoneIds = zones.filter((id) => zoneList.some((z) => z.id === id));
  const areaIds = areas.filter((id) => areaList.some((a) => a.id === id));
  const json = { popIds: pops, zoneIds, areaIds, status, body: body.trim(), ...(clientIds ? { clientIds } : {}) };
  const key = JSON.stringify(json);
  useEffect(() => { setPreview(null); setSure(false); setYes(false); }, [key]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(errText(lang, e));
      setPreview(null);
      setSure(false);
      setYes(false);
    } finally {
      setBusy(false);
    }
  };
  const check = () => run(async () => setPreview({ ...(await api<Preview>("/v1/merchant/sms/bulk/preview", { method: "POST", json })), batchId: uuid() }));
  const send = () => run(async () => {
    const r = await api<{ people: number; costPaisa: number }>("/v1/merchant/sms/bulk/send", { method: "POST", json: { ...json, batchId: preview!.batchId, people: preview!.people, costPaisa: preview!.costPaisa } });
    setBody("");
    onSent(tf(lang, "mg_b_sent", { n: formatNum(r.people, lang), p: r.costPaisa ? smsMoney(r.costPaisa, lang) : t(lang, "mg_free") }));
  });
  const short = preview !== null && preview.source === "platform" && preview.balancePaisa !== null && preview.balancePaisa < preview.costPaisa;
  const price = preview && (preview.source === "own" ? t(lang, "mg_free") : smsMoney(preview.costPaisa, lang));

  return (
    <form className="form" style={{ maxWidth: "none" }} onSubmit={(e) => (e.preventDefault(), void check())}>
      {clientIds ? <strong>{tf(lang, "mg_b_ticked", { n: formatNum(clientIds.length, lang) })}</strong> : (
        <>
          <p className="hint" style={{ margin: 0 }}>{t(lang, "mg_b_lead")} {t(lang, "mg_b_narrow")}</p>
          {places.error && <div className="error">{places.error}</div>}
          <div className="grid-2" style={{ marginTop: 0 }}>
            <PlacePicks title={t(lang, "popLabel")} items={d?.pops ?? []} picked={pops} onChange={setPops} lang={lang} />
            <PlacePicks title={t(lang, "zoneLabel")} items={zoneList} picked={zoneIds} onChange={setZones} lang={lang} />
            <PlacePicks title={t(lang, "areaLabel")} items={areaList} picked={areaIds} onChange={setAreas} lang={lang} />
          </div>
        </>
      )}
      <div className="row">
        <label>{t(lang, "mg_b_who")}<select value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>{STATUSES.map((s) => <option key={s} value={s}>{t(lang, `mg_b_s_${s}`)}</option>)}</select></label>
        {templates.data && (
          <label>{t(lang, "mg_t_templates")}
            <select value={templates.data.items.find((x) => x.body === body)?.key ?? ""} onChange={(e) => setBody(templates.data!.items.find((x) => x.key === e.target.value)?.body ?? "")}>
              <option value="">{t(lang, "mg_own")}</option>
              {templates.data.items.map((x) => <option key={x.key} value={x.key}>{templateName(lang, x)}</option>)}
            </select>
          </label>
        )}
      </div>
      <label>{t(lang, "mg_text")}<textarea rows={4} required maxLength={1000} value={body} onChange={(e) => setBody(e.target.value)} /></label>
      {templates.data && <Placeholders lang={lang} items={templates.data.variables} onPick={(k) => setBody((b) => `${b}${b && !b.endsWith(" ") ? " " : ""}{${k}}`)} />}
      <SmsLength lang={lang} body={body} />
      {err && <div className="error" role="alert">{err}</div>}
      {!preview && <div><button type="submit" className="sc-btn primary" disabled={busy || !body.trim()}>{t(lang, "mg_b_check")}</button></div>}
      {preview && (
        <div className="rs-group" style={{ marginBottom: 0 }}>
          <div className="rs-group-head"><strong>{t(lang, "mg_b_people")}: {formatNum(preview.people, lang)}</strong><strong>{t(lang, "mg_b_total")}: {price}</strong></div>
          <div style={{ padding: "12px 15px", display: "grid", gap: 9 }}>
            <SmsRoute lang={lang} cost={preview} needPaisa={preview.costPaisa} />
            <span className="hint">{t(lang, "mg_b_partsAll")}: {formatNum(preview.parts, lang)}</span>
            {preview.badNumbers > 0 && <span className="hint">{tf(lang, "mg_b_bad", { n: formatNum(preview.badNumbers, lang) })}</span>}
            {preview.repeated > 0 && <span className="hint">{tf(lang, "mg_b_rep", { n: formatNum(preview.repeated, lang) })}</span>}
            {preview.sample && <div><span className="hint">{t(lang, "mg_b_first")}</span><div style={{ whiteSpace: "pre-wrap" }}>{preview.sample}</div></div>}
            {preview.people === 0 && <div className="notice">{t(lang, "mg_b_nobody")}</div>}
            {short && <div className="error">{t(lang, "mg_b_short")}</div>}
            {preview.people > 0 && preview.ready && !short && !sure && <div><button type="button" className="sc-btn primary" onClick={() => setSure(true)}>{t(lang, "mg_b_next")}</button></div>}
            {sure && (
              <div className="notice" style={{ display: "grid", gap: 10 }}>
                <strong>{t(lang, "mg_b_sure")}</strong>
                <span>{tf(lang, "mg_b_sureText", { n: formatNum(preview.people, lang), p: price! })}</span>
                <label className="check"><input type="checkbox" checked={yes} onChange={(e) => setYes(e.target.checked)} />{t(lang, "mg_b_yes")}</label>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" className="sc-btn" disabled={busy} onClick={() => (setSure(false), setYes(false))}>{t(lang, "a_cancel")}</button>
                  <button type="button" className="sc-btn primary" disabled={!yes || busy} onClick={() => void send()}>{t(lang, busy ? "mg_sending" : "mg_send")}</button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </form>
  );
}

export function Placeholders({ lang, items, onPick }: { lang: Lang; items: { key: string; labelBn: string; labelEn: string }[]; onPick: (key: string) => void }) {
  return (
    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
      <span className="hint">{t(lang, "mg_insert")}</span>
      {items.map((v) => <button key={v.key} type="button" className="sc-btn" onClick={() => onPick(v.key)}>{lang === "bn" ? v.labelBn : v.labelEn}</button>)}
    </div>
  );
}
