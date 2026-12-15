"use client";
import { useEffect, useState, type FormEvent } from "react";
import { api } from "../../lib/api";
import { formatDisplayDate, formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { t, type Lang } from "../../lib/i18n";

interface LookupSnapshot {
  clientName: string;
  status: string;
  duePaisa: string;
  monthlyBillPaisa: string;
  expiresOn: string | null;
  companyName: string | null;
  supportPhone: string | null;
  brandColor: string | null;
  defaultLang?: string | null;
}

export default function HostedExpirePage() {
  const [lang, setLang] = useState<Lang>("en");
  const [pppoe, setPppoe] = useState("");
  const [data, setData] = useState<LookupSnapshot | null>(null);
  const [payMethod, setPayMethod] = useState<"bkash_personal" | "nagad_personal" | "gateway">("bkash_personal");
  const [voucherCode, setVoucherCode] = useState("");
  const [trxId, setTrxId] = useState("");
  const [paying, setPaying] = useState(false);
  const [payReceipt, setPayReceipt] = useState<{ paymentId: string; amountPaidPaisa: number; newExpiresOn: string | null } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const saved = window.localStorage.getItem("isp_lang");
    if (saved === "bn" || saved === "en") setLang(saved);
    const qPppoe = new URLSearchParams(window.location.search).get("pppoe");
    if (qPppoe) setPppoe(qPppoe);
  }, []);

  const switchLang = (next: Lang) => {
    setLang(next);
    if (typeof window !== "undefined") window.localStorage.setItem("isp_lang", next);
  };

  async function lookup(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setData(null);
    setPayReceipt(null);
    try {
      const slug = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("slug") ?? "" : "";
      const r = await api<LookupSnapshot>(`/v1/public/expire-lookup?pppoe=${encodeURIComponent(pppoe.trim())}&slug=${encodeURIComponent(slug)}`);
      setData(r);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "notFoundError"));
    }
  }

  async function quickPay(payMode: "recharge" | "due") {
    if (!pppoe.trim() || paying) return;
    setPaying(true);
    setErr(null);
    setPayReceipt(null);
    try {
      const slug = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("slug") ?? "" : "";
      const r = await api<{
        ok: boolean;
        paymentId: string;
        amountPaidPaisa: number;
        newExpiresOn: string | null;
        snapshot: LookupSnapshot;
      }>("/v1/public/expire-pay", {
        method: "POST",
        json: {
          pppoe: pppoe.trim(),
          slug,
          method: payMethod,
          payMode,
          ...(voucherCode.trim() ? { voucherCode: voucherCode.trim() } : {}),
          ...(trxId.trim() ? { trxId: trxId.trim() } : {}),
        },
      });
      if (r.snapshot && r.snapshot.clientName) setData(r.snapshot);
      setPayReceipt({ paymentId: r.paymentId, amountPaidPaisa: r.amountPaidPaisa, newExpiresOn: r.newExpiresOn });
      setVoucherCode("");
      setTrxId("");
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    } finally {
      setPaying(false);
    }
  }

  return (
    <main style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 24, background: "var(--bg)" }}>
      <div className="card" style={{ width: "min(500px, 95vw)", padding: 24, borderTop: `5px solid ${data?.brandColor || "#0f9d58"}` }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, marginBottom: 12 }}>
          <div>
            <h2 style={{ margin: 0 }}>{data?.companyName || "AutoNovaQ ISP"}</h2>
            <div style={{ fontSize: 12.5, color: "var(--muted)" }}>{t(lang, "expirePortalSubtitle")}</div>
          </div>
          <div className="lang-pill">
            <button type="button" className={lang === "en" ? "active" : ""} onClick={() => switchLang("en")}>EN</button>
            <button type="button" className={lang === "bn" ? "active" : ""} onClick={() => switchLang("bn")}>বাংলা</button>
          </div>
        </div>

        <form className="form" style={{ maxWidth: "100%" }} onSubmit={lookup}>
          <label>{t(lang, "pppoeUsername")}
            <input required value={pppoe} onChange={(e) => setPppoe(e.target.value)} placeholder="user_expired" />
          </label>
          <button type="submit" className="sc-btn primary">{t(lang, "checkConnectionBillBtn")}</button>
        </form>

        {err && <div className="banner danger" style={{ marginTop: 12 }}>{err}</div>}
        {payReceipt && (
          <div className="notice" style={{ marginTop: 12 }}>
            <strong>{t(lang, "paymentSuccessReceipt")} ✓</strong> · {formatMoney(payReceipt.amountPaidPaisa, lang)} ·{" "}
            {t(lang, "expireDate")}: <strong>{formatDisplayDate(payReceipt.newExpiresOn, lang)}</strong> ·{" "}
            <code>{payReceipt.paymentId.slice(0, 8)}</code>
          </div>
        )}

        {data && (
          <div style={{ marginTop: 16, paddingTop: 14, borderTop: "1px solid var(--line)", display: "grid", gap: 8 }}>
            <div>
              <strong>{data.clientName}</strong> ·{" "}
              <span className={`pill ${data.status === "expired" ? "red" : "green"}`}>{formatStatusLabel(data.status, lang)}</span>
            </div>
            <div>{t(lang, "monthlyBillLabel")}: <strong>{formatMoney(data.monthlyBillPaisa, lang)}</strong></div>
            <div>{t(lang, "dueBucketLabel")}: <strong style={{ color: Number(data.duePaisa) > 0 ? "var(--red)" : "var(--green-600)" }}>{formatMoney(data.duePaisa, lang)}</strong></div>
            <div>{t(lang, "expireDate")}: <strong>{formatDisplayDate(data.expiresOn, lang)}</strong></div>
            {data.supportPhone && (
              <div style={{ fontSize: 13, color: "var(--muted)" }}>
                {t(lang, "supportContactLabel")}: <strong>{formatNum(data.supportPhone, lang)}</strong>
              </div>
            )}

            <div style={{ marginTop: 10, padding: 12, borderRadius: 10, border: "1px solid var(--line)", background: "var(--surface2)", display: "grid", gap: 8 }}>
              <strong style={{ fontSize: 13.5 }}>{t(lang, "quickPayTitle")}</strong>
              <label style={{ fontSize: 12.5 }}>{t(lang, "paymentMethodLabel")}
                <select value={payMethod} onChange={(e) => setPayMethod(e.target.value as any)}>
                  <option value="bkash_personal">{t(lang, "bkashPersonalOpt")}</option>
                  <option value="nagad_personal">{t(lang, "nagadPersonalOpt")}</option>
                  <option value="gateway">{t(lang, "gatewayMethodOpt")}</option>
                </select>
              </label>
              <div className="wiz-grid">
                <label style={{ fontSize: 12.5 }}>{t(lang, "voucherCodeFieldLabel")}
                  <input value={voucherCode} onChange={(e) => setVoucherCode(e.target.value)} placeholder="ANQ..." />
                </label>
                <label style={{ fontSize: 12.5 }}>{t(lang, "trxIdLabel")}
                  <input value={trxId} onChange={(e) => setTrxId(e.target.value)} placeholder="TrxID" />
                </label>
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button type="button" className="sc-btn primary" disabled={paying} onClick={() => quickPay("recharge")}>
                  {paying ? t(lang, "saving") : `${t(lang, "payNowBtn")} (${formatMoney(data.monthlyBillPaisa, lang)})`}
                </button>
                {Number(data.duePaisa) > 0 && (
                  <button type="button" className="sc-btn" disabled={paying} onClick={() => quickPay("due")}>
                    {t(lang, "payDueOnlyActionBtn")} ({formatMoney(data.duePaisa, lang)})
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
