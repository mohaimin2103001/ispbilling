"use client";
import { smsInfo } from "@isp/domain";
import { useMemo, useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

interface Msg { id: string; to: string; body: string; segments: number; costPaisa: string | number; status: string; createdAt: string }

export default function SmsPage() {
  const { lang } = useAppShell();
  const wallet = useApi<{ balancePaisa: number; ratePaisa: number }>("/v1/merchant/sms/wallet");
  const msgs = useApi<{ items: Msg[] }>("/v1/merchant/sms/messages");
  const [body, setBody] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const info = useMemo(() => smsInfo(body), [body]);
  const cost = wallet.data ? info.segments * wallet.data.ratePaisa : 0;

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
