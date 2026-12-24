"use client";
import { useEffect, useState, type FormEvent } from "react";
import { Icon } from "../../components/Icon";
import { useAppShell } from "../../components/Shell";
import { LangTheme } from "../../components/SiteShell";
import { PAY_NAMES } from "../../components/PaymentMethods";
import { CopyBox, PasswordField } from "../../components/ui";
import { api, ApiError } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDateTime, formatDisplayDate, formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { Shop } from "./Shop";
import { t, tf, type Lang } from "../../lib/i18n";

interface Bill {
  slug: string; clientName: string; status: string; duePaisa: string; monthlyBillPaisa: string; expiresOn: string | null;
  companyName: string | null; supportPhone: string | null; brandColor: string | null;
  payTo: { provider: "bkash" | "nagad"; phoneNumber: string; label: string | null }[]; pendingClaims: number;
  otherWays: { provider: string; number: string | null; name: string | null; instructions: string | null; qr: string | null }[];
}
interface Account {
  allowTickets: boolean;
  payments: { id: string; receiptNo: string | null; amountPaisa: number | string; method: string; trxId: string | null; receivedAt: string; isReversed: boolean }[];
  claims: { id: string; provider: string; trxId: string; claimedAmountPaisa: number | string; status: string; reviewNote: string | null; createdAt: string }[];
  topics: { id: string; name: string }[];
  tickets: { id: string; ticketNo: string; subject: string; status: string; createdAt: string; messages: { id: string; body: string; createdAt: string; fromStaff: boolean }[] }[];
}
interface Tunnel { companyName: string; requestedByName: string; requestedByRole: string; reason: string | null; status: string; expiresAt: string }
type Method = "bkash" | "nagad" | "voucher";
const NAME = { bkash: "bKash", nagad: "Nagad" } as const;

export default function HostedExpirePage() {
  const { lang } = useAppShell();
  const [pppoe, setPppoe] = useState("");
  const [slug, setSlug] = useState("");
  const [bill, setBill] = useState<Bill | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tunnel, setTunnel] = useState<Tunnel | null>(null);

  const query = (user: string, isp: string) => `pppoe=${encodeURIComponent(user)}${isp ? `&slug=${encodeURIComponent(isp)}` : ""}`;
  const loadTunnel = (user: string, isp: string) =>
    api<{ session: Tunnel | null }>(`/v1/public/remote-tunnel/pending?${query(user, isp)}`).then((r) => setTunnel(r.session)).catch(() => setTunnel(null));

  async function look(user: string, isp: string) {
    setBusy(true);
    setErr(null);
    setBill(null);
    setTunnel(null);
    try {
      const b = await api<Bill>(`/v1/public/expire-lookup?${query(user, isp)}`);
      setBill(b);
      setSlug(b.slug);
      void loadTunnel(user, b.slug);
    } catch (e) {
      setErr(errText(lang, e));
    } finally {
      setBusy(false);
    }
  }

  // The router sends an expired customer here with their own username in the address.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const user = q.get("pppoe")?.trim() ?? "";
    const isp = q.get("slug")?.trim() ?? "";
    setSlug(isp);
    setPppoe(user);
    if (user) void look(user, isp);
  }, []);

  const user = pppoe.trim();
  return (
    <main className="portal">
      <header className="portal-head">
        <div>
          <h1>{bill?.companyName || t(lang, "c_title")}</h1>
          <span className="hint">{t(lang, "expirePortalSubtitle")}</span>
        </div>
        <div style={{ display: "flex", gap: 8 }}><LangTheme /></div>
      </header>

      <form className="card form" style={{ maxWidth: "none" }} onSubmit={(e) => (e.preventDefault(), void look(user, slug))}>
        <label>{t(lang, "pppoeUsername")}<input required autoCapitalize="none" autoComplete="username" value={pppoe} onChange={(e) => (setPppoe(e.target.value), setBill(null))} /></label>
        <button type="submit" className={`sc-btn big${bill ? "" : " primary"}`} disabled={busy}>{t(lang, "checkConnectionBillBtn")}</button>
        {err && <div className="error" role="alert">{err}</div>}
      </form>

      {bill && (
        <>
          <section className="card">
            <div className="line"><strong style={{ fontSize: 17 }}>{bill.clientName}</strong><span className={`pill ${bill.status === "active" ? "green" : bill.status === "expired" || bill.status === "blocked" ? "red" : "amber"}`}>{formatStatusLabel(bill.status, lang)}</span></div>
            <div className="line"><span>{t(lang, "monthlyBillLabel")}</span><strong>{formatMoney(bill.monthlyBillPaisa, lang)}</strong></div>
            <div className="line"><span>{t(lang, "dueBucketLabel")}</span><strong style={{ color: Number(bill.duePaisa) > 0 ? "var(--red)" : undefined }}>{formatMoney(bill.duePaisa, lang)}</strong></div>
            <div className="line"><span>{t(lang, "expireDate")}</span><strong>{formatDisplayDate(bill.expiresOn, lang)}</strong></div>
            {bill.supportPhone && <div className="line"><span>{t(lang, "supportContactLabel")}</span><a href={`tel:${bill.supportPhone}`}>{formatNum(bill.supportPhone, lang)}</a></div>}
          </section>
          {bill.pendingClaims > 0 && <div className="notice" role="status">{tf(lang, "c_pendingN", { n: formatNum(bill.pendingClaims, lang) })}</div>}
          {tunnel && <TunnelCard tunnel={tunnel} user={user} slug={bill.slug} lang={lang} onChange={() => void loadTunnel(user, bill.slug)} />}
          <Pay key={bill.slug + user} bill={bill} user={user} lang={lang} onBill={setBill} />
          <AccountArea key={`a${bill.slug}${user}`} user={user} slug={bill.slug} lang={lang} />
        </>
      )}
    </main>
  );
}

