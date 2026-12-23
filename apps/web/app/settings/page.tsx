"use client";
import { Icon } from "../../components/Icon";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState, type FormEvent } from "react";
import { ProfilePanel } from "../../components/ProfilePanel";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDisplayDate, formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { t, type DictKey } from "../../lib/i18n";

type SettingsTab = "profile" | "package" | "user_limit" | "invoice" | "payment" | "currency" | "language_country" | "telegram" | "white_label" | "asset_categories" | "extra";

interface AccountPlanPayload {
  planName: string;
  monthlyPricePaisa: number | null;
  planStatus: string;
  startDate: string | null;
  nextPaymentDate: string | null;
  clientLimit: number | null;
  activeClientsAllBranches: number;
  remainingClients: number | null;
  maxBranches: number | null;
  totalBranches: number;
  branchBreakdown: { branchId: string; branchName: string; clientCount: number }[];
  invoices: { id: string; invoiceNumber: string; description: string; amountPaisa: number; status: string; paidAt: string }[];
}

interface GatewayRow {
  id: string;
  provider: string;
  enabled: boolean;
  sandbox: boolean;
  hasCredentials: boolean;
  maskedMerchantId: string | null;
  maskedSecret: string | null;
}

interface SendMoneyRow {
  id: string;
  provider: "bkash" | "nagad" | "rocket";
  phoneNumber: string;
  label: string;
  active: boolean;
}

