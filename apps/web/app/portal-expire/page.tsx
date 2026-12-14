"use client";
import { useState, type FormEvent } from "react";
import { api } from "../../lib/api";
import { formatDisplayDate, formatMoney, formatStatusLabel } from "../../lib/format";

export default function HostedExpirePage() {
  const [pppoe, setPppoe] = useState("");
  const [data, setData] = useState<{
    clientName: string;
    status: string;
    duePaisa: string;
    monthlyBillPaisa: string;
    expiresOn: string | null;
    companyName: string | null;
    supportPhone: string | null;
    brandColor: string | null;
  } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function lookup(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setData(null);
    try {
      const slug = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("slug") ?? "" : "";
      const r = await api<NonNullable<typeof data>>(`/v1/public/expire-lookup?pppoe=${encodeURIComponent(pppoe.trim())}&slug=${encodeURIComponent(slug)}`);
      setData(r);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Not found");
    }
  }

  return (
    <main style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 24, background: "var(--bg)" }}>
      <div className="card" style={{ width: "min(460px, 94vw)", padding: 24, borderTop: `5px solid ${data?.brandColor || "#0f9d58"}` }}>
        <h2 style={{ marginTop: 0 }}>{data?.companyName || "AutoNovaQ ISP"} — Connection Status</h2>
        <form className="form" onSubmit={lookup}>
          <label>PPPoE Username
            <input required value={pppoe} onChange={(e) => setPppoe(e.target.value)} placeholder="user_expired" />
          </label>
          <button type="submit" className="sc-btn primary">Check Connection &amp; Bill</button>
        </form>
        {err && <div className="banner danger" style={{ marginTop: 12 }}>{err}</div>}
        {data && (
          <div style={{ marginTop: 16, paddingTop: 12, borderTop: "1px solid var(--line)", display: "grid", gap: 6 }}>
            <div><strong>{data.clientName}</strong> · <span className={`pill ${data.status === "expired" ? "red" : "green"}`}>{formatStatusLabel(data.status, "en")}</span></div>
            <div>Monthly Bill: <strong>{formatMoney(data.monthlyBillPaisa, "en")}</strong></div>
            <div>Due: <strong style={{ color: "var(--red)" }}>{formatMoney(data.duePaisa, "en")}</strong></div>
            <div>Expire Date: <strong>{formatDisplayDate(data.expiresOn, "en")}</strong></div>
            {data.supportPhone && <div style={{ fontSize: 13, color: "var(--muted)" }}>Support: <strong>{data.supportPhone}</strong></div>}
          </div>
        )}
      </div>
    </main>
  );
}
