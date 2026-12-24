"use client";
import { useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { errText } from "../lib/errors";
import { formatDateTime, formatNum } from "../lib/format";
import { t, tf, type Lang } from "../lib/i18n";
import { useApi } from "../lib/useApi";
import { GatewayForm, type GatewayPreset, type GatewayView } from "./GatewayForm";
import { Icon } from "./Icon";
import { smsMoney } from "./SmsCompose";
import { Modal } from "./ui";

type Channel = "sms" | "voice";
interface Gateway { id: string; channel: Channel; name: string; preset: string; lastTestAt: string | null; lastTestOk: boolean | null; lastTestNote: string | null; config: GatewayView }
export interface GatewaysData {
  routes: Record<Channel, { source: "platform" | "own"; gatewayId: string | null }>;
  platformReady: Record<Channel, boolean>;
  prices: { smsPaisa: number; voicePaisa: number; pulseSec: number };
  items: Gateway[];
  presets: GatewayPreset[];
}
type Open = { kind: "form"; channel: Channel; g?: Gateway } | { kind: "test"; g: Gateway } | null;

/** The merchant's gateways and which one is used. Ours is always in the list, with its price. */
export function SmsGateways({ lang, onChanged }: { lang: Lang; onChanged: () => void }) {
  const { data, error, reload } = useApi<GatewaysData>("/v1/merchant/sms/gateways");
  const [open, setOpen] = useState<Open>(null);
  const [err, setErr] = useState<string | null>(null);
  const changed = () => (reload(), onChanged());
  const run = async (fn: () => Promise<unknown>) => {
    setErr(null);
    try {
      await fn();
      changed();
    } catch (e) {
      setErr(errText(lang, e));
    }
  };
  if (!data) return error ? <div className="error">{error}</div> : null;
  const use = (channel: Channel, gatewayId: string | null) => run(() => api("/v1/merchant/sms/route", { method: "PUT", json: { channel, gatewayId } }));
  return (
    <>
      <p className="hint" style={{ marginTop: 0 }}>{t(lang, "mg_g_lead")}</p>
      {err && <div className="error" role="alert" style={{ marginBottom: 12 }}>{err}</div>}
      <div className="grid-2" style={{ marginTop: 0 }}>
        {(["sms", "voice"] as const).map((ch) => {
          const now = data.routes[ch];
          const price = ch === "sms" ? `${smsMoney(data.prices.smsPaisa, lang)} · ${t(lang, "mg_perPart")}` : `${smsMoney(data.prices.voicePaisa, lang)} · ${tf(lang, "mg_perPulse", { s: formatNum(data.prices.pulseSec, lang) })}`;
          return (
            <section key={ch} className="rs-group" style={{ marginBottom: 0 }}>
              <div className="rs-group-head"><strong>{t(lang, ch === "sms" ? "mg_g_sms" : "mg_g_voice")}</strong><button type="button" className="sc-btn" onClick={() => setOpen({ kind: "form", channel: ch })}><Icon name="plus" size={15} /> {t(lang, "mg_g_add")}</button></div>
              <Row lang={lang} title={t(lang, "mg_viaOurs")} on={now.source === "platform"} onUse={() => void use(ch, null)}
                lines={[tf(lang, "mg_g_oursPrice", { n: price }), ...(data.platformReady[ch] ? [] : [t(lang, "mg_g_oursOff")])]} />
              {data.items.filter((g) => g.channel === ch).map((g) => (
                <Row key={g.id} lang={lang} title={g.name} on={now.gatewayId === g.id} onUse={() => void use(ch, g.id)}
                  lines={[`${g.config.host} · ${t(lang, "mg_free")}`, g.lastTestAt ? tf(lang, g.lastTestOk ? "mg_g_lastOk" : "mg_g_lastBad", { d: formatDateTime(g.lastTestAt, lang) }) : t(lang, "mg_g_never")]}>
                  <button type="button" className="sc-btn" onClick={() => setOpen({ kind: "test", g })}>{t(lang, "mg_g_test")}</button>
                  <button type="button" className="sc-btn" onClick={() => setOpen({ kind: "form", channel: ch, g })}>{t(lang, "editBtn")}</button>
                  <button type="button" className="sc-btn danger" onClick={() => window.confirm(tf(lang, "mg_g_delAsk", { n: g.name })) && void run(() => api(`/v1/merchant/sms/gateways/${g.id}`, { method: "DELETE" }))}>{t(lang, "deleteBtn")}</button>
                </Row>
              ))}
            </section>
          );
        })}
      </div>
      {open?.kind === "form" && (
        <Modal title={t(lang, open.g ? "mg_g_edit" : "mg_g_add")} lang={lang} wide onClose={() => setOpen(null)}>
          <GatewayForm lang={lang} channel={open.channel} presets={data.presets} initial={open.g} onCancel={() => setOpen(null)}
            onSave={async (json) => {
              await api(`/v1/merchant/sms/gateways${open.g ? `/${open.g.id}` : ""}`, { method: open.g ? "PUT" : "POST", json });
              setOpen(null);
              changed();
            }} />
        </Modal>
      )}
      {open?.kind === "test" && <GatewayTest lang={lang} name={open.g.name} onClose={() => (setOpen(null), reload())} send={(number) => api(`/v1/merchant/sms/gateways/${open.g.id}/test`, { method: "POST", json: { number } })} />}
    </>
  );
}

function Row({ lang, title, lines, on, onUse, children }: { lang: Lang; title: string; lines: string[]; on: boolean; onUse: () => void; children?: React.ReactNode }) {
  return (
    <div style={{ padding: "12px 15px", borderTop: "1px solid var(--line)", display: "grid", gap: 8 }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "flex-start" }}>
        <div><strong>{title}</strong>{lines.map((l) => <div key={l} className="hint">{l}</div>)}</div>
        {on && <span className="pill green">{t(lang, "mg_g_inUse")}</span>}
      </div>
      {(children || !on) && <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>{!on && <button type="button" className="sc-btn primary" onClick={onUse}>{t(lang, "mg_g_use")}</button>}{children}</div>}
    </div>
  );
}

