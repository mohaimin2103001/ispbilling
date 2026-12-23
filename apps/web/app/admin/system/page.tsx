"use client";
import { useState } from "react";
import { useAdmin } from "../../../components/AdminShell";
import { useAppShell } from "../../../components/Shell";
import { api } from "../../../lib/api";
import { errText } from "../../../lib/errors";
import { t } from "../../../lib/i18n";
import { useApi } from "../../../lib/useApi";

interface Settings { signupOpen: boolean; trialDays: number; trialCapacity: number; bkashNumber: string | null; nagadNumber: string | null; bankDetails: string | null; supportPhone: string | null; supportWhatsapp: string | null; supportEmail: string | null; emailReady: boolean }

export default function AdminSystem() {
  const { lang } = useAppShell();
  const editable = useAdmin().abilities.includes("settings");
  const { data: s, error, reload } = useApi<Settings>("/v1/platform/settings");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  if (error) return <div className="error">{error}</div>;
  if (!s) return <div className="empty">{t(lang, "a_loading")}</div>;
  return (
    <>
      <div className="page-head"><h1>{t(lang, "a_system")}</h1></div>
      <form className="form" style={{ maxWidth: 820 }} onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const g = (k: string) => String(f.get(k) ?? "").trim() || null;
        try {
          await api("/v1/platform/settings", { method: "PUT", json: { signupOpen: f.has("signupOpen"), trialDays: Number(g("trialDays")), trialCapacity: Number(g("trialCapacity")), bkashNumber: g("bkashNumber"), nagadNumber: g("nagadNumber"), bankDetails: g("bankDetails"), supportPhone: g("supportPhone"), supportWhatsapp: g("supportWhatsapp"), supportEmail: g("supportEmail") } });
          setMsg({ ok: true, text: t(lang, "a_saved") });
          reload();
        } catch (ex) {
          setMsg({ ok: false, text: errText(lang, ex) });
        }
      }}>
        <fieldset disabled={!editable} style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 14, minWidth: 0 }}>
          <section className="card form" style={{ maxWidth: "none" }}>
            <label className="check"><input type="checkbox" name="signupOpen" defaultChecked={s.signupOpen} />{t(lang, "a_setSignup")}</label>
            <div className="row">
              <label>{t(lang, "a_setTrialDays")}<input name="trialDays" type="number" min={1} max={180} required defaultValue={s.trialDays} /></label>
              <label>{t(lang, "a_setTrialCap")}<input name="trialCapacity" type="number" min={1} max={100000} required defaultValue={s.trialCapacity} /></label>
            </div>
          </section>
          <section className="card form" style={{ maxWidth: "none" }}>
            <h3>{t(lang, "a_setPay")}</h3>
            <div className="row">
              <label>{t(lang, "a_setBkash")}<input name="bkashNumber" maxLength={20} defaultValue={s.bkashNumber ?? ""} /></label>
              <label>{t(lang, "a_setNagad")}<input name="nagadNumber" maxLength={20} defaultValue={s.nagadNumber ?? ""} /></label>
            </div>
            <label>{t(lang, "a_setBank")}<textarea name="bankDetails" rows={3} maxLength={500} defaultValue={s.bankDetails ?? ""} /></label>
          </section>
          <section className="card form" style={{ maxWidth: "none" }}>
            <h3>{t(lang, "a_setContact")}</h3>
            <div className="row">
              <label>{t(lang, "a_setPhone")}<input name="supportPhone" maxLength={20} defaultValue={s.supportPhone ?? ""} /></label>
              <label>{t(lang, "a_setWhatsapp")}<input name="supportWhatsapp" maxLength={20} defaultValue={s.supportWhatsapp ?? ""} /></label>
              <label>{t(lang, "s_email")}<input name="supportEmail" type="email" maxLength={120} defaultValue={s.supportEmail ?? ""} /></label>
            </div>
          </section>
        </fieldset>
        <div className={s.emailReady ? "success" : "notice"}>{t(lang, s.emailReady ? "a_mailOn" : "a_mailOff")}</div>
        {msg && <div className={msg.ok ? "success" : "error"} role="status">{msg.text}</div>}
        {editable && <div className="modal-actions"><button type="submit" className="sc-btn primary">{t(lang, "a_save")}</button></div>}
      </form>
    </>
  );
}
