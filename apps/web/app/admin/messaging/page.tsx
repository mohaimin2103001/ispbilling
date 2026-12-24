"use client";
import { useState } from "react";
import { useAdmin } from "../../../components/AdminShell";
import { GatewayForm, type GatewayPreset, type GatewayView } from "../../../components/GatewayForm";
import { useAppShell } from "../../../components/Shell";
import { GatewayTest } from "../../../components/SmsGateways";
import { api } from "../../../lib/api";
import { errText } from "../../../lib/errors";
import { formatNum } from "../../../lib/format";
import { t, type Lang } from "../../../lib/i18n";
import { useApi } from "../../../lib/useApi";

type Channel = "sms" | "voice";
interface Data {
  prices: { smsPaisa: number; voicePaisa: number; pulseSec: number };
  sent: { sms: number; smsFailed: number; voice: number };
  presets: GatewayPreset[];
  gateways: { channel: Channel; name: string; preset: string; enabled: boolean; config: GatewayView }[];
}

/** The SMS and voice gateway we sell to merchants, and what we take for it. */
export default function AdminMessaging() {
  const { lang } = useAppShell();
  const editable = useAdmin().abilities.includes("settings");
  const { data, error, reload } = useApi<Data>("/v1/platform/messaging");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <>
      <div className="page-head"><div><h1>{t(lang, "am_nav")}</h1><p>{t(lang, "am_lead")}</p></div></div>
      {error && <div className="error">{error}</div>}
      {data && (
        <>
          <h3>{t(lang, "am_month")}</h3>
          <div className="stats">
            <div className="stat"><div className="label">{t(lang, "am_sentSms")}</div><div className="num">{formatNum(data.sent.sms, lang)}</div></div>
            <div className="stat"><div className="label">{t(lang, "am_failSms")}</div><div className="num">{formatNum(data.sent.smsFailed, lang)}</div></div>
            <div className="stat"><div className="label">{t(lang, "am_sentVoice")}</div><div className="num">{formatNum(data.sent.voice, lang)}</div></div>
          </div>
          <form key={JSON.stringify(data.prices)} className="card form" style={{ maxWidth: "none", marginBottom: 16 }} onSubmit={async (e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const paisa = (k: string) => Math.round(Number(f.get(k)) * 100);
            try {
              await api("/v1/platform/messaging/prices", { method: "PUT", json: { smsPaisa: paisa("sms"), voicePaisa: paisa("voice"), pulseSec: Number(f.get("pulse")) } });
              setMsg({ ok: true, text: t(lang, "a_saved") });
              reload();
            } catch (ex) {
              setMsg({ ok: false, text: errText(lang, ex) });
            }
          }}>
            <h2>{t(lang, "am_prices")}</h2>
            <fieldset disabled={!editable} style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 13, minWidth: 0 }}>
              <div className="row">
                <label>{t(lang, "am_sms")}<input name="sms" type="number" min={0} max={100} step="0.01" required defaultValue={data.prices.smsPaisa / 100} /></label>
                <label>{t(lang, "am_voice")}<input name="voice" type="number" min={0} max={100} step="0.01" required defaultValue={data.prices.voicePaisa / 100} /></label>
                <label>{t(lang, "am_pulse")}<input name="pulse" type="number" min={1} max={300} required defaultValue={data.prices.pulseSec} /><span className="hint">{t(lang, "am_pulseHint")}</span></label>
              </div>
              <span className="hint">{t(lang, "am_priceNote")}</span>
            </fieldset>
            {msg && <div className={msg.ok ? "success" : "error"} role="status">{msg.text}</div>}
            {editable && <div><button type="submit" className="sc-btn primary">{t(lang, "a_save")}</button></div>}
          </form>
          <div className="grid-2" style={{ marginTop: 0 }}>
            {(["sms", "voice"] as const).map((ch) => <OurGateway key={ch} lang={lang} channel={ch} data={data} editable={editable} reload={reload} />)}
          </div>
        </>
      )}
    </>
  );
}

function OurGateway({ lang, channel, data, editable, reload }: { lang: Lang; channel: Channel; data: Data; editable: boolean; reload: () => void }) {
  const g = data.gateways.find((x) => x.channel === channel);
  const [edit, setEdit] = useState(false);
  const [test, setTest] = useState(false);
  const [on, setOn] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  return (
    <section className="card" style={{ display: "grid", gap: 12, alignContent: "start" }}>
      <div className="line"><h2 style={{ margin: 0 }}>{t(lang, channel === "sms" ? "mg_g_sms" : "mg_g_voice")}</h2>{g && <span className={`pill ${g.enabled ? "green" : "gray"}`}>{t(lang, g.enabled ? "a_on" : "a_off")}</span>}</div>
      {g ? <div><strong>{g.name}</strong><div className="hint">{g.config.host}</div></div> : <p className="hint" style={{ margin: 0 }}>{t(lang, "am_none")}</p>}
      {err && <div className="error" role="alert">{err}</div>}
      {edit ? (
        <GatewayForm lang={lang} channel={channel} presets={data.presets} initial={g} onCancel={() => setEdit(false)}
          onSave={async (json) => {
            await api("/v1/platform/messaging/gateway", { method: "PUT", json: { ...json, enabled: on } });
            setEdit(false);
            reload();
          }}>
          <label className="check"><input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} />{t(lang, "am_on")}</label>
        </GatewayForm>
      ) : editable && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" className={`sc-btn${g ? "" : " primary"}`} onClick={() => (setOn(g?.enabled ?? true), setEdit(true))}>{t(lang, g ? "editBtn" : "pm_add")}</button>
          {g && <button type="button" className="sc-btn" onClick={() => setTest(true)}>{t(lang, "mg_g_test")}</button>}
          {g && <button type="button" className="sc-btn danger" onClick={() => window.confirm(t(lang, "am_removeAsk")) && void api(`/v1/platform/messaging/gateway/${channel}`, { method: "DELETE" }).then(() => (setErr(null), reload())).catch((e) => setErr(errText(lang, e)))}>{t(lang, "deleteBtn")}</button>}
        </div>
      )}
      {test && g && (
        <GatewayTest lang={lang} name={g.name} onClose={() => setTest(false)} {...(channel === "voice" ? { extra: t(lang, "am_audioUrl") } : {})}
          send={(number, audioUrl) => api("/v1/platform/messaging/test", { method: "POST", json: { channel, number, ...(audioUrl ? { audioUrl } : {}) } })} />
      )}
    </section>
  );
}