/** One real message to a number typed here, and what the company said to it. */
export function GatewayTest({ lang, name, send, onClose, extra }: { lang: Lang; name: string; send: (number: string, extra: string) => Promise<unknown>; onClose: () => void; extra?: string }) {
  const [number, setNumber] = useState("");
  const [more, setMore] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [res, setRes] = useState<{ ok: boolean; note: string } | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    setRes(null);
    try {
      setRes(await send(number.trim(), more.trim()) as { ok: boolean; note: string });
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={tf(lang, "mg_g_testTitle", { n: name })} lang={lang} onClose={onClose}>
      <form className="form" style={{ maxWidth: "none" }} onSubmit={submit}>
        <p style={{ margin: 0 }}>{t(lang, "mg_g_testLead")}</p>
        <label>{t(lang, "mg_g_testNo")}<input type="tel" required value={number} onChange={(e) => setNumber(e.target.value)} placeholder="01XXXXXXXXX" /></label>
        {extra && <label>{extra}<input type="url" required value={more} onChange={(e) => setMore(e.target.value)} placeholder="https://" /></label>}
        {err && <div className="error" role="alert">{err}</div>}
        {res && (
          <div className={res.ok ? "success" : "error"} role="status">
            {t(lang, res.ok ? "mg_g_testOk" : "mg_g_testBad")}
            <div style={{ marginTop: 6, fontSize: 12.5, overflowWrap: "anywhere" }}>{t(lang, "mg_g_answer")}: <code>{res.note}</code></div>
          </div>
        )}
        <div className="modal-actions" style={{ marginTop: 0 }}>
          <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "a_close")}</button>
          <button type="submit" className="sc-btn primary" disabled={busy}>{t(lang, busy ? "mg_sending" : "mg_g_test")}</button>
        </div>
      </form>
    </Modal>
  );
}
