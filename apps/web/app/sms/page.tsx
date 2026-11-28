"use client";
import { formatBDT } from "@isp/domain";
import { useMemo, useState, type FormEvent } from "react";
import { smsInfo } from "@isp/domain";
import { Shell } from "../../components/Shell";
import { api } from "../../lib/api";
import { useApi } from "../../lib/useApi";

interface Msg { id: string; to: string; body: string; segments: number; costPaisa: string | number; status: string; createdAt: string }

export default function SmsPage() {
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
      setNote("পাঠানোর জন্য জমা হয়েছে");
      wallet.reload();
      msgs.reload();
    } catch (ex) {
      setNote(`ব্যর্থ: ${(ex as Error).message}`);
    }
  }

  return (
    <Shell>
      <div className="stats">
        <div className="stat"><div className="label">SMS ব্যালেন্স</div><div className="num">{wallet.data ? formatBDT(wallet.data.balancePaisa, { decimals: true }) : "…"}</div></div>
        <div className="stat"><div className="label">প্রতি SMS (segment)</div><div className="num">{wallet.data ? formatBDT(wallet.data.ratePaisa, { decimals: true }) : "…"}</div></div>
      </div>
      <form className="card form" onSubmit={send} style={{ marginBottom: 16 }}>
        <label>মোবাইল<input name="to" inputMode="tel" required /></label>
        <label>বার্তা<textarea value={body} onChange={(e) => setBody(e.target.value)} rows={3} required style={{ width: "100%" }} /></label>
        <div style={{ color: "var(--muted)" }}>{info.encoding} · {info.chars} অক্ষর · {info.segments} segment · খরচ {formatBDT(cost, { decimals: true })}</div>
        {note && <div className="notice">{note}</div>}
        <button className="sc-btn primary" type="submit">পাঠান</button>
      </form>
      <div className="table-wrap">
        <table>
          <thead><tr><th>নম্বর</th><th>বার্তা</th><th>Seg</th><th>খরচ</th><th>স্ট্যাটাস</th></tr></thead>
          <tbody>
            {(msgs.data?.items ?? []).map((m) => (
              <tr key={m.id}><td>{m.to}</td><td>{m.body}</td><td>{m.segments}</td><td>{formatBDT(Number(m.costPaisa), { decimals: true })}</td><td>{m.status}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}
