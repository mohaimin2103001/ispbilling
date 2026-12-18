"use client";
import { smsInfo } from "@isp/domain";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDateTime, formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";

interface WalletInfo {
  balancePaisa: number;
  ratePaisa: number;
  voiceRatePaisa: number;
  voiceEnabled: boolean;
  textSpentPaisa: number;
  voiceSpentPaisa: number;
}

interface Msg {
  id: string;
  to: string;
  body: string;
  encoding?: string;
  segments: number;
  costPaisa: string | number;
  status: string;
  createdAt: string;
}

interface SmsTemplateItem {
  key: string;
  body: string;
  isDefault: boolean;
}

interface SmsTemplateVar {
  key: string;
  sample: string;
  labelBn: string;
  labelEn?: string;
}

interface VoiceConfig {
  voiceEnabled: boolean;
  voiceRatePaisa: number;
  audioMode: "system_default" | "uploaded";
  audioFilename: string | null;
  audioMime: string | null;
  audioDataUrl: string | null;
  remindBeforeExpiry: boolean;
  beforeDays: number;
  remindAfterExpiry: boolean;
  afterDays: number;
  dueVoiceEnabled: boolean;
  resellerVoiceEnabled: boolean;
}

interface VoiceLog {
  id: string;
  toPhone: string;
  recipientName: string | null;
  triggerType: string;
  audioSource: string;
  durationSec: number;
  costPaisa: string;
  status: string;
  createdAt: string;
}

