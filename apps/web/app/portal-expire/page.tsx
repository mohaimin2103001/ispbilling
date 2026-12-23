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
  const [portalTickets, setPortalTickets] = useState<{ id: string; ticketNo: string; subject: string; status: string; topic: string; team: string | null; messages: { id: string; body: string; createdAt: string }[] }[]>([]);
  const [portalTopics, setPortalTopics] = useState<{ id: string; name: string; team: string; slaHours: number }[]>([]);
  const [portalTopicId, setPortalTopicId] = useState("");
  const [portalSubject, setPortalSubject] = useState("");
  const [portalBody, setPortalBody] = useState("");
  const [portalReplyText, setPortalReplyText] = useState<Record<string, string>>({});
  const [tunnelReq, setTunnelReq] = useState<{
    sessionId: string;
    companyName: string;
    requestedByName: string;
    requestedByRole: string;
    reason: string | null;
    status: string;
    agentToken: string;
    gatewayIp: string | null;
    expiresAt: string;
  } | null>(null);
  const [tunnelGateway, setTunnelGateway] = useState("192.168.0.1");
  const [tunnelBusy, setTunnelBusy] = useState(false);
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

  async function loadPortalTickets(username: string) {
    if (!username) return;
    try {
      const r = await api<{ allowTickets: boolean; topics: typeof portalTopics; items: typeof portalTickets }>(
        `/v1/public/portal-tickets?pppoe=${encodeURIComponent(username)}`,
      );
      setPortalTopics(r.topics ?? []);
      setPortalTickets(r.items ?? []);
      if (r.topics?.[0] && !portalTopicId) setPortalTopicId(r.topics[0].id);
    } catch {
      setPortalTickets([]);
    }
  }

  async function loadTunnelPending(username: string) {
    if (!username) return;
    try {
      const slug = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("slug") ?? "" : "";
      const r = await api<{ session: typeof tunnelReq }>(
        `/v1/public/remote-tunnel/pending?pppoe=${encodeURIComponent(username)}${slug ? `&slug=${encodeURIComponent(slug)}` : ""}`,
      );
      setTunnelReq(r.session ?? null);
      if (r.session?.gatewayIp) setTunnelGateway(r.session.gatewayIp);
    } catch {
      setTunnelReq(null);
    }
  }

  async function respondTunnel(decision: "allow" | "deny") {
    if (!tunnelReq || tunnelBusy) return;
    setTunnelBusy(true);
    setErr(null);
    try {
      await api(`/v1/public/remote-tunnel/${tunnelReq.agentToken}/consent`, {
        method: "POST",
        json: decision === "allow"
          ? { decision: "allow", gatewayIp: tunnelGateway.trim() || "192.168.0.1" }
          : { decision: "deny" },
      });
      await loadTunnelPending(pppoe.trim());
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    } finally {
      setTunnelBusy(false);
    }
  }

  async function stopTunnel() {
    if (!tunnelReq || tunnelBusy) return;
    setTunnelBusy(true);
    setErr(null);
    try {
      await api(`/v1/public/remote-tunnel/${tunnelReq.agentToken}/stop`, { method: "POST" });
      await loadTunnelPending(pppoe.trim());
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    } finally {
      setTunnelBusy(false);
    }
  }

  async function lookup(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setData(null);
    setPayReceipt(null);
    try {
      const slug = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("slug") ?? "" : "";
      const r = await api<LookupSnapshot>(`/v1/public/expire-lookup?pppoe=${encodeURIComponent(pppoe.trim())}&slug=${encodeURIComponent(slug)}`);
      setData(r);
      void loadPortalTickets(pppoe.trim());
      void loadTunnelPending(pppoe.trim());
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "notFoundError"));
    }
  }

  async function submitPortalTicket(e: FormEvent) {
    e.preventDefault();
    if (!pppoe.trim() || !portalTopicId || portalSubject.trim().length < 3) return;
    try {
      await api("/v1/public/portal-tickets", {
        method: "POST",
        json: { pppoe: pppoe.trim(), topicId: portalTopicId, subject: portalSubject.trim(), body: portalBody.trim() || undefined },
      });
      setPortalSubject("");
      setPortalBody("");
      await loadPortalTickets(pppoe.trim());
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  }

  async function submitPortalReply(ticketId: string) {
    const body = (portalReplyText[ticketId] ?? "").trim();
    if (!pppoe.trim() || !body) return;
    try {
      await api(`/v1/public/portal-tickets/${ticketId}/reply`, { method: "POST", json: { pppoe: pppoe.trim(), body } });
      setPortalReplyText((prev) => ({ ...prev, [ticketId]: "" }));
      await loadPortalTickets(pppoe.trim());
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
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

            {tunnelReq && (
              <div style={{ marginTop: 10, padding: 12, borderRadius: 10, border: "1px solid var(--brand, #2563eb)", background: "var(--surface2)", display: "grid", gap: 8 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <strong style={{ fontSize: 13.5 }}>
                    🔌 {lang === "bn" ? "রিমোট রাউটার সাপোর্ট অনুরোধ" : "Remote Router Support Request"}
                  </strong>
                  <span className={`pill ${tunnelReq.status === "active" || tunnelReq.status === "allowed" ? "green" : "amber"}`}>
                    {tunnelReq.status === "pending"
                      ? (lang === "bn" ? "অনুমতির অপেক্ষায়" : "Waiting for Permission")
                      : (lang === "bn" ? "Session চলছে" : "Session Active")}
                  </span>
                </div>
                <div style={{ fontSize: 12.5 }}>
                  {lang === "bn"
                    ? `${tunnelReq.companyName} থেকে ${tunnelReq.requestedByName} (${tunnelReq.requestedByRole}) আপনার রাউটার সেটিংস দেখার অনুমতি চাইছেন।`
                    : `${tunnelReq.requestedByName} (${tunnelReq.requestedByRole}) from ${tunnelReq.companyName} is requesting temporary access to your router admin page.`}
                  {tunnelReq.reason && <div style={{ color: "var(--muted)", marginTop: 4 }}>{lang === "bn" ? "কারণ" : "Reason"}: {tunnelReq.reason}</div>}
                </div>
                {tunnelReq.status === "pending" ? (
                  <>
                    <label style={{ fontSize: 12 }}>
                      {lang === "bn" ? "রাউটার গেটওয়ে IP" : "Router Gateway IP"}
                      <input value={tunnelGateway} onChange={(e) => setTunnelGateway(e.target.value)} placeholder="192.168.0.1" />
                    </label>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <button type="button" className="sc-btn primary" disabled={tunnelBusy} onClick={() => void respondTunnel("allow")}>
                        ✓ {lang === "bn" ? "Allow (অনুমতি দিন)" : "Allow"}
                      </button>
                      <button type="button" className="sc-btn danger" disabled={tunnelBusy} onClick={() => void respondTunnel("deny")}>
                        ✕ {lang === "bn" ? "Deny (বাতিল)" : "Deny"}
                      </button>
                    </div>
                  </>
                ) : (
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 12, color: "var(--muted)" }}>
                      Gateway: <code>{tunnelReq.gatewayIp || tunnelGateway}</code>
                    </span>
                    <button type="button" className="sc-btn danger" disabled={tunnelBusy} onClick={() => void stopTunnel()}>
                      ⏹ {lang === "bn" ? "সেশন বন্ধ করুন" : "Stop Session"}
                    </button>
                  </div>
                )}
              </div>
            )}

            <div style={{ marginTop: 10, padding: 12, borderRadius: 10, border: "1px solid var(--line)", background: "var(--surface2)", display: "grid", gap: 8 }}>
              <strong style={{ fontSize: 13.5 }}>{t(lang, "quickPayTitle")}</strong>
              <label className="wiz-field" style={{ fontSize: 12.5 }}>
                <span>{t(lang, "paymentMethodLabel")}</span>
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

            {portalTopics.length > 0 && (
              <div style={{ marginTop: 10, padding: 12, borderRadius: 10, border: "1px solid var(--line)", background: "var(--surface2)", display: "grid", gap: 8 }}>
                <strong style={{ fontSize: 13.5 }}>{t(lang, "portalTicketsTabTitle")}</strong>
                <form className="form" style={{ maxWidth: "100%" }} onSubmit={submitPortalTicket}>
                  <select value={portalTopicId} onChange={(e) => setPortalTopicId(e.target.value)}>
                    {portalTopics.map((tp) => <option key={tp.id} value={tp.id}>{tp.name} ({tp.team})</option>)}
                  </select>
                  <input required minLength={3} placeholder={t(lang, "subjectLabel")} value={portalSubject} onChange={(e) => setPortalSubject(e.target.value)} />
                  <textarea rows={2} placeholder={t(lang, "descriptionLabel")} value={portalBody} onChange={(e) => setPortalBody(e.target.value)} />
                  <button type="submit" className="sc-btn primary">{t(lang, "portalOpenTicketBtn")}</button>
                </form>
                {portalTickets.map((pt) => (
                  <div key={pt.id} style={{ padding: 8, borderRadius: 8, border: "1px solid var(--line)", background: "var(--surface)" }}>
                    <div style={{ fontSize: 12.5 }}>
                      <strong>{pt.ticketNo}</strong> · {pt.subject} · <span className="pill gray">{formatStatusLabel(pt.status, lang)}</span> {pt.team ? `(${pt.team})` : ""}
                    </div>
                    {(pt.messages ?? []).map((m) => (
                      <div key={m.id} style={{ fontSize: 12, color: "var(--muted)", marginTop: 4 }}>↳ {m.body}</div>
                    ))}
                    <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                      <input
                        value={portalReplyText[pt.id] ?? ""}
                        onChange={(e) => setPortalReplyText((prev) => ({ ...prev, [pt.id]: e.target.value }))}
                        placeholder={t(lang, "replyTabLabel")}
                        style={{ flex: 1 }}
                      />
                      <button type="button" className="sc-btn" onClick={() => void submitPortalReply(pt.id)}>{t(lang, "sendMessageBtn")}</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </main>
  );
}