function SettingsInner() {
  const searchParams = useSearchParams();
  const { lang, me } = useAppShell();
  const isMerchant = me?.role === "merchant";

  const [tab, setTab] = useState<SettingsTab>("profile");
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const [plan, setPlan] = useState<AccountPlanPayload | null>(null);

  // Invoice template config
  const [showLogo, setShowLogo] = useState(true);
  const [showAddress, setShowAddress] = useState(true);
  const [showMobile, setShowMobile] = useState(true);
  const [footerNote, setFooterNote] = useState("");
  const [vatEnabled, setVatEnabled] = useState(false);
  const [vatPercent, setVatPercent] = useState(0);

  // Telegram Bot Alert Settings
  const [tgHasToken, setTgHasToken] = useState(false);
  const [tgConfigured, setTgConfigured] = useState(false);
  const [tgMaskedToken, setTgMaskedToken] = useState<string | null>(null);
  const [tgBotToken, setTgBotToken] = useState("");
  const [tgRecipientsText, setTgRecipientsText] = useState("");
  const [tgNotifyIncident, setTgNotifyIncident] = useState(true);
  const [tgNotifyUpdate, setTgNotifyUpdate] = useState(true);
  const [tgNotifyRecovery, setTgNotifyRecovery] = useState(true);
  const [tgNotifyAbnormalBw, setTgNotifyAbnormalBw] = useState(true);
  const [tgThresholds, setTgThresholds] = useState<Record<string, number>>({
    pon_min_down: 3, pon_pct: 50,
    box_min_down: 5, box_pct: 50,
    area_min_down: 10, area_pct: 30,
    zone_min_down: 10, zone_pct: 30,
    pop_min_down: 20, pop_pct: 30,
    abnormal_bw_mult: 3,
  });

  // White-Label Branding Settings
  const [wlActive, setWlActive] = useState(false);
  const [wlBrandColor, setWlBrandColor] = useState("#0f9d58");
  const [wlCustomDomain, setWlCustomDomain] = useState("");
  const [wlSubdomainSlug, setWlSubdomainSlug] = useState("");

  // Payment Gateways + Send Money
  const [gatewayAccess, setGatewayAccess] = useState(true);
  const [gateways, setGateways] = useState<GatewayRow[]>([]);
  const [gwProvider, setGwProvider] = useState<"bkash" | "sslcommerz" | "shurjopay">("bkash");
  const [gwMerchantId, setGwMerchantId] = useState("");
  const [gwSecret, setGwSecret] = useState("");
  const [showGwSecret, setShowGwSecret] = useState(false);
  const [showTgToken, setShowTgToken] = useState(false);
  const [gwEnabled, setGwEnabled] = useState(true);

  const [sendNumbers, setSendNumbers] = useState<SendMoneyRow[]>([]);
  const [smProvider, setSmProvider] = useState<"bkash" | "nagad" | "rocket">("bkash");
  const [smPhone, setSmPhone] = useState("");
  const [smLabel, setSmLabel] = useState("");
  const [editingSm, setEditingSm] = useState<SendMoneyRow | null>(null);

  // Currency, Language, Client ID Series & Promise Days (Parts 2 & 3)
  const [currency, setCurrency] = useState("BDT");
  const [symbolPosition, setSymbolPosition] = useState<"before" | "after">("before");
  const [decimalPlaces, setDecimalPlaces] = useState<0 | 2>(0);
  const [defaultLang, setDefaultLang] = useState<"bn" | "en">("bn");
  const [country, setCountry] = useState("Bangladesh");
  const [timezone, setTimezone] = useState("Asia/Dhaka");
  const [gwFeePercent, setGwFeePercent] = useState("0");
  const [clientIdStart, setClientIdStart] = useState("100");
  const [clientIdMode, setClientIdMode] = useState<"series" | "pppoe">("series");
  const [clientIdPppoeAllowed, setClientIdPppoeAllowed] = useState(false);
  const [promiseDaysCap, setPromiseDaysCap] = useState(5);
  const [ownerPromiseDays, setOwnerPromiseDays] = useState(0);

  // Extra Services + Asset Categories (5.6)
  const [extras, setExtras] = useState<{ code: string; name: string; description: string; pricePaisa: number; billingCycle: string; stackable: boolean; active: boolean; quantity: number }[]>([]);
  const [assetCats, setAssetCats] = useState<{ id: string; name: string; usefulLifeYears: number }[]>([]);
  const [newAssetCatName, setNewAssetCatName] = useState("");
  const [newAssetCatLife, setNewAssetCatLife] = useState("5");

  const loadAll = useCallback(() => {
    if (me?.role === "merchant") {
      api<AccountPlanPayload>("/v1/merchant/settings/account-plan").then(setPlan).catch(() => {});
      api<{ showLogo: boolean; showAddress: boolean; showMobile: boolean; footerNote: string; vatEnabled?: boolean; vatPercent: number }>("/v1/merchant/settings/invoice")
        .then((r) => { setShowLogo(r.showLogo); setShowAddress(r.showAddress); setShowMobile(r.showMobile); setFooterNote(r.footerNote ?? ""); setVatEnabled(Boolean(r.vatEnabled)); setVatPercent(r.vatPercent ?? 0); })
        .catch(() => {});
      api<{ items: typeof extras }>("/v1/merchant/settings/extra-services").then((r) => setExtras(r.items)).catch(() => {});
      api<{
        configured?: boolean;
        hasBotToken: boolean;
        maskedBotToken: string | null;
        recipients: { chatId: string; label?: string }[];
        notifyIncident: boolean;
        notifyUpdate: boolean;
        notifyRecovery: boolean;
        notifyAbnormalBw: boolean;
        thresholds?: Record<string, number>;
      }>("/v1/merchant/settings/telegram").then((tg) => {
        setTgConfigured(Boolean(tg.configured));
        setTgHasToken(tg.hasBotToken);
        setTgMaskedToken(tg.maskedBotToken);
        setTgRecipientsText((tg.recipients ?? []).map((x) => x.chatId).join("\n"));
        setTgNotifyIncident(tg.notifyIncident);
        setTgNotifyUpdate(tg.notifyUpdate);
        setTgNotifyRecovery(tg.notifyRecovery);
        setTgNotifyAbnormalBw(tg.notifyAbnormalBw);
        if (tg.thresholds) setTgThresholds((prev) => ({ ...prev, ...tg.thresholds }));
      }).catch(() => {});
      api<{ active?: boolean; brandColor: string; customDomain: string | null; subdomainSlug: string | null }>("/v1/merchant/settings/white-label")
        .then((wl) => {
          setWlActive(Boolean(wl.active));
          if (wl.brandColor) setWlBrandColor(wl.brandColor);
          setWlCustomDomain(wl.customDomain ?? "");
          setWlSubdomainSlug(wl.subdomainSlug ?? "");
        }).catch(() => {});
      api<{ items: typeof assetCats }>("/v1/merchant/assets/categories").then((r) => setAssetCats(r.items ?? [])).catch(() => {});
    }
    api<{ gatewayAccessEnabled: boolean; gateways: GatewayRow[]; sendMoneyNumbers: SendMoneyRow[] }>("/v1/merchant/settings/payment")
      .then((r) => { setGatewayAccess(r.gatewayAccessEnabled); setGateways(r.gateways); setSendNumbers(r.sendMoneyNumbers); })
      .catch(() => {});
    api<{ currency: string; symbolPosition: "before" | "after"; decimalPlaces: 0 | 2; defaultLang: "bn" | "en"; country: string; timezone: string }>("/v1/merchant/settings/locale")
      .then((r) => {
        if (r.currency) setCurrency(r.currency);
        if (r.symbolPosition) setSymbolPosition(r.symbolPosition);
        if (r.decimalPlaces === 0 || r.decimalPlaces === 2) setDecimalPlaces(r.decimalPlaces);
        if (r.defaultLang) setDefaultLang(r.defaultLang);
        if (r.country) setCountry(r.country);
        if (r.timezone) setTimezone(r.timezone);
      })
      .catch(() => {});
    api<{ clientIdStart: string; clientIdMode: "series" | "pppoe"; clientIdPppoeAllowed: boolean; promiseDaysCap: number; ownerPromiseDays: number }>("/v1/merchant/settings/client-id")
      .then((c) => {
        setClientIdStart(c.clientIdStart || "100");
        setClientIdMode(c.clientIdMode || "series");
        setClientIdPppoeAllowed(Boolean(c.clientIdPppoeAllowed));
        setPromiseDaysCap(c.promiseDaysCap ?? 5);
        setOwnerPromiseDays(c.ownerPromiseDays ?? 0);
      })
      .catch(() => {});
  }, [me?.role]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  // Honor URL query tab, blocking Merchant-only tabs for non-Merchant (Part 1.1)
  useEffect(() => {
    const qTab = searchParams.get("tab");
    if (!qTab) return;
    const mapped: Record<string, SettingsTab> = {
      profile: "profile",
      plan: "package",
      package: "package",
      user_limit: "user_limit",
      invoice: "invoice",
      payment: "payment",
      currency: "currency",
      language_country: "language_country",
      telegram: "telegram",
      white_label: "white_label",
      asset_categories: "asset_categories",
      extra: "extra",
    };
    const next = mapped[qTab];
    if (!next) return;
    if (!isMerchant && (next === "package" || next === "user_limit" || next === "invoice")) {
      setTab("profile");
      return;
    }
    setTab(next);
  }, [searchParams, isMerchant]);

  const sections: { key: SettingsTab; labelKey: DictKey; merchantOnly?: boolean }[] = [
    { key: "profile", labelKey: "tabProfile" },
    { key: "package", labelKey: "tabMyPackage", merchantOnly: true },
    { key: "user_limit", labelKey: "tabUserLimit", merchantOnly: true },
    { key: "invoice", labelKey: "tabInvoice", merchantOnly: true },
    { key: "payment", labelKey: "tabPayment" },
    { key: "currency", labelKey: "tabCurrency" },
    { key: "language_country", labelKey: "tabLanguageCountry" },
    { key: "telegram", labelKey: "telegramSettingsTitle", merchantOnly: true },
    { key: "white_label", labelKey: "whiteLabelTitle", merchantOnly: true },
    { key: "asset_categories", labelKey: "assetCategoriesTab", merchantOnly: true },
    { key: "extra", labelKey: "tabExtra" },
  ];
  const visibleSections = sections.filter((s) => !s.merchantOnly || isMerchant);

  const saveGateway = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      await api(`/v1/merchant/settings/payment/gateway/${gwProvider}`, {
        method: "PUT",
        json: {
          enabled: gwEnabled,
          sandbox: true,
          feePercent: Number(gwFeePercent) || 0,
          credentials: { merchantId: gwMerchantId, apiKey: gwSecret },
        },
      });
      setGwMerchantId("");
      setGwSecret("");
      setMsg(`${gwProvider} ✓`);
      loadAll();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const saveSendMoney = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      if (editingSm) {
        await api(`/v1/merchant/settings/payment/send-money/${editingSm.id}`, {
          method: "PATCH",
          json: { provider: smProvider, phoneNumber: smPhone, label: smLabel },
        });
        setEditingSm(null);
      } else {
        await api("/v1/merchant/settings/payment/send-money", {
          method: "POST",
          json: { provider: smProvider, phoneNumber: smPhone, label: smLabel },
        });
      }
      setSmPhone("");
      setSmLabel("");
      setMsg(t(lang, "sendMoneySavedMsg"));
      loadAll();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const saveLocale = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      await api("/v1/merchant/settings/locale", {
        method: "PATCH",
        json: { currency, symbolPosition, decimalPlaces, defaultLang, country, timezone },
      });
      setMsg(t(lang, "save") + " ✓");
      loadAll();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const apiBase = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8787";

  return (
    <Shell>
      <div className="settings-layout">
        <aside className="settings-tabs" aria-label="Settings Sections">
          {visibleSections.map((s) => (
            <button
              key={s.key}
              type="button"
              className={`settings-tab${tab === s.key ? " active" : ""}`}
              onClick={() => setTab(s.key)}
            >
              <span>{t(lang, s.labelKey)}</span>
              <span>›</span>
            </button>
          ))}
        </aside>

        <div>
          {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}
          {msg && <div className="notice" style={{ marginBottom: 12, background: "var(--green-50)", color: "var(--green-700)" }}>{msg}</div>}

          {/* 1. Profile */}
          {tab === "profile" && <ProfilePanel />}

          {/* 2. My Package (Merchant only, read-only) */}
          {tab === "package" && isMerchant && plan && (
            <div className="card">
              <h3>{t(lang, "tabMyPackage")}</h3>
              <div className="stats" style={{ marginTop: 12 }}>
                <div className="stat"><div className="label">{t(lang, "planLabel")}</div><div className="num">{plan.planName}</div></div>
                <div className="stat"><div className="label">{t(lang, "monthlyPriceLabel")}</div><div className="num">{plan.monthlyPricePaisa === null ? t(lang, "s_priceTalk") : formatMoney(plan.monthlyPricePaisa, lang)}</div></div>
                <div className="stat"><div className="label">{t(lang, "planStatusLabel")}</div><div className="num" style={{ color: "var(--green-600)" }}>{t(lang, `p_state_${plan.planStatus}` as DictKey)}</div></div>
              </div>
              <p>{t(lang, "startDateLabel")}: <strong>{formatDisplayDate(plan.startDate, lang)}</strong> · {t(lang, "nextPaymentLabel")}: <strong>{plan.nextPaymentDate ? formatDisplayDate(plan.nextPaymentDate, lang) : "—"}</strong></p>
              <p>{t(lang, "userLimitLabel")}: <strong>{plan.clientLimit === null ? t(lang, "s_noLimit") : formatNum(plan.clientLimit, lang)}</strong> · {t(lang, "branchNameLabel")}: <strong>{formatNum(plan.totalBranches, lang)} / {plan.maxBranches != null ? formatNum(plan.maxBranches, lang) : "∞"}</strong></p>
            </div>
          )}

          {/* 3. User Limit (Merchant-wide across all branches + per-branch table) */}
          {tab === "user_limit" && isMerchant && plan && (
            <div className="card">
              <h3>{t(lang, "tabUserLimit")}</h3>
              <div className="stats" style={{ marginTop: 12 }}>
                <div className="stat"><div className="label">{t(lang, "userLimitLabel")}</div><div className="num">{plan.clientLimit === null ? t(lang, "s_noLimit") : formatNum(plan.clientLimit, lang)}</div></div>
                <div className="stat"><div className="label">{t(lang, "usedClientsLabel")}</div><div className="num">{formatNum(plan.activeClientsAllBranches, lang)}</div></div>
                <div className="stat"><div className="label">{t(lang, "remainingClientsLabel")}</div><div className="num" style={{ color: "var(--green-600)" }}>{plan.remainingClients === null ? t(lang, "s_noLimit") : formatNum(plan.remainingClients, lang)}</div></div>
              </div>
              <div className="progress-track" style={{ marginBottom: 14 }}>
                <div className="progress-fill" style={{ width: `${plan.clientLimit === null ? 0 : Math.min(100, Math.round((plan.activeClientsAllBranches / Math.max(1, plan.clientLimit)) * 100))}%` }} />
              </div>
              <p style={{ fontSize: 13, color: "var(--muted)", marginBottom: 12 }}>
                {t(lang, "branchNameLabel")}: {formatNum(plan.totalBranches, lang)} / {plan.maxBranches != null ? formatNum(plan.maxBranches, lang) : "∞"}
              </p>
              <h4>{t(lang, "branchBreakdownTitle")}</h4>
              <div className="table-wrap" style={{ marginTop: 8 }}>
                <table>
                  <thead><tr><th>{t(lang, "branchNameLabel")}</th><th>{t(lang, "clientsCountCol")}</th></tr></thead>
                  <tbody>
                    {plan.branchBreakdown.map((b) => (
                      <tr key={b.branchId}><td>{b.branchName}</td><td><strong>{formatNum(b.clientCount, lang)}</strong></td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* 4. Invoice (Merchant-only platform invoices + PDF download + invoice print template) */}
          {tab === "invoice" && isMerchant && (
            <div style={{ display: "grid", gap: 16 }}>
              {plan && (
                <div className="card">
                  <h3>{t(lang, "vendorInvoicesTitle")}</h3>
                  <div className="table-wrap" style={{ marginTop: 10 }}>
                    <table>
                      <thead><tr><th>#</th><th>{t(lang, "dateCol")}</th><th>{t(lang, "descriptionLabel")}</th><th>{t(lang, "amountTakaLabel")}</th><th>{t(lang, "statusCol")}</th><th /></tr></thead>
                      <tbody>
                        {plan.invoices.map((inv) => (
                          <tr key={inv.id}>
                            <td><code>{inv.invoiceNumber}</code></td>
                            <td>{formatDisplayDate(inv.paidAt, lang)}</td>
                            <td>{inv.description}</td>
                            <td><strong>{formatMoney(inv.amountPaisa, lang)}</strong></td>
                            <td><span className={`pill ${inv.status === "paid" ? "green" : "amber"}`}>{formatStatusLabel(inv.status, lang)}</span></td>
                            <td><a className="sc-btn" href={`${apiBase}/v1/merchant/settings/invoices/${inv.id}/pdf`} target="_blank" rel="noreferrer">{t(lang, "downloadPdfBtn")}</a></td>
                          </tr>
                        ))}
                        {plan.invoices.length === 0 && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              <div className="card">
                <h3>{t(lang, "invoiceSettingsTitle")}</h3>
                <form className="form" style={{ marginTop: 10 }} onSubmit={async (e) => {
                  e.preventDefault();
                  await api("/v1/merchant/settings/invoice", { method: "PATCH", json: { showLogo, showAddress, showMobile, footerNote, vatEnabled, vatPercent: Number(vatPercent) } });
                  setMsg(t(lang, "invoiceSavedMsg"));
                }}>
                  <label style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={showLogo} onChange={(e) => setShowLogo(e.target.checked)} /> {t(lang, "showLogoReceipt")}</label>
                  <label style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={showAddress} onChange={(e) => setShowAddress(e.target.checked)} /> {t(lang, "showAddrReceipt")}</label>
                  <label style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={showMobile} onChange={(e) => setShowMobile(e.target.checked)} /> {t(lang, "showMobileReceipt")}</label>
                  <label>{t(lang, "footerNoteLabel")}<input value={footerNote} onChange={(e) => setFooterNote(e.target.value)} /></label>
                  <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={vatEnabled} onChange={(e) => setVatEnabled(e.target.checked)} />
                    {t(lang, "vatEnabledLabel")}
                  </label>
                  <label>{t(lang, "vatPercentLabel")}<input type="number" step="0.01" min="0" max="100" value={vatPercent} onChange={(e) => setVatPercent(Number(e.target.value))} /></label>
                  <button type="submit" className="sc-btn primary">{t(lang, "saveInvoiceBtn")}</button>
                </form>
              </div>
            </div>
          )}

          {/* 5. Payment (Card A Online Gateway + Card B Send Money Numbers) */}
          {tab === "payment" && (
            <div className="grid-2">
              <div className="card">
                <h3>{t(lang, "onlineGatewaysTitle")}</h3>
                {!gatewayAccess ? (
                  <div className="notice" style={{ marginTop: 10 }}>{t(lang, "gatewayDisabledMsg")}</div>
                ) : (
                  <>
                    <form className="form" style={{ marginTop: 10, marginBottom: 14 }} onSubmit={saveGateway}>
                      <label>{t(lang, "gatewaySectionLabel")}
                        <select value={gwProvider} onChange={(e) => setGwProvider(e.target.value as any)}>
                          <option value="bkash">{t(lang, "bkashDirectOpt")}</option>
                          <option value="sslcommerz">SSLCommerz</option>
                          <option value="shurjopay">ShurjoPay</option>
                        </select>
                      </label>
                      <label>{t(lang, "gatewayMerchantIdLabel")}<input required value={gwMerchantId} onChange={(e) => setGwMerchantId(e.target.value)} /></label>
                      <label>{t(lang, "gatewaySecretLabel")}
                        <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                          <input required type={showGwSecret ? "text" : "password"} autoComplete="new-password" value={gwSecret} onChange={(e) => setGwSecret(e.target.value)} style={{ width: "100%", paddingRight: 36 }} />
                          <button type="button" aria-label={showGwSecret ? "Hide" : "Show"} onClick={() => setShowGwSecret((v) => !v)} style={{ position: "absolute", right: 8, background: "transparent", border: 0, cursor: "pointer", padding: 2, fontSize: 15, color: "var(--muted)" }}><Icon name={showGwSecret ? "eyeOff" : "eye"} size={16} /></button>
                        </div>
                      </label>
                      <label>{t(lang, "gatewayFeePercentLabel")}<input type="number" min={0} max={25} step="0.1" value={gwFeePercent} onChange={(e) => setGwFeePercent(e.target.value)} /></label>
                      <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                        <input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={gwEnabled} onChange={(e) => setGwEnabled(e.target.checked)} />
                        <span>{t(lang, "activeBadge")}</span>
                      </label>
                      <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
                    </form>

                    {gateways.map((g) => (
                      <div key={g.provider} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 0", borderTop: "1px solid var(--line)", gap: 8, flexWrap: "wrap" }}>
                        <div>
                          <strong style={{ textTransform: "uppercase" }}>{g.provider}</strong>
                          <div style={{ fontSize: 12, color: "var(--muted)" }}>
                            {t(lang, "idShortLabel")}: <code>{g.maskedMerchantId ?? "—"}</code> · {t(lang, "keyShortLabel")}: <code>{g.maskedSecret ?? "—"}</code>
                          </div>
                        </div>
                        <div style={{ display: "flex", gap: 6 }}>
                          <button type="button" className={`sc-btn ${g.enabled ? "primary" : ""}`} onClick={async () => {
                            await api(`/v1/merchant/settings/payment/gateway/${g.provider}`, { method: "PUT", json: { enabled: !g.enabled, sandbox: g.sandbox } });
                            loadAll();
                          }}>
                            {g.enabled ? formatStatusLabel("active", lang) : formatStatusLabel("disabled", lang)}
                          </button>
                          <button type="button" className="sc-btn danger" onClick={async () => {
                            if (!window.confirm(`${t(lang, "deleteConfirmPrefix")} ${g.provider}?`)) return;
                            await api(`/v1/merchant/settings/payment/gateway/${g.provider}`, { method: "DELETE" });
                            loadAll();
                          }}>{t(lang, "deleteBtn")}</button>
                        </div>
                      </div>
                    ))}
                  </>
                )}
              </div>

              <div className="card">
                <h3>{t(lang, "sendMoneyNumbersTitle")}</h3>
                <form onSubmit={saveSendMoney} style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10, marginBottom: 12 }}>
                  <select value={smProvider} onChange={(e) => setSmProvider(e.target.value as any)}>
                    <option value="bkash">bKash</option>
                    <option value="nagad">Nagad</option>
                    <option value="rocket">Rocket</option>
                  </select>
                  <input required placeholder={t(lang, "phoneNumberPlaceholder")} value={smPhone} onChange={(e) => setSmPhone(e.target.value)} />
                  <input placeholder={t(lang, "labelPlaceholder")} value={smLabel} onChange={(e) => setSmLabel(e.target.value)} />
                  <button type="submit" className="sc-btn primary">{editingSm ? t(lang, "save") : t(lang, "addBtn")}</button>
                  {editingSm && <button type="button" className="sc-btn" onClick={() => { setEditingSm(null); setSmPhone(""); setSmLabel(""); }}>{t(lang, "cancel")}</button>}
                </form>
                {sendNumbers.map((s) => (
                  <div key={s.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 0", borderTop: "1px solid var(--line)", gap: 8 }}>
                    <span><strong>{s.provider}</strong> · {formatNum(s.phoneNumber, lang)} {s.label ? `(${s.label})` : ""} <span className={`pill ${s.active ? "green" : "gray"}`}>{formatStatusLabel(s.active ? "active" : "inactive", lang)}</span></span>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button type="button" className="sc-btn" onClick={() => { setEditingSm(s); setSmProvider(s.provider); setSmPhone(s.phoneNumber); setSmLabel(s.label); }}>{t(lang, "editBtn")}</button>
                      <button type="button" className="sc-btn danger" onClick={async () => {
                        if (!window.confirm(`${t(lang, "deleteConfirmPrefix")} ${s.phoneNumber}?`)) return;
                        await api(`/v1/merchant/settings/payment/send-money/${s.id}`, { method: "DELETE" });
                        loadAll();
                      }}>{t(lang, "deleteBtn")}</button>
                    </div>
                  </div>
                ))}
                <p style={{ fontSize: 12.5, color: "var(--muted)", marginTop: 12 }}>{t(lang, "sendMoneyAutoNote")}</p>
              </div>
            </div>
          )}

          {/* 6. Currency */}
          {tab === "currency" && (
            <form className="card form" onSubmit={saveLocale}>
              <h3>{t(lang, "tabCurrency")}</h3>
              <label>{t(lang, "currencyLabel")}
                <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
                  <option value="BDT">BDT (৳)</option>
                  <option value="USD">USD ($)</option>
                  <option value="INR">INR (₹)</option>
                </select>
              </label>
              <label>{t(lang, "symbolPositionLabel")}
                <select value={symbolPosition} onChange={(e) => setSymbolPosition(e.target.value as "before" | "after")}>
                  <option value="before">{t(lang, "symbolBeforeOpt")}</option>
                  <option value="after">{t(lang, "symbolAfterOpt")}</option>
                </select>
              </label>
              <label>{t(lang, "decimalPlacesLabel")}
                <select value={decimalPlaces} onChange={(e) => setDecimalPlaces(Number(e.target.value) as 0 | 2)}>
                  <option value={0}>{formatNum(0, lang)}</option>
                  <option value={2}>{formatNum(2, lang)}</option>
                </select>
              </label>
              <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
            </form>
          )}

          {/* 7. Language & Country + Client ID Start & Promise Days (0-5) */}
          {tab === "language_country" && (
            <div style={{ display: "grid", gap: 16 }}>
              <form className="card form" onSubmit={saveLocale}>
                <h3>{t(lang, "tabLanguageCountry")}</h3>
                <label>{t(lang, "defaultLangLabel")}
                  <select value={defaultLang} onChange={(e) => setDefaultLang(e.target.value as "bn" | "en")}>
                    <option value="bn">বাংলা</option>
                    <option value="en">English</option>
                  </select>
                </label>
                <label>{t(lang, "countryLabel")}
                  <select value={country} onChange={(e) => setCountry(e.target.value)}>
                    <option value="Bangladesh">{t(lang, "countryBangladeshOpt")}</option>
                  </select>
                </label>
                <label>{t(lang, "timezoneLabel")}
                  <select value={timezone} onChange={(e) => setTimezone(e.target.value)}>
                    <option value="Asia/Dhaka">Asia/Dhaka (+06:00)</option>
                  </select>
                </label>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </form>

              <form
                className="card form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  setErr(null);
                  try {
                    await api("/v1/merchant/settings/client-id", {
                      method: "PATCH",
                      json: {
                        clientIdStart,
                        clientIdMode,
                        promiseDaysCap,
                        ownerPromiseDays,
                      },
                    });
                    setMsg(t(lang, "save") + " ✓");
                    loadAll();
                  } catch (ex) {
                    setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
                  }
                }}
              >
                <h3>{t(lang, "clientIdStartLabel")} & {t(lang, "promiseDaysLabel")}</h3>
                {isMerchant && (
                  <>
                    <label>{t(lang, "clientIdStartLabel")}
                      <input value={clientIdStart} onChange={(e) => setClientIdStart(e.target.value)} placeholder="100 / ANQ / 890@ / FM00" />
                    </label>
                    <label>{t(lang, "clientIdModeLabel")}
                      <select value={clientIdMode} onChange={(e) => setClientIdMode(e.target.value as "series" | "pppoe")}>
                        <option value="series">{t(lang, "clientIdSeriesOpt")}</option>
                        {clientIdPppoeAllowed && <option value="pppoe">{t(lang, "clientIdPppoeOpt")}</option>}
                      </select>
                    </label>
                  </>
                )}
                <label>{t(lang, "promiseDaysLabel")}
                  <input type="number" min={0} max={promiseDaysCap} value={ownerPromiseDays} onChange={(e) => setOwnerPromiseDays(Number(e.target.value))} />
                </label>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </form>
            </div>
          )}

          {/* 7.5 Telegram Alert Settings */}
          {tab === "telegram" && (
            <form
              className="card form"
              onSubmit={async (e) => {
                e.preventDefault();
                setErr(null);
                try {
                  const recipients = tgRecipientsText
                    .split(/\r?\n/)
                    .map((s) => s.trim())
                    .filter(Boolean)
                    .map((chatId, idx) => ({ chatId, label: `Chat ${idx + 1}`, role: "merchant", enabled: true }));
                  await api("/v1/merchant/settings/telegram", {
                    method: "PATCH",
                    json: {
                      ...(tgBotToken.trim() ? { botToken: tgBotToken.trim() } : {}),
                      recipients,
                      notifyIncident: tgNotifyIncident,
                      notifyUpdate: tgNotifyUpdate,
                      notifyRecovery: tgNotifyRecovery,
                      notifyAbnormalBw: tgNotifyAbnormalBw,
                      thresholds: tgThresholds,
                    },
                  });
                  setTgBotToken("");
                  setMsg(`${t(lang, "telegramSettingsTitle")} ✓`);
                  loadAll();
                } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <h3 style={{ margin: 0 }}>{t(lang, "telegramSettingsTitle")}</h3>
                <span className={`pill ${tgConfigured ? "green" : "amber"}`}>
                  {tgConfigured ? t(lang, "telegramConfiguredBadge") : t(lang, "telegramNotConfiguredBadge")}
                </span>
              </div>
              {tgHasToken && (
                <div style={{ fontSize: 12.5, color: "var(--muted)" }}>{t(lang, "savedTokenLabel")}: <code>{tgMaskedToken ?? "••••••"}</code></div>
              )}
              <label>{t(lang, "botTokenLabel")}
                <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                  <input type={showTgToken ? "text" : "password"} autoComplete="new-password" value={tgBotToken} onChange={(e) => setTgBotToken(e.target.value)} placeholder={tgHasToken ? "••••••" : "123456:ABC-DEF..."} style={{ width: "100%", paddingRight: 36 }} />
                  <button type="button" aria-label={showTgToken ? "Hide" : "Show"} onClick={() => setShowTgToken((v) => !v)} style={{ position: "absolute", right: 8, background: "transparent", border: 0, cursor: "pointer", padding: 2, fontSize: 15, color: "var(--muted)" }}><Icon name={showTgToken ? "eyeOff" : "eye"} size={16} /></button>
                </div>
              </label>
              <label>{t(lang, "recipientsLabel")}
                <textarea rows={3} value={tgRecipientsText} onChange={(e) => setTgRecipientsText(e.target.value)} placeholder="-1001234567890" />
              </label>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 8 }}>
                <label style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={tgNotifyIncident} onChange={(e) => setTgNotifyIncident(e.target.checked)} /> {t(lang, "tgIncidentAlertsCheck")}</label>
                <label style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={tgNotifyUpdate} onChange={(e) => setTgNotifyUpdate(e.target.checked)} /> {t(lang, "tgStatusUpdatesCheck")}</label>
                <label style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={tgNotifyRecovery} onChange={(e) => setTgNotifyRecovery(e.target.checked)} /> {t(lang, "tgRecoveryAlertsCheck")}</label>
                <label style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={tgNotifyAbnormalBw} onChange={(e) => setTgNotifyAbnormalBw(e.target.checked)} /> {t(lang, "abnormalBwTitle")}</label>
              </div>

              <div style={{ border: "1px solid var(--line)", borderRadius: 10, padding: 12, marginTop: 6 }}>
                <strong style={{ fontSize: 13.5 }}>{t(lang, "areaDownThresholdsTitle")}</strong>
                <div className="wiz-grid" style={{ marginTop: 8 }}>
                  {(["pon", "box", "area", "zone", "pop"] as const).map((sc) => (
                    <div key={sc} style={{ display: "flex", gap: 8, alignItems: "center", border: "1px solid var(--line)", borderRadius: 8, padding: 8 }}>
                      <strong style={{ minWidth: 48, textTransform: "uppercase", fontSize: 12 }}>{sc}</strong>
                      <label style={{ fontSize: 11.5, flex: 1 }}>
                        {t(lang, "minDownLabel")}
                        <input
                          type="number"
                          min={1}
                          value={tgThresholds[`${sc}_min_down`] ?? 3}
                          onChange={(e) => setTgThresholds((prev) => ({ ...prev, [`${sc}_min_down`]: Math.max(1, Number(e.target.value) || 1) }))}
                        />
                      </label>
                      <label style={{ fontSize: 11.5, flex: 1 }}>
                        {t(lang, "pctDownLabel")}
                        <input
                          type="number"
                          min={1}
                          max={100}
                          value={tgThresholds[`${sc}_pct`] ?? 30}
                          onChange={(e) => setTgThresholds((prev) => ({ ...prev, [`${sc}_pct`]: Math.min(100, Math.max(1, Number(e.target.value) || 1)) }))}
                        />
                      </label>
                    </div>
                  ))}
                  <label style={{ fontSize: 12 }}>
                    {t(lang, "abnormalBwMultLabel")}
                    <input
                      type="number"
                      min={1}
                      max={50}
                      step="0.5"
                      value={tgThresholds.abnormal_bw_mult ?? 3}
                      onChange={(e) => setTgThresholds((prev) => ({ ...prev, abnormal_bw_mult: Math.max(1, Number(e.target.value) || 3) }))}
                    />
                  </label>
                </div>
              </div>

              <div className="banner" style={{ marginTop: 8, display: "grid", gap: 4, fontSize: 12.5 }}>
                <strong>{t(lang, "botFatherGuideTitle")}</strong>
                <div>{t(lang, "botFatherStep1")}</div>
                <div>{t(lang, "botFatherStep2")}</div>
                <div>{t(lang, "botFatherStep3")}</div>
                <div>{t(lang, "botFatherStep4")}</div>
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
                <button
                  type="button"
                  className="sc-btn"
                  onClick={async () => {
                    setErr(null);
                    try {
                      await api("/v1/merchant/settings/telegram/test", { method: "POST", json: {} });
                      setMsg(`${t(lang, "testMsgBtn")} ✓`);
                    } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
                  }}
                >
                  {t(lang, "testMsgBtn")}
                </button>
              </div>
            </form>
          )}

          {/* 7.6 White-Label Branding */}
          {tab === "white_label" && (
            <form
              className="card form"
              onSubmit={async (e) => {
                e.preventDefault();
                setErr(null);
                try {
                  await api("/v1/merchant/settings/white-label", {
                    method: "PATCH",
                    json: {
                      brandColor: wlBrandColor,
                      customDomain: wlCustomDomain.trim() || null,
                      subdomainSlug: wlSubdomainSlug.trim() || null,
                    },
                  });
                  if (typeof document !== "undefined") {
                    document.documentElement.style.setProperty("--signal", wlBrandColor);
                  }
                  setMsg(`${t(lang, "whiteLabelTitle")} ✓`);
                  loadAll();
                } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
              }}
            >
              <h3>{t(lang, "whiteLabelTitle")} {wlActive ? <span className="pill green">{t(lang, "activeBadge")}</span> : <span className="pill gray">{t(lang, "extraServiceBadge")}</span>}</h3>
              <div>
                <a
                  className="sc-btn"
                  href={wlSubdomainSlug ? `/portal-expire/?slug=${encodeURIComponent(wlSubdomainSlug)}` : "/portal-expire/"}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t(lang, "openHostedExpirePreviewBtn")}
                </a>
              </div>
              <label>{t(lang, "brandColorLabel")}
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <input type="color" value={wlBrandColor} onChange={(e) => setWlBrandColor(e.target.value)} style={{ width: 54, padding: 2 }} />
                  <input value={wlBrandColor} onChange={(e) => setWlBrandColor(e.target.value)} style={{ maxWidth: 130 }} />
                </div>
              </label>
              <label>{t(lang, "customDomainLabel")}
                <input value={wlCustomDomain} onChange={(e) => setWlCustomDomain(e.target.value)} placeholder="billing.myisp.com" />
              </label>
              <label>{t(lang, "subdomainLabel")}
                <input value={wlSubdomainSlug} onChange={(e) => setWlSubdomainSlug(e.target.value)} placeholder="myisp" />
              </label>
              <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
            </form>
          )}

          {/* Asset Categories Manager (5.6) */}
          {tab === "asset_categories" && (
            <div className="card" style={{ display: "grid", gap: 12 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "assetCategoriesTab")}</h3>
              <form
                className="toolbar"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!newAssetCatName.trim()) return;
                  setErr(null);
                  try {
                    await api("/v1/merchant/assets/categories", {
                      method: "POST",
                      json: { name: newAssetCatName.trim(), usefulLifeYears: Math.max(0.5, Number(newAssetCatLife) || 5) },
                    });
                    setNewAssetCatName("");
                    setNewAssetCatLife("5");
                    setMsg(t(lang, "savedMsg"));
                    loadAll();
                  } catch (ex) {
                    setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
                  }
                }}
              >
                <input required placeholder={t(lang, "nameCol")} value={newAssetCatName} onChange={(e) => setNewAssetCatName(e.target.value)} />
                <input type="number" min={0.5} max={50} step={0.5} value={newAssetCatLife} onChange={(e) => setNewAssetCatLife(e.target.value)} style={{ maxWidth: 110 }} />
                <button type="submit" className="sc-btn primary">{t(lang, "addBtn")}</button>
              </form>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>{t(lang, "nameCol")}</th><th>{t(lang, "usefulLifeYearsLabel")}</th><th /></tr></thead>
                  <tbody>
                    {assetCats.map((ac) => (
                      <tr key={ac.id}>
                        <td><strong>{ac.name}</strong></td>
                        <td>{formatNum(ac.usefulLifeYears, lang)}</td>
                        <td>
                          <button
                            type="button"
                            className="sc-btn danger"
                            onClick={async () => {
                              if (!window.confirm(`${t(lang, "deleteBtn")}: ${ac.name}?`)) return;
                              await api(`/v1/merchant/assets/categories/${ac.id}`, { method: "DELETE" });
                              loadAll();
                            }}
                          >
                            {t(lang, "deleteBtn")}
                          </button>
                        </td>
                      </tr>
                    ))}
                    {assetCats.length === 0 && <tr><td colSpan={3} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* 8. Extra Services */}
          {tab === "extra" && (
            <div style={{ display: "grid", gap: 12 }}>
              {extras.map((x) => (
                <div key={x.code} className="card" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <strong>{x.name}</strong>
                      {x.active && <span className="pill green">{t(lang, "activeBadge")}{x.quantity > 1 ? ` x${formatNum(x.quantity, lang)}` : ""}</span>}
                    </div>
                    <div style={{ color: "var(--muted)", fontSize: 13 }}>{x.description}</div>
                    <div style={{ fontSize: 13, marginTop: 4 }}>
                      <strong>{x.pricePaisa > 0 ? formatMoney(x.pricePaisa, lang) : t(lang, "freeStatus")}</strong> · {x.billingCycle}
                    </div>
                  </div>
                  <button type="button" className={`sc-btn ${x.active ? "" : "primary"}`} onClick={async () => {
                    try {
                      await api(`/v1/merchant/settings/extra-services/${x.code}/toggle`, {
                        method: "POST",
                        json: { active: x.stackable ? true : !x.active, quantity: 1 },
                      });
                      setMsg(`${x.name} ✓`);
                      loadAll();
                    } catch (e) {
                      setMsg(errText(lang, e));
                    }
                  }}>
                    {x.active ? (x.stackable ? t(lang, "addMoreBtn") : formatStatusLabel("disabled", lang)) : t(lang, "activateBtn")}
                  </button>
                </div>
              ))}
              {extras.length === 0 && <div className="card" style={{ color: "var(--muted)" }}>{t(lang, "noExtraServicesMsg")}</div>}
            </div>
          )}
        </div>
      </div>
    </Shell>
  );
}

export default function SettingsPage() {
  return (
    <Suspense fallback={<div style={{ padding: 24 }}>…</div>}>
      <SettingsInner />
    </Suspense>
  );
}