function Pay({ bill, user, lang, onBill }: { bill: Bill; user: string; lang: Lang; onBill: (b: Bill) => void }) {
  const ways = (["bkash", "nagad"] as const).filter((p) => bill.payTo.some((x) => x.provider === p));
  const [method, setMethod] = useState<Method>(ways[0] ?? "voucher");
  const [mode, setMode] = useState<"recharge" | "due">("recharge");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const due = Number(bill.duePaisa);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const el = e.currentTarget;
    const f = new FormData(el);
    const g = (k: string) => String(f.get(k) ?? "").trim();
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ status: "paid" | "pending"; payment?: { amountPaidPaisa?: number; newExpiresOn?: string | null }; snapshot: Bill }>("/v1/public/expire-pay", {
        method: "POST",
        json: { pppoe: user, slug: bill.slug, method, ...(method === "voucher" ? { voucherCode: g("voucher") } : { payMode: mode, trxId: g("trx"), senderNumber: g("sender"), amountTaka: Number(g("amount")) }) },
      });
      el.reset();
      onBill(r.snapshot);
      setMsg({ ok: true, text: r.status === "paid" ? `${t(lang, "paymentSuccessReceipt")} · ${t(lang, "expireDate")}: ${formatDisplayDate(r.snapshot.expiresOn, lang)}` : t(lang, "c_pending") });
    } catch (ex) {
      setMsg({ ok: false, text: errText(lang, ex) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="card">
      <h3>{t(lang, "c_payTitle")}</h3>
      <div className="tabs">{[...ways, "voucher" as const].map((m) => <button key={m} type="button" className={method === m ? "active" : ""} onClick={() => (setMethod(m), setMsg(null))}>{m === "voucher" ? t(lang, "c_voucher") : NAME[m]}</button>)}</div>
      {!ways.length && <div className="notice" style={{ marginBottom: 12 }}>{t(lang, "c_noNumber")}</div>}
      <form className="form" style={{ maxWidth: "none" }} onSubmit={submit}>
        {method === "voucher" ? (
          <label>{t(lang, "voucherCodeFieldLabel")}<input name="voucher" required minLength={4} maxLength={32} autoCapitalize="characters" autoComplete="off" /></label>
        ) : (
          <>
            <p style={{ margin: 0, color: "var(--muted)" }}>{t(lang, "c_payStep")}</p>
            {bill.payTo.filter((x) => x.provider === method).map((x) => <div key={x.phoneNumber}>{x.label && <span className="hint">{x.label}</span>}<CopyBox text={x.phoneNumber} lang={lang} /></div>)}
            {due > 0 && <label>{t(lang, "c_payFor")}<select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}><option value="recharge">{t(lang, "c_forRecharge")} ({formatMoney(bill.monthlyBillPaisa, lang)})</option><option value="due">{t(lang, "c_forDue")} ({formatMoney(due, lang)})</option></select></label>}
            <div className="row">
              <label>TrxID<input name="trx" required pattern="[A-Za-z0-9]{6,32}" autoCapitalize="characters" autoComplete="off" /></label>
              <label>{t(lang, "c_amount")}<input name="amount" type="number" min={1} step="0.01" required /></label>
            </div>
            <label>{t(lang, "c_sender")}<input name="sender" type="tel" required placeholder="01XXXXXXXXX" /></label>
          </>
        )}
        {msg && <div className={msg.ok ? "success" : "error"} role={msg.ok ? "status" : "alert"}>{msg.text}</div>}
        <button type="submit" className="sc-btn primary big" disabled={busy}>{t(lang, method === "voucher" ? "c_useVoucher" : "c_submit")}</button>
      </form>
      {bill.otherWays.length > 0 && (
        <div style={{ borderTop: "1px solid var(--line)", marginTop: 16, paddingTop: 14, display: "grid", gap: 14 }}>
          <div><strong>{t(lang, "pm_other")}</strong><div className="hint">{t(lang, "pm_otherText")}</div></div>
          {bill.otherWays.map((x) => (
            <div key={x.provider + (x.number ?? "")} style={{ display: "grid", gap: 6 }}>
              <strong>{PAY_NAMES[x.provider] ?? x.provider}{x.name ? ` · ${x.name}` : ""}</strong>
              {x.number && <CopyBox text={x.number} lang={lang} />}
              {x.qr && <img src={x.qr} alt={PAY_NAMES[x.provider] ?? x.provider} style={{ width: 200, maxWidth: "100%", background: "#fff", borderRadius: 10 }} />}
              {x.instructions && <span style={{ whiteSpace: "pre-wrap" }}>{x.instructions}</span>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** Payment history and tickets are private, so they open with the connection password. The pass lives in memory only. */
function AccountArea({ user, slug, lang }: { user: string; slug: string; lang: Lang }) {
  const [password, setPassword] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [acc, setAcc] = useState<Account | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = async (tk: string) => setAcc(await api<Account>("/v1/public/portal-account", { headers: { "x-portal-token": tk } }));
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      setErr(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) (setToken(null), setAcc(null));
      setErr(errText(lang, e));
    }
  };
  const post = (path: string, json: object) => run(async () => {
    await api(path, { method: "POST", json, headers: { "x-portal-token": token! } });
    await load(token!);
  });
  if (!acc || !token) {
    return (
      <section className="card">
        <h3>{t(lang, "c_account")}</h3>
        <form className="form" style={{ maxWidth: "none" }} onSubmit={(e) => (e.preventDefault(), void run(async () => {
          const r = await api<{ token: string }>("/v1/public/portal-login", { method: "POST", json: { pppoe: user, slug, password } });
          setPassword("");
          await load(r.token);
          setToken(r.token);
        }))}>
          <p style={{ margin: 0, color: "var(--muted)" }}>{t(lang, "c_accountSub")}</p>
          <label htmlFor="connpw">{t(lang, "c_connPw")}<PasswordField id="connpw" value={password} onChange={setPassword} lang={lang} autoComplete="current-password" /></label>
          {err && <div className="error" role="alert">{err}</div>}
          <button type="submit" className="sc-btn">{t(lang, "c_signIn")}</button>
        </form>
      </section>
    );
  }
  return (
    <>
      <section className="card">
        <h3>{t(lang, "c_history")}</h3>
        {acc.claims.filter((c) => c.status !== "approved").map((c) => <div key={c.id} className="line"><span><code>{c.trxId}</code><span className="hint" style={{ display: "block" }}>{formatDateTime(c.createdAt, lang)}{c.reviewNote ? ` · ${c.reviewNote}` : ""}</span></span><span>{formatMoney(c.claimedAmountPaisa, lang)} <span className={`pill ${c.status === "pending" ? "amber" : "red"}`}>{formatStatusLabel(c.status, lang)}</span></span></div>)}
        {acc.payments.map((p) => <div key={p.id} className="line"><span>{formatDateTime(p.receivedAt, lang)}<span className="hint" style={{ display: "block" }}>{[p.receiptNo, p.trxId].filter(Boolean).join(" · ")}</span></span><strong style={p.isReversed ? { textDecoration: "line-through", color: "var(--muted)" } : undefined}>{formatMoney(p.amountPaisa, lang)}</strong></div>)}
        {!acc.payments.length && !acc.claims.length && <div className="hint">{t(lang, "noData")}</div>}
      </section>
      <Shop token={token} lang={lang} />
      {acc.allowTickets && (
        <section className="card">
          <h3>{t(lang, "portalTicketsTabTitle")}</h3>
          {err && <div className="error" role="alert" style={{ marginBottom: 12 }}>{err}</div>}
          {acc.topics.length > 0 && (
            <form className="form" style={{ maxWidth: "none" }} onSubmit={(e) => {
              e.preventDefault();
              const el = e.currentTarget;
              const f = new FormData(el);
              const body = String(f.get("body") ?? "").trim();
              void post("/v1/public/portal-tickets", { topicId: f.get("topic"), subject: String(f.get("subject")).trim(), ...(body ? { body } : {}) }).then(() => el.reset());
            }}>
              <select name="topic" aria-label={t(lang, "h_subject")}>{acc.topics.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
              <label>{t(lang, "subjectLabel")}<input name="subject" required minLength={3} maxLength={200} /></label>
              <label>{t(lang, "descriptionLabel")}<textarea name="body" rows={2} maxLength={4000} /></label>
              <button type="submit" className="sc-btn">{t(lang, "portalOpenTicketBtn")}</button>
            </form>
          )}
          {acc.tickets.map((k) => (
            <details key={k.id} className="line" style={{ display: "block" }}>
              <summary style={{ cursor: "pointer" }}>{k.ticketNo} · {k.subject} <span className="pill gray">{formatStatusLabel(k.status, lang)}</span></summary>
              <div className="thread" style={{ marginTop: 10 }}>{k.messages.map((m) => <div key={m.id} className={`msg${m.fromStaff ? "" : " ours"}`}>{m.body}<div className="hint">{formatDateTime(m.createdAt, lang)}</div></div>)}</div>
              <form style={{ display: "flex", gap: 8 }} onSubmit={(e) => {
                e.preventDefault();
                const el = e.currentTarget;
                void post(`/v1/public/portal-tickets/${k.id}/reply`, { body: String(new FormData(el).get("body")).trim() }).then(() => el.reset());
              }}>
                <input name="body" required maxLength={4000} aria-label={t(lang, "h_reply")} placeholder={t(lang, "h_reply")} style={{ flex: 1, minWidth: 0, padding: "8px 12px", borderRadius: 10, border: "1px solid var(--line)", background: "var(--surface)", color: "var(--ink)" }} />
                <button type="submit" className="sc-btn">{t(lang, "h_send")}</button>
              </form>
            </details>
          ))}
        </section>
      )}
    </>
  );
}

/** The ISP asks to open the customer's own router page. Only the customer, with their password, can say yes. */
function TunnelCard({ tunnel, user, slug, lang, onChange }: { tunnel: Tunnel; user: string; slug: string; lang: Lang; onChange: () => void }) {
  const [password, setPassword] = useState("");
  const [gateway, setGateway] = useState("192.168.0.1");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const waiting = tunnel.status === "pending";
  async function answer(what: "allow" | "deny" | "stop") {
    setBusy(true);
    setErr(null);
    try {
      const { agentToken } = await api<{ agentToken: string }>("/v1/public/remote-tunnel/verify", { method: "POST", json: { pppoe: user, slug, password } });
      if (what === "stop") await api(`/v1/public/remote-tunnel/${agentToken}/stop`, { method: "POST" });
      else await api(`/v1/public/remote-tunnel/${agentToken}/consent`, { method: "POST", json: what === "allow" ? { decision: "allow", gatewayIp: gateway.trim() || "192.168.0.1" } : { decision: "deny" } });
      setPassword("");
      onChange();
    } catch (e) {
      setErr(errText(lang, e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="card form" style={{ maxWidth: "none", borderColor: "var(--signal)" }}>
      <h3 style={{ display: "flex", gap: 8, alignItems: "center", margin: 0 }}><Icon name="lock" />{lang === "bn" ? "রাউটার সাপোর্টের অনুরোধ" : "Router support request"}</h3>
      <div>
        {lang === "bn"
          ? `${tunnel.companyName} থেকে ${tunnel.requestedByName} আপনার রাউটারের সেটিংস কিছুক্ষণের জন্য দেখার অনুমতি চাইছেন।`
          : `${tunnel.requestedByName} from ${tunnel.companyName} asks to open your router settings for a short time.`}
        {tunnel.reason && <div className="hint">{t(lang, "a_reason")}: {tunnel.reason}</div>}
      </div>
      <label htmlFor="tunpw">{t(lang, "tunnelPasswordLabel")}<PasswordField id="tunpw" value={password} onChange={setPassword} lang={lang} autoComplete="off" /><span className="hint">{t(lang, "tunnelPasswordHint")}</span></label>
      {waiting && <label>{lang === "bn" ? "রাউটারের IP" : "Router IP"}<input value={gateway} onChange={(e) => setGateway(e.target.value)} /></label>}
      {err && <div className="error" role="alert">{err}</div>}
      <div className="modal-actions" style={{ marginTop: 0 }}>
        {waiting ? (
          <>
            <button type="button" className="sc-btn" disabled={busy || !password} onClick={() => void answer("deny")}>{lang === "bn" ? "না" : "Deny"}</button>
            <button type="button" className="sc-btn primary" disabled={busy || !password} onClick={() => void answer("allow")}>{lang === "bn" ? "অনুমতি দিন" : "Allow"}</button>
          </>
        ) : <button type="button" className="sc-btn danger" disabled={busy || !password} onClick={() => void answer("stop")}>{lang === "bn" ? "সেশন বন্ধ করুন" : "Stop session"}</button>}
      </div>
    </section>
  );
}
