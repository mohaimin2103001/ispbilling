"use client";
import { smsInfo } from "@isp/domain";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

interface Msg { id: string; to: string; body: string; segments: number; costPaisa: string | number; status: string; createdAt: string }
interface SmsTemplateItem { key: string; body: string; isDefault: boolean }
interface SmsTemplateVar { key: string; labelBn: string; sample: string }

export default function SmsPage() {
  const { lang } = useAppShell();
  const wallet = useApi<{ balancePaisa: number; ratePaisa: number }>("/v1/merchant/sms/wallet");
  const msgs = useApi<{ items: Msg[] }>("/v1/merchant/sms/messages");
  const tpls = useApi<{ items: SmsTemplateItem[]; variables: SmsTemplateVar[] }>("/v1/merchant/sms/templates");

  const [body, setBody] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const info = useMemo(() => smsInfo(body), [body]);
  const cost = wallet.data ? info.segments * wallet.data.ratePaisa : 0;

  const [selectedTpl, setSelectedTpl] = useState("expiry_reminder");
  const [tplBody, setTplBody] = useState("");
  const [tplPreview, setTplPreview] = useState<string | null>(null);

  useEffect(() => {
    const found = tpls.data?.items?.find((x) => x.key === selectedTpl);
    if (found) {
      setTplBody(found.body);
      setTplPreview(null);
    }
  }, [selectedTpl, tpls.data]);

  async function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    try {
      await api("/v1/merchant/sms/send", { method: "POST", json: { to: f.get("to"), body } });
      setBody("");
      setNote(t(lang, "queuedForSendMsg"));
      wallet.reload();
      msgs.reload();
    } catch (ex) {
      setNote(`${t(lang, "failedLabel")}: ${(ex as Error).message}`);
    }
  }

  async function previewTemplate() {
    if (!tplBody.trim()) return;
    try {
      const r = await api<{ rendered: string }>("/v1/merchant/sms/preview", {
        method: "POST",
        json: { body: tplBody },
      });
      setTplPreview(r.rendered);
    } catch (ex) {
      setNote(`${t(lang, "failedLabel")}: ${(ex as Error).message}`);
    }
  }

  async function saveTemplate(e: FormEvent) {
    e.preventDefault();
    if (!selectedTpl || !tplBody.trim()) return;
    try {
      await api(`/v1/merchant/sms/templates/${selectedTpl}`, {
        method: "PUT",
        json: { body: tplBody },
      });
      setNote(`${selectedTpl}: ✓`);
      tpls.reload();
    } catch (ex) {
      setNote(`${t(lang, "failedLabel")}: ${(ex as Error).message}`);
    }
  }

  return (
    <Shell>
      <div className="stats">
        <div className="stat"><div className="label">{t(lang, "smsBalanceCard")}</div><div className="num">{wallet.data ? formatMoney(wallet.data.balancePaisa, lang, { decimals: true }) : "…"}</div></div>
        <div className="stat"><div className="label">{t(lang, "perSmsCard")}</div><div className="num">{wallet.data ? formatMoney(wallet.data.ratePaisa, lang, { decimals: true }) : "…"}</div></div>
      </div>

      <form className="card form" onSubmit={send} style={{ marginBottom: 16 }}>
        <label>{t(lang, "phone")}<input name="to" inputMode="tel" required /></label>
        <label>{t(lang, "messageLabel")}<textarea value={body} onChange={(e) => setBody(e.target.value)} rows={3} required style={{ width: "100%" }} /></label>
        <div style={{ color: "var(--muted)" }}>{info.encoding} · {formatNum(info.chars, lang)} {t(lang, "charsUnit")} · {formatNum(info.segments, lang)} {t(lang, "segmentUnitLabel")} · {t(lang, "costLabel")} {formatMoney(cost, lang, { decimals: true })}</div>
        {note && <div className="notice">{note}</div>}
        <button className="sc-btn primary" type="submit">{t(lang, "sendBtn")}</button>
      </form>

      {/* SMS Templates + Bangla Variable Reference + Live Preview */}
      <form className="card form" onSubmit={saveTemplate} style={{ marginBottom: 16 }}>
        <h3>{t(lang, "smsTemplatesTitle")}</h3>
        <label>Template
          <select value={selectedTpl} onChange={(e) => setSelectedTpl(e.target.value)}>
            {(tpls.data?.items ?? []).map((it) => (
              <option key={it.key} value={it.key}>{it.key}{it.isDefault ? "" : " ★"}</option>
            ))}
          </select>
        </label>
        <label>{t(lang, "messageLabel")}
          <textarea value={tplBody} onChange={(e) => setTplBody(e.target.value)} rows={3} style={{ width: "100%" }} />
        </label>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", fontSize: 12 }}>
          {(tpls.data?.variables ?? []).map((v) => (
            <button
              key={v.key}
              type="button"
              className="sc-btn"
              style={{ minHeight: 26, padding: "2px 8px", fontSize: 11.5 }}
              onClick={() => setTplBody((prev) => `${prev}${prev ? " " : ""}{${v.key}}`)}
              title={`${v.labelBn} (${v.sample})`}
            >
              {`{${v.key}}`} — {v.labelBn}
            </button>
          ))}
        </div>
        {tplPreview && (
          <div className="notice" style={{ fontSize: 13 }}>{tplPreview}</div>
        )}
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className="sc-btn" onClick={previewTemplate}>{t(lang, "smsPreviewBtn")}</button>
          <button type="submit" className="sc-btn primary">{t(lang, "smsSaveTemplateBtn")}</button>
        </div>
      </form>

      <div className="table-wrap">
        <table>
          <thead><tr><th>{t(lang, "numberCol")}</th><th>{t(lang, "messageLabel")}</th><th>{t(lang, "segmentCol")}</th><th>{t(lang, "costLabel")}</th><th>{t(lang, "statusCol")}</th></tr></thead>
          <tbody>
            {(msgs.data?.items ?? []).map((m) => (
              <tr key={m.id}><td>{formatNum(m.to, lang)}</td><td>{m.body}</td><td>{formatNum(m.segments, lang)}</td><td>{formatMoney(Number(m.costPaisa), lang, { decimals: true })}</td><td>{formatStatusLabel(m.status, lang)}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}
