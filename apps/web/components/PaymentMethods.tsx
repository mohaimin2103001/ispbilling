"use client";
import { useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { errText } from "../lib/errors";
import { formatDateTime, formatNum } from "../lib/format";
import { t, tf, type DictKey, type Lang } from "../lib/i18n";
import { useApi } from "../lib/useApi";
import { Icon } from "./Icon";
import { SectionTrash } from "./SectionTrash";
import { Modal } from "./ui";

interface Method {
  provider: string; kind: "online" | "manual"; needs: string[]; optional: string[]; added: boolean; enabled: boolean; sandbox: boolean;
  savedKeys: string[]; complete: boolean; accountName: string | null; accountNumber: string | null; instructions: string | null; qrDataUrl: string | null;
}
interface SendNumber { id: string; provider: "bkash" | "nagad" | "rocket"; phoneNumber: string; label: string; active: boolean }
interface Data { gatewayAccessEnabled: boolean; gateways: Method[]; sendMoneyNumbers: SendNumber[]; autoMatch: { on: boolean; lastAt: string | null } }

/** Company names are the same in both languages. */
export const PAY_NAMES: Record<string, string> = {
  bkash: "bKash", nagad: "Nagad", rocket: "Rocket", upay: "Upay", sslcommerz: "SSLCommerz", shurjopay: "ShurjoPay", aamarpay: "aamarPay", bangla_qr: "Bangla QR",
};
const PATH = "/v1/merchant/settings/payment";

/** What a method really does today. Nothing is called automatic that is not. */
function state(m: Method): { key: DictKey; color: string } {
  if (!m.added) return { key: "pm_st_none", color: "gray" };
  if (!m.complete) return { key: "pm_st_part", color: "amber" };
  if (m.kind === "online") return { key: "pm_st_saved", color: "amber" };
  return m.enabled ? { key: "pm_st_shown", color: "green" } : { key: "pm_st_off", color: "gray" };
}

export function PaymentMethods({ lang, canEdit }: { lang: Lang; canEdit: boolean }) {
  const { data, error, reload } = useApi<Data>(PATH);
  const [edit, setEdit] = useState<Method | null>(null);
  const [num, setNum] = useState<SendNumber | "new" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setErr(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setErr(errText(lang, e));
    }
  };
  if (!data) return error ? <div className="error">{error}</div> : null;
  const list = (kind: "online" | "manual") => data.gateways.filter((m) => m.kind === kind).map((m) => {
    const s = state(m);
    const locked = kind === "online" && !data.gatewayAccessEnabled;
    return (
      <div key={m.provider} style={{ padding: "12px 15px", borderTop: "1px solid var(--line)", display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <div><strong>{PAY_NAMES[m.provider]}</strong>{m.accountNumber && <div className="hint">{formatNum(m.accountNumber, lang)}</div>}{m.accountName && <div className="hint">{m.accountName}</div>}<div style={{ marginTop: 4 }}><span className={`pill ${s.color}`}>{t(lang, s.key)}</span></div></div>
        {canEdit && !locked && (
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {m.added && m.complete && <button type="button" className="sc-btn" aria-pressed={m.enabled} onClick={() => void run(() => api(`${PATH}/gateway/${m.provider}`, { method: "PUT", json: { enabled: !m.enabled } }))}>{t(lang, m.enabled ? "ac_turnOff" : "ac_turnOn")}</button>}
            <button type="button" className={`sc-btn${m.added ? "" : " primary"}`} onClick={() => setEdit(m)}>{t(lang, m.added ? "editBtn" : "pm_add")}</button>
            {m.added && <button type="button" className="sc-btn danger" onClick={() => window.confirm(tf(lang, "pm_delAsk", { n: PAY_NAMES[m.provider]! })) && void run(() => api(`${PATH}/gateway/${m.provider}`, { method: "DELETE" }))}>{t(lang, "deleteBtn")}</button>}
          </div>
        )}
      </div>
    );
  });
  const auto = data.autoMatch;
  return (
    <>
      <div className="page-head" style={{ marginBottom: 12 }}><p style={{ margin: 0 }}>{t(lang, "pm_lead")}</p>{canEdit && <SectionTrash section="settings" lang={lang} onRestored={reload} />}</div>
      {err && <div className="error" role="alert" style={{ marginBottom: 12 }}>{err}</div>}
      <div className="grid-2" style={{ marginTop: 0 }}>
        <section className="rs-group" style={{ marginBottom: 0 }}>
          <div className="rs-group-head"><strong>{t(lang, "pm_send")}</strong>{canEdit && <button type="button" className="sc-btn" onClick={() => setNum("new")}><Icon name="plus" size={15} /> {t(lang, "pm_numAdd")}</button>}</div>
          <div style={{ padding: "12px 15px" }}>
            <span className={`pill ${auto.on ? "green" : "amber"}`}>{t(lang, auto.on ? "pm_auto" : "pm_notAuto")}</span>
            <p className="hint" style={{ margin: "7px 0 0" }}>{t(lang, auto.on ? "pm_autoText" : "pm_notAutoText")}{auto.lastAt && ` ${tf(lang, "pm_lastHeard", { d: formatDateTime(auto.lastAt, lang) })}`}</p>
          </div>
          {data.sendMoneyNumbers.map((s) => (
            <div key={s.id} style={{ padding: "11px 15px", borderTop: "1px solid var(--line)", display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              <div><strong>{PAY_NAMES[s.provider]}</strong> {formatNum(s.phoneNumber, lang)} {!s.active && <span className="pill gray">{t(lang, "pm_st_off")}</span>}{s.label && <div className="hint">{s.label}</div>}</div>
              {canEdit && (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <button type="button" className="sc-btn" onClick={() => void run(() => api(`${PATH}/send-money/${s.id}`, { method: "PATCH", json: { active: !s.active } }))}>{t(lang, s.active ? "ac_turnOff" : "ac_turnOn")}</button>
                  <button type="button" className="sc-btn" onClick={() => setNum(s)}>{t(lang, "editBtn")}</button>
                  <button type="button" className="sc-btn danger" onClick={() => window.confirm(tf(lang, "pm_numDel", { n: `${PAY_NAMES[s.provider]} ${formatNum(s.phoneNumber, lang)}` })) && void run(() => api(`${PATH}/send-money/${s.id}`, { method: "DELETE" }))}>{t(lang, "deleteBtn")}</button>
                </div>
              )}
            </div>
          ))}
        </section>
        <section className="rs-group" style={{ marginBottom: 0 }}>
          <div className="rs-group-head"><strong>{t(lang, "pm_manual")}</strong></div>
          <p className="hint" style={{ margin: 0, padding: "12px 15px" }}>{t(lang, "pm_manualLead")}</p>
          {list("manual")}
        </section>
        <section className="rs-group" style={{ marginBottom: 0 }}>
          <div className="rs-group-head"><strong>{t(lang, "pm_online")}</strong></div>
          <p className="hint" style={{ margin: 0, padding: "12px 15px" }}>{t(lang, data.gatewayAccessEnabled ? "pm_onlineLead" : "gatewayDisabledMsg")}</p>
          {list("online")}
        </section>
      </div>
      {edit && <MethodForm lang={lang} m={edit} onClose={() => setEdit(null)} onSaved={() => (setEdit(null), reload())} />}
      {num && <NumberForm lang={lang} s={num === "new" ? null : num} onClose={() => setNum(null)} onSaved={() => (setNum(null), reload())} />}
    </>
  );
}

function useSave(lang: Lang, onSaved: () => void) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return {
    busy, err, setErr,
    save: async (e: FormEvent, fn: () => Promise<unknown>) => {
      e.preventDefault();
      setBusy(true);
      setErr(null);
      try {
        await fn();
        onSaved();
      } catch (ex) {
        setErr(errText(lang, ex));
        setBusy(false);
      }
    },
  };
}
const Actions = ({ lang, busy, onClose }: { lang: Lang; busy: boolean; onClose: () => void }) => (
  <div className="modal-actions" style={{ marginTop: 0 }}><button type="button" className="sc-btn" onClick={onClose}>{t(lang, "a_cancel")}</button><button type="submit" className="sc-btn primary" disabled={busy}>{t(lang, "a_save")}</button></div>
);

function MethodForm({ lang, m, onClose, onSaved }: { lang: Lang; m: Method; onClose: () => void; onSaved: () => void }) {
  const { busy, err, setErr, save } = useSave(lang, onSaved);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [f, setF] = useState({ enabled: m.added ? m.enabled : m.kind === "manual", sandbox: m.sandbox, accountName: m.accountName ?? "", accountNumber: m.accountNumber ?? "", instructions: m.instructions ?? "", qr: m.qrDataUrl });
  const fields = m.kind === "online" ? [...m.needs, ...m.optional] : [];
  const readQr = (file: File | undefined) => {
    if (!file) return;
    if (file.size > 500_000) return setErr(t(lang, "pm_qrBig"));
    const r = new FileReader();
    r.onload = () => (setErr(null), setF((x) => ({ ...x, qr: String(r.result) })));
    r.readAsDataURL(file);
  };
  return (
    <Modal title={PAY_NAMES[m.provider]!} lang={lang} onClose={onClose}>
      <form className="form" style={{ maxWidth: "none" }} autoComplete="off" onSubmit={(e) => void save(e, () => api(`${PATH}/gateway/${m.provider}`, {
        method: "PUT",
        json: m.kind === "online"
          ? { enabled: f.enabled, sandbox: f.sandbox, credentials: keys }
          : { enabled: f.enabled, accountName: f.accountName, accountNumber: f.accountNumber, instructions: f.instructions, qrDataUrl: f.qr },
      }))}>
        {m.kind === "online" && <p className="hint" style={{ margin: 0 }}>{t(lang, "pm_onlineLead")}</p>}
        {fields.map((k) => (
          <label key={k}>{t(lang, `pm_f_${k}` as DictKey)}{m.optional.includes(k) ? ` (${t(lang, "gf_optional")})` : ""}
            {k.endsWith("Key") && m.provider === "nagad"
              ? <textarea rows={3} spellCheck={false} value={keys[k] ?? ""} onChange={(e) => setKeys({ ...keys, [k]: e.target.value })} placeholder={m.savedKeys.includes(k) ? t(lang, "gf_keep") : ""} />
              : <input spellCheck={false} autoComplete="off" value={keys[k] ?? ""} onChange={(e) => setKeys({ ...keys, [k]: e.target.value })} placeholder={m.savedKeys.includes(k) ? t(lang, "gf_keep") : ""} />}
          </label>
        ))}
        {m.kind === "online" && <><span className="hint">{t(lang, "gf_secret")}</span><label className="check"><input type="checkbox" checked={f.sandbox} onChange={(e) => setF({ ...f, sandbox: e.target.checked })} />{t(lang, "pm_sandbox")}</label></>}
        {m.kind === "manual" && (
          <>
            {m.provider === "bangla_qr" && (
              <label>{t(lang, "pm_qr")}<input type="file" accept="image/png,image/jpeg,image/webp" onChange={(e) => readQr(e.target.files?.[0])} /></label>
            )}
            {f.qr && <img src={f.qr} alt={PAY_NAMES[m.provider]} style={{ width: 170, height: 170, objectFit: "contain", background: "#fff", borderRadius: 10, border: "1px solid var(--line)" }} />}
            {m.provider !== "bangla_qr" && <label>{t(lang, "pm_number")}<input type="tel" required value={f.accountNumber} onChange={(e) => setF({ ...f, accountNumber: e.target.value })} /></label>}
            <label>{t(lang, "pm_name")}<input maxLength={80} value={f.accountName} onChange={(e) => setF({ ...f, accountName: e.target.value })} /></label>
            <label>{t(lang, "pm_instructions")}<textarea rows={3} maxLength={500} value={f.instructions} onChange={(e) => setF({ ...f, instructions: e.target.value })} /></label>
          </>
        )}
        <label className="check"><input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} />{t(lang, m.kind === "online" ? "pm_onOnline" : "pm_on")}</label>
        {err && <div className="error" role="alert">{err}</div>}
        <Actions lang={lang} busy={busy} onClose={onClose} />
      </form>
    </Modal>
  );
}

function NumberForm({ lang, s, onClose, onSaved }: { lang: Lang; s: SendNumber | null; onClose: () => void; onSaved: () => void }) {
  const { busy, err, save } = useSave(lang, onSaved);
  const [f, setF] = useState({ provider: s?.provider ?? "bkash", phoneNumber: s?.phoneNumber ?? "", label: s?.label ?? "" });
  return (
    <Modal title={t(lang, "pm_send")} lang={lang} onClose={onClose}>
      <form className="form" style={{ maxWidth: "none" }} onSubmit={(e) => void save(e, () => api(`${PATH}/send-money${s ? `/${s.id}` : ""}`, { method: s ? "PATCH" : "POST", json: f }))}>
        <label>{t(lang, "gf_company")}<select value={f.provider} onChange={(e) => setF({ ...f, provider: e.target.value as SendNumber["provider"] })}>{(["bkash", "nagad", "rocket"] as const).map((p) => <option key={p} value={p}>{PAY_NAMES[p]}</option>)}</select></label>
        <label>{t(lang, "pm_number")}<input type="tel" required minLength={10} maxLength={20} value={f.phoneNumber} onChange={(e) => setF({ ...f, phoneNumber: e.target.value })} placeholder="01XXXXXXXXX" /></label>
        <label>{t(lang, "pm_label")}<input maxLength={80} value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} /></label>
        {err && <div className="error" role="alert">{err}</div>}
        <Actions lang={lang} busy={busy} onClose={onClose} />
      </form>
    </Modal>
  );
}