export default function SmsPage() {
  const { lang } = useAppShell();
  const [tab, setTab] = useState<"text" | "voice">("text");
  const [wallet, setWallet] = useState<WalletInfo | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [templates, setTemplates] = useState<SmsTemplateItem[]>([]);
  const [vars, setVars] = useState<SmsTemplateVar[]>([]);
  const [voiceCfg, setVoiceCfg] = useState<VoiceConfig>({
    voiceEnabled: false,
    voiceRatePaisa: 60,
    audioMode: "system_default",
    audioFilename: null,
    audioMime: null,
    audioDataUrl: null,
    remindBeforeExpiry: true,
    beforeDays: 3,
    remindAfterExpiry: false,
    afterDays: 2,
    dueVoiceEnabled: false,
    resellerVoiceEnabled: false,
  });
  const [voiceLogs, setVoiceLogs] = useState<VoiceLog[]>([]);

  const [toPhone, setToPhone] = useState("");
  const [body, setBody] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const [selectedTpl, setSelectedTpl] = useState("bill_reminder");
  const [tplBody, setTplBody] = useState("");
  const [tplPreview, setTplPreview] = useState<string | null>(null);

  const [voiceTo, setVoiceTo] = useState("");
  const [voiceName, setVoiceName] = useState("");
  const [voiceTrigger, setVoiceTrigger] = useState<"manual" | "before_expiry" | "after_expiry" | "due_voice" | "reseller_voice">("manual");

  const info = useMemo(() => smsInfo(body), [body]);
  const textRate = wallet?.ratePaisa ?? 40;
  const cost = info.segments * textRate;

  const loadAll = useCallback(() => {
    api<WalletInfo>("/v1/merchant/sms/wallet/summary").then(setWallet).catch(() => {});
    api<{ items: Msg[] }>("/v1/merchant/sms/messages").then((r) => setMsgs(r.items ?? [])).catch(() => {});
    api<{ items: SmsTemplateItem[]; variables: SmsTemplateVar[] }>("/v1/merchant/sms/templates")
      .then((r) => {
        const list = r.items ?? [];
        setTemplates(list);
        setVars(r.variables ?? []);
        const pick = list.find((x) => x.key === selectedTpl) ?? list[0];
        if (pick) {
          setSelectedTpl(pick.key);
          setTplBody(pick.body);
        }
      })
      .catch(() => {});
    api<VoiceConfig>("/v1/merchant/sms/voice/config").then(setVoiceCfg).catch(() => {});
    api<{ items: VoiceLog[] }>("/v1/merchant/sms/voice/logs").then((r) => setVoiceLogs(r.items ?? [])).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const handleSelectTpl = (key: string) => {
    setSelectedTpl(key);
    const found = templates.find((x) => x.key === key);
    if (found) {
      setTplBody(found.body);
      setTplPreview(null);
    }
  };

  async function sendText(e: FormEvent) {
    e.preventDefault();
    setNote(null);
    setErr(null);
    try {
      await api("/v1/merchant/sms/send", { method: "POST", json: { to: toPhone, body } });
      setBody("");
      setToPhone("");
      setNote(t(lang, "queuedForSendMsg"));
      loadAll();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  }

  async function previewTemplate() {
    if (!tplBody.trim()) return;
    setErr(null);
    try {
      const r = await api<{ rendered: string }>("/v1/merchant/sms/preview", {
        method: "POST",
        json: { body: tplBody },
      });
      setTplPreview(r.rendered);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  }

  async function saveTemplate(e: FormEvent) {
    e.preventDefault();
    if (!selectedTpl || !tplBody.trim()) return;
    setErr(null);
    setNote(null);
    try {
      await api(`/v1/merchant/sms/templates/${selectedTpl}`, {
        method: "PUT",
        json: { body: tplBody },
      });
      setNote(`${selectedTpl}: ✓`);
      loadAll();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  }

  async function saveVoiceCfg(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setNote(null);
    try {
      await api("/v1/merchant/sms/voice/config", { method: "PUT", json: voiceCfg });
      setNote(t(lang, "savedMsg"));
      loadAll();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  }

  async function sendVoice(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setNote(null);
    try {
      await api("/v1/merchant/sms/voice/send", {
        method: "POST",
        json: { to: voiceTo, recipientName: voiceName || undefined, triggerType: voiceTrigger },
      });
      setVoiceTo("");
      setVoiceName("");
      setNote(t(lang, "queuedForSendMsg"));
      loadAll();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  }

  return (
    <Shell>
      <div className="toolbar" style={{ marginBottom: 14, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "smsNav")}</h2>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className={`sc-btn ${tab === "text" ? "primary" : ""}`} onClick={() => setTab("text")}>{t(lang, "smsTextTab")}</button>
          <button type="button" className={`sc-btn ${tab === "voice" ? "primary" : ""}`} onClick={() => setTab("voice")}>{t(lang, "smsVoiceTab")}</button>
        </div>
      </div>

      <div className="stats" style={{ marginBottom: 14 }}>
        <div className="stat">
          <div className="label">{t(lang, "smsBalanceCard")}</div>
          <div className="num" style={{ color: (wallet?.balancePaisa ?? 0) <= 0 ? "var(--red)" : "var(--green-600)" }}>
            {wallet ? formatMoney(wallet.balancePaisa, lang, { decimals: true }) : "…"}
          </div>
        </div>
        <div className="stat">
          <div className="label">{t(lang, "perSmsCard")}</div>
          <div className="num">{formatMoney(textRate, lang, { decimals: true })}</div>
        </div>
        <div className="stat">
          <div className="label">{t(lang, "voiceRateCard")}</div>
          <div className="num">{formatMoney(wallet?.voiceRatePaisa ?? voiceCfg.voiceRatePaisa, lang, { decimals: true })}</div>
        </div>
        <div className="stat">
          <div className="label">{t(lang, "textSpentCard")}</div>
          <div className="num">{formatMoney(wallet?.textSpentPaisa ?? 0, lang, { decimals: true })}</div>
        </div>
        <div className="stat">
          <div className="label">{t(lang, "voiceSpentCard")}</div>
          <div className="num">{formatMoney(wallet?.voiceSpentPaisa ?? 0, lang, { decimals: true })}</div>
        </div>
      </div>

      {wallet && wallet.balancePaisa <= 0 && (
        <div className="banner danger" style={{ marginBottom: 14 }}>
          {t(lang, "smsZeroBalanceStopNote")}
        </div>
      )}
      {note && <div className="notice" style={{ marginBottom: 12 }}>{note}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      {tab === "text" && (
        <>
          <div className="grid-2" style={{ marginBottom: 16 }}>
            <form className="card form" onSubmit={sendText} style={{ maxWidth: "100%" }}>
              <h3 style={{ margin: 0 }}>{t(lang, "sendSmsTitle")}</h3>
              <label>{t(lang, "phone")}
                <input value={toPhone} onChange={(e) => setToPhone(e.target.value)} inputMode="tel" placeholder="017XXXXXXXX" required />
              </label>
              <label>{t(lang, "messageLabel")}
                <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={4} required style={{ width: "100%" }} />
              </label>
              <div style={{ color: "var(--muted)", fontSize: 13 }}>
                {info.encoding} · {formatNum(info.chars, lang)} {t(lang, "charsUnit")} · {formatNum(info.segments, lang)} {t(lang, "segmentUnitLabel")} · {t(lang, "costLabel")}: <strong>{formatMoney(cost, lang, { decimals: true })}</strong>
              </div>
              {wallet && wallet.balancePaisa <= 0 && (
                <div style={{ color: "var(--red)", fontSize: 12.5 }}>{t(lang, "smsZeroDisabledHint")}</div>
              )}
              <button className="sc-btn primary" type="submit" disabled={(wallet?.balancePaisa ?? 0) <= 0 || !body.trim()}>{t(lang, "sendBtn")}</button>
            </form>

            <form className="card form" onSubmit={saveTemplate} style={{ maxWidth: "100%" }}>
              <h3 style={{ margin: 0 }}>{t(lang, "smsTemplatesTitle")}</h3>
              <label>{t(lang, "templateSelectLabel")}
                <select value={selectedTpl} onChange={(e) => handleSelectTpl(e.target.value)}>
                  {templates.map((it) => (
                    <option key={it.key} value={it.key}>{it.key}{it.isDefault ? "" : " ★"}</option>
                  ))}
                </select>
              </label>
              <label>{t(lang, "messageLabel")}
                <textarea value={tplBody} onChange={(e) => setTplBody(e.target.value)} rows={4} style={{ width: "100%" }} />
              </label>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", fontSize: 12 }}>
                {vars.map((v) => (
                  <button
                    key={v.key}
                    type="button"
                    className="sc-btn"
                    style={{ minHeight: 26, padding: "2px 8px", fontSize: 11.5 }}
                    onClick={() => setTplBody((prev) => `${prev}${prev ? " " : ""}{${v.key}}`)}
                    title={v.sample}
                  >
                    {`{${v.key}}`} — {lang === "bn" ? v.labelBn : (v.labelEn ?? v.labelBn)}
                  </button>
                ))}
              </div>
              {tplPreview && (
                <div className="notice" style={{ fontSize: 13 }}>{tplPreview}</div>
              )}
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button type="button" className="sc-btn" disabled={!tplBody.trim()} onClick={previewTemplate}>{t(lang, "smsPreviewBtn")}</button>
                <button type="submit" className="sc-btn primary" disabled={!tplBody.trim()}>{t(lang, "smsSaveTemplateBtn")}</button>
              </div>
            </form>
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "dateCol")}</th>
                  <th>{t(lang, "numberCol")}</th>
                  <th>{t(lang, "messageLabel")}</th>
                  <th>{t(lang, "segmentCol")}</th>
                  <th>{t(lang, "costLabel")}</th>
                  <th>{t(lang, "statusCol")}</th>
                </tr>
              </thead>
              <tbody>
                {msgs.map((m) => (
                  <tr key={m.id}>
                    <td style={{ whiteSpace: "nowrap", fontSize: 12 }}>{formatDateTime(m.createdAt, lang)}</td>
                    <td>{formatNum(m.to, lang)}</td>
                    <td style={{ maxWidth: 420 }}>{m.body}</td>
                    <td>{formatNum(m.segments, lang)}</td>
                    <td>{formatMoney(Number(m.costPaisa), lang, { decimals: true })}</td>
                    <td><span className={`pill ${m.status === "sent" ? "green" : m.status === "failed" ? "red" : "amber"}`}>{formatStatusLabel(m.status, lang)}</span></td>
                  </tr>
                ))}
                {msgs.length === 0 && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === "voice" && (
        <>
          <div className="banner" style={{ marginBottom: 14 }}>{t(lang, "voicePolicyNote")}</div>
          <div className="grid-2" style={{ marginBottom: 16 }}>
            <form className="card form" onSubmit={saveVoiceCfg} style={{ maxWidth: "100%" }}>
              <h3 style={{ margin: 0 }}>{t(lang, "smsVoiceTab")}</h3>
              <label style={{ display: "flex", alignItems: "center", gap: 8, flexDirection: "row" }}>
                <input type="checkbox" style={{ width: "auto" }} checked={voiceCfg.voiceEnabled} onChange={(e) => setVoiceCfg({ ...voiceCfg, voiceEnabled: e.target.checked })} />
                <span>{t(lang, "voiceEnabledToggleLabel")}</span>
              </label>

              <label>{t(lang, "voiceAudioModeLabel")}
                <select value={voiceCfg.audioMode} onChange={(e) => setVoiceCfg({ ...voiceCfg, audioMode: e.target.value as "system_default" | "uploaded" })}>
                  <option value="system_default">{t(lang, "voiceSystemDefaultOpt")}</option>
                  <option value="uploaded">{t(lang, "voiceUploadedOpt")}{voiceCfg.audioFilename ? ` (${voiceCfg.audioFilename})` : ""}</option>
                </select>
              </label>

              <label>{t(lang, "voiceUploadAudioLabel")}
                <input
                  type="file"
                  accept="audio/*"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (!f) return;
                    const reader = new FileReader();
                    reader.onload = () => setVoiceCfg((prev) => ({
                      ...prev,
                      audioMode: "uploaded",
                      audioFilename: f.name,
                      audioMime: f.type || "audio/mpeg",
                      audioDataUrl: String(reader.result ?? ""),
                    }));
                    reader.readAsDataURL(f);
                  }}
                />
              </label>

              {voiceCfg.audioDataUrl && (
                <audio controls src={voiceCfg.audioDataUrl} style={{ width: "100%" }} />
              )}

              <div className="wiz-grid">
                <label style={{ display: "flex", alignItems: "center", gap: 8, flexDirection: "row" }}>
                  <input type="checkbox" style={{ width: "auto" }} checked={voiceCfg.remindBeforeExpiry} onChange={(e) => setVoiceCfg({ ...voiceCfg, remindBeforeExpiry: e.target.checked })} />
                  <span>{t(lang, "voiceBeforeExpLabel")}</span>
                </label>
                <label>{t(lang, "voiceDaysLabel")}
                  <select value={voiceCfg.beforeDays} onChange={(e) => setVoiceCfg({ ...voiceCfg, beforeDays: Number(e.target.value) })}>
                    {[1, 2, 3, 4, 5, 6, 7].map((d) => <option key={d} value={d}>{formatNum(d, lang)}</option>)}
                  </select>
                </label>
              </div>

              <div className="wiz-grid">
                <label style={{ display: "flex", alignItems: "center", gap: 8, flexDirection: "row" }}>
                  <input type="checkbox" style={{ width: "auto" }} checked={voiceCfg.remindAfterExpiry} onChange={(e) => setVoiceCfg({ ...voiceCfg, remindAfterExpiry: e.target.checked })} />
                  <span>{t(lang, "voiceAfterExpLabel")}</span>
                </label>
                <label>{t(lang, "voiceDaysLabel")}
                  <select value={voiceCfg.afterDays} onChange={(e) => setVoiceCfg({ ...voiceCfg, afterDays: Number(e.target.value) })}>
                    {[1, 2, 3, 4, 5, 6, 7].map((d) => <option key={d} value={d}>{formatNum(d, lang)}</option>)}
                  </select>
                </label>
              </div>

              <div className="wiz-grid">
                <label style={{ display: "flex", alignItems: "center", gap: 8, flexDirection: "row" }}>
                  <input type="checkbox" style={{ width: "auto" }} checked={voiceCfg.dueVoiceEnabled} onChange={(e) => setVoiceCfg({ ...voiceCfg, dueVoiceEnabled: e.target.checked })} />
                  <span>{t(lang, "voiceDueToggleLabel")}</span>
                </label>
                <label style={{ display: "flex", alignItems: "center", gap: 8, flexDirection: "row" }}>
                  <input type="checkbox" style={{ width: "auto" }} checked={voiceCfg.resellerVoiceEnabled} onChange={(e) => setVoiceCfg({ ...voiceCfg, resellerVoiceEnabled: e.target.checked })} />
                  <span>{t(lang, "voiceResellerToggleLabel")}</span>
                </label>
              </div>

              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
                <button
                  type="button"
                  className="sc-btn"
                  onClick={async () => {
                    setErr(null);
                    setNote(null);
                    try {
                      const r = await api<{ sent: number; stoppedReason?: string | null }>("/v1/merchant/sms/voice/run-reminders", { method: "POST" });
                      setNote(`${t(lang, "voiceRunRemindersBtn")}: ${formatNum(r.sent, lang)}${r.stoppedReason ? ` (${r.stoppedReason})` : ""}`);
                      loadAll();
                    } catch (ex) {
                      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
                    }
                  }}
                >
                  {t(lang, "voiceRunRemindersBtn")}
                </button>
              </div>
            </form>

            <form className="card form" onSubmit={sendVoice} style={{ maxWidth: "100%" }}>
              <h3 style={{ margin: 0 }}>{t(lang, "voiceSendTestTitle")}</h3>
              <label>{t(lang, "phone")}
                <input value={voiceTo} onChange={(e) => setVoiceTo(e.target.value)} placeholder="017XXXXXXXX" required />
              </label>
              <label>{t(lang, "nameCol")}
                <input value={voiceName} onChange={(e) => setVoiceName(e.target.value)} />
              </label>
              <label>{t(lang, "voiceTriggerCol")}
                <select value={voiceTrigger} onChange={(e) => setVoiceTrigger(e.target.value as typeof voiceTrigger)}>
                  <option value="manual">{t(lang, "voiceSendTestTitle")}</option>
                  <option value="before_expiry">{t(lang, "voiceBeforeExpLabel")}</option>
                  <option value="after_expiry">{t(lang, "voiceAfterExpLabel")}</option>
                  <option value="due_voice">{t(lang, "voiceDueToggleLabel")}</option>
                  <option value="reseller_voice">{t(lang, "voiceResellerToggleLabel")}</option>
                </select>
              </label>
              <div style={{ color: "var(--muted)", fontSize: 13 }}>
                {t(lang, "costLabel")}: <strong>{formatMoney(wallet?.voiceRatePaisa ?? voiceCfg.voiceRatePaisa, lang, { decimals: true })}</strong>
              </div>
              {(!voiceCfg.voiceEnabled || (wallet?.balancePaisa ?? 0) <= 0) && (
                <div style={{ color: "var(--red)", fontSize: 12.5 }}>
                  {(wallet?.balancePaisa ?? 0) <= 0 ? t(lang, "smsZeroDisabledHint") : t(lang, "voicePolicyNote")}
                </div>
              )}
              <button type="submit" className="sc-btn primary" disabled={!voiceCfg.voiceEnabled || (wallet?.balancePaisa ?? 0) <= 0}>{t(lang, "sendBtn")}</button>
            </form>
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "dateCol")}</th>
                  <th>{t(lang, "numberCol")}</th>
                  <th>{t(lang, "nameCol")}</th>
                  <th>{t(lang, "voiceTriggerCol")}</th>
                  <th>{t(lang, "voiceAudioCol")}</th>
                  <th>{t(lang, "voiceDurationCol")}</th>
                  <th>{t(lang, "costLabel")}</th>
                  <th>{t(lang, "statusCol")}</th>
                </tr>
              </thead>
              <tbody>
                {voiceLogs.map((vl) => (
                  <tr key={vl.id}>
                    <td style={{ whiteSpace: "nowrap", fontSize: 12 }}>{formatDateTime(vl.createdAt, lang)}</td>
                    <td>{formatNum(vl.toPhone, lang)}</td>
                    <td>{vl.recipientName ?? "—"}</td>
                    <td><code>{vl.triggerType}</code></td>
                    <td>{vl.audioSource}</td>
                    <td>{formatNum(vl.durationSec, lang)}s</td>
                    <td>{formatMoney(Number(vl.costPaisa), lang, { decimals: true })}</td>
                    <td><span className={`pill ${vl.status === "answered" ? "green" : vl.status === "failed" ? "red" : "amber"}`}>{formatStatusLabel(vl.status, lang)}</span></td>
                  </tr>
                ))}
                {voiceLogs.length === 0 && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Shell>
  );
}
