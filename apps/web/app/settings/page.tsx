"use client";
import { formatBDT } from "@isp/domain";
import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";

type Tab = "package" | "invoice" | "payment" | "locale" | "extra";

export default function SettingsPage() {
  const { lang } = useAppShell();
  const [tab, setTab] = useState<Tab>("payment");
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // My Package
  const [pkgInfo, setPkgInfo] = useState<{ profile: { planName: string; nextPaymentDate: string | null }; usedClients: number; effectiveClientLimit: number; platformPayments: { id: string; amountPaisa: number; description: string; paidAt: string }[] } | null>(null);

  // Invoice
  const [showLogo, setShowLogo] = useState(true);
  const [showAddress, setShowAddress] = useState(true);
  const [showMobile, setShowMobile] = useState(true);
  const [footerNote, setFooterNote] = useState("");
  const [vatPercent, setVatPercent] = useState(0);

  // Payment (Two separate cards: Online Gateway + Send Money Numbers)
  const [gateways, setGateways] = useState<{ provider: string; enabled: boolean; sandbox: boolean }[]>([]);
  const [sendNumbers, setSendNumbers] = useState<{ id: string; provider: string; phoneNumber: string; label: string; deviceName?: string }[]>([]);
  const [smProvider, setSmProvider] = useState<"bkash" | "nagad" | "rocket">("bkash");
  const [smPhone, setSmPhone] = useState("");
  const [smLabel, setSmLabel] = useState("");

  // Locale
  const [currency, setCurrency] = useState("BDT");
  const [timezone, setTimezone] = useState("Asia/Dhaka");

  // Extra Services
  const [extras, setExtras] = useState<{ code: string; name: string; description: string; pricePaisa: number; billingCycle: string; active: boolean; quantity: number }[]>([]);

  const loadAll = () => {
    api<NonNullable<typeof pkgInfo>>("/v1/merchant/profile").then(setPkgInfo).catch(() => {});
    api<{ showLogo: boolean; showAddress: boolean; showMobile: boolean; footerNote: string; vatPercent: number }>("/v1/merchant/settings/invoice")
      .then((r) => { setShowLogo(r.showLogo); setShowAddress(r.showAddress); setShowMobile(r.showMobile); setFooterNote(r.footerNote ?? ""); setVatPercent(r.vatPercent ?? 0); })
      .catch(() => {});
    api<{ gateways: typeof gateways; sendMoneyNumbers: typeof sendNumbers }>("/v1/merchant/settings/payment")
      .then((r) => { setGateways(r.gateways); setSendNumbers(r.sendMoneyNumbers); })
      .catch(() => {});
    api<{ currency: string; timezone: string }>("/v1/merchant/settings/locale")
      .then((r) => { setCurrency(r.currency); setTimezone(r.timezone); })
      .catch(() => {});
    api<{ items: typeof extras }>("/v1/merchant/settings/extra-services")
      .then((r) => setExtras(r.items))
      .catch(() => {});
  };

  useEffect(() => {
    loadAll();
  }, []);

  const saveInvoice = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    await api("/v1/merchant/settings/invoice", { method: "PATCH", json: { showLogo, showAddress, showMobile, footerNote, vatPercent: Number(vatPercent) } });
    setMsg(t(lang, "invoiceSavedMsg"));
  };

  const toggleGateway = async (provider: string, enabled: boolean) => {
    await api(`/v1/merchant/settings/payment/gateway/${provider}`, { method: "PUT", json: { enabled, sandbox: true } });
    setMsg(`${provider} gateway updated.`);
    loadAll();
  };

  const addSendMoney = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      await api("/v1/merchant/settings/payment/send-money", { method: "POST", json: { provider: smProvider, phoneNumber: smPhone, label: smLabel } });
      setSmPhone("");
      setSmLabel("");
      setMsg("Send Money number added.");
      loadAll();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Failed to add number");
    }
  };

  return (
    <Shell>
      <div className="dash-bar">
        <Link className="sc-btn" href="/profile/">{t(lang, "tabProfile")}</Link>
        <button type="button" className={`sc-btn ${tab === "package" ? "primary" : ""}`} onClick={() => setTab("package")}>{t(lang, "tabMyPackage")}</button>
        <button type="button" className={`sc-btn ${tab === "invoice" ? "primary" : ""}`} onClick={() => setTab("invoice")}>{t(lang, "tabInvoice")}</button>
        <button type="button" className={`sc-btn ${tab === "payment" ? "primary" : ""}`} onClick={() => setTab("payment")}>{t(lang, "tabPayment")}</button>
        <button type="button" className={`sc-btn ${tab === "locale" ? "primary" : ""}`} onClick={() => setTab("locale")}>{t(lang, "tabLocale")}</button>
        <button type="button" className={`sc-btn ${tab === "extra" ? "primary" : ""}`} onClick={() => setTab("extra")}>{t(lang, "tabExtra")}</button>
      </div>

      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}
      {msg && <div className="notice" style={{ marginBottom: 12, background: "var(--green-50)", color: "var(--green-700)" }}>{msg}</div>}

      {tab === "package" && pkgInfo && (
        <div className="card">
          <h3>{t(lang, "myPackageTitle")}</h3>
          <p>{t(lang, "planLabel")}: <strong>{pkgInfo.profile.planName}</strong> · {t(lang, "userLimitLabel")}: <strong>{pkgInfo.usedClients} / {pkgInfo.effectiveClientLimit}</strong></p>
          <p style={{ color: "var(--muted)" }}>{t(lang, "nextPaymentLabel")}: {pkgInfo.profile.nextPaymentDate ?? t(lang, "trialLabel")}</p>
        </div>
      )}

      {tab === "invoice" && (
        <div className="card">
          <h3>{t(lang, "invoiceSettingsTitle")}</h3>
          <form className="form" onSubmit={saveInvoice}>
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" checked={showLogo} onChange={(e) => setShowLogo(e.target.checked)} /> {t(lang, "showLogoReceipt")}</label>
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" checked={showAddress} onChange={(e) => setShowAddress(e.target.checked)} /> {t(lang, "showAddrReceipt")}</label>
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" checked={showMobile} onChange={(e) => setShowMobile(e.target.checked)} /> {t(lang, "showMobileReceipt")}</label>
            <label>{t(lang, "footerNoteLabel")}<input value={footerNote} onChange={(e) => setFooterNote(e.target.value)} /></label>
            <label>{t(lang, "vatPercentLabel")}<input type="number" step="0.01" min="0" max="100" value={vatPercent} onChange={(e) => setVatPercent(Number(e.target.value))} /></label>
            <button type="submit" className="sc-btn primary">{t(lang, "saveInvoiceBtn")}</button>
          </form>
        </div>
      )}

      {tab === "payment" && (
        <div className="grid-2">
          <div className="card">
            <h3>{t(lang, "onlineGatewaysTitle")}</h3>
            {["bkash", "sslcommerz", "shurjopay"].map((prov) => {
              const cur = gateways.find((g) => g.provider === prov);
              return (
                <div key={prov} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 0", borderTop: "1px solid var(--line)" }}>
                  <strong style={{ textTransform: "uppercase" }}>{prov}</strong>
                  <button type="button" className={`sc-btn ${cur?.enabled ? "primary" : ""}`} onClick={() => toggleGateway(prov, !cur?.enabled)}>
                    {cur?.enabled ? formatStatusLabel("active", lang) : formatStatusLabel("disabled", lang)}
                  </button>
                </div>
              );
            })}
          </div>

          <div className="card">
            <h3>{t(lang, "sendMoneyNumbersTitle")}</h3>
            <form onSubmit={addSendMoney} style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
              <select value={smProvider} onChange={(e) => setSmProvider(e.target.value as "bkash" | "nagad" | "rocket")}>
                <option value="bkash">bKash</option>
                <option value="nagad">Nagad</option>
                <option value="rocket">Rocket</option>
              </select>
              <input required placeholder={t(lang, "phoneNumberPlaceholder")} value={smPhone} onChange={(e) => setSmPhone(e.target.value)} />
              <input placeholder={t(lang, "labelPlaceholder")} value={smLabel} onChange={(e) => setSmLabel(e.target.value)} />
              <button type="submit" className="sc-btn primary">{t(lang, "addBtn")}</button>
            </form>
            {sendNumbers.map((s) => (
              <div key={s.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 0", borderTop: "1px solid var(--line)" }}>
                <span><strong>{s.provider}</strong> · {s.phoneNumber} {s.label ? `(${s.label})` : ""}</span>
                <button type="button" className="sc-btn" onClick={async () => { await api(`/v1/merchant/settings/payment/send-money/${s.id}`, { method: "DELETE" }); loadAll(); }}>{t(lang, "deleteBtn")}</button>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === "locale" && (
        <div className="card">
          <h3>{t(lang, "tabLocale")}</h3>
          <div className="form">
            <label>{t(lang, "currencyLabel")}
              <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
                <option value="BDT">BDT (৳)</option>
                <option value="USD">USD ($)</option>
                <option value="INR">INR (₹)</option>
              </select>
            </label>
            <label>{t(lang, "timezoneLabel")}
              <select value={timezone} onChange={(e) => setTimezone(e.target.value)}>
                <option value="Asia/Dhaka">Asia/Dhaka (UTC+6)</option>
                <option value="Asia/Kolkata">Asia/Kolkata (UTC+5:30)</option>
                <option value="UTC">UTC</option>
              </select>
            </label>
            <button type="button" className="sc-btn primary" onClick={async () => {
              await api("/v1/merchant/settings/locale", { method: "PATCH", json: { currency, timezone } });
              setMsg(t(lang, "saveLocaleBtn"));
            }}>{t(lang, "saveLocaleBtn")}</button>
          </div>
        </div>
      )}

      {tab === "extra" && (
        <div className="card">
          <h3>{t(lang, "extraServicesTitle")}</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th>{t(lang, "nameCol")}</th><th>{t(lang, "descriptionLabel")}</th><th>{t(lang, "priceTakaLabel")}</th><th>{t(lang, "statusCol")}</th><th>{t(lang, "actionCol")}</th></tr></thead>
              <tbody>
                {extras.map((ex) => (
                  <tr key={ex.code}>
                    <td><strong>{ex.name}</strong></td>
                    <td>{ex.description}</td>
                    <td>{ex.pricePaisa === 0 ? t(lang, "freeStatus") : `${formatBDT(ex.pricePaisa)} (${ex.billingCycle})`}</td>
                    <td><span className={`pill ${ex.active ? "green" : "gray"}`}>{formatStatusLabel(ex.active ? "active" : "inactive", lang)}</span></td>
                    <td>
                      <button type="button" className="sc-btn" onClick={async () => {
                        await api(`/v1/merchant/settings/extra-services/${ex.code}/toggle`, { method: "POST", json: { active: !ex.active, quantity: 1 } });
                        loadAll();
                      }}>{ex.active ? t(lang, "deactivateBtn") : formatStatusLabel("active", lang)}</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Shell>
  );
}
