"use client";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { BrandMark } from "../../components/BrandMark";
import { api } from "../../lib/api";
import { formatNum } from "../../lib/format";
import { t, type Lang } from "../../lib/i18n";

export default function LoginPage() {
  const router = useRouter();
  const [lang, setLang] = useState<Lang>("en");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [showPrivacy, setShowPrivacy] = useState(false);
  const [branding, setBranding] = useState<{ companyName: string; logoDataUrl: string | null }>({
    companyName: "AutoNovaQ ISP Billing",
    logoDataUrl: null,
  });

  useEffect(() => {
    const saved = typeof window !== "undefined" ? localStorage.getItem("isp_lang") : null;
    if (saved === "bn" || saved === "en") setLang(saved);
    if (typeof document !== "undefined") document.documentElement.dataset.theme = "light";
    api<{ companyName: string; logoDataUrl: string | null }>("/v1/auth/branding")
      .then((b) => setBranding(b))
      .catch(() => {});
  }, []);

  const switchLang = (next: Lang) => {
    setLang(next);
    if (typeof window !== "undefined") localStorage.setItem("isp_lang", next);
  };

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setErr(null);
    try {
      // Point 28: Password-only login (no 2FA prompt gate)
      await api("/v1/auth/login", {
        method: "POST",
        json: { email: f.get("email"), password: f.get("password"), rememberMe },
      });
      await api("/v1/auth/preferences", { method: "PATCH", json: { lang } }).catch(() => {});
      router.replace("/");
    } catch (ex) {
      setErr((ex as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-wrap" style={{ position: "relative", padding: "32px 16px 72px" }}>
      <div style={{ position: "fixed", top: 16, right: 16 }}>
        <div className="lang-pill">
          <button type="button" className={lang === "en" ? "active" : ""} onClick={() => switchLang("en")}>EN</button>
          <button type="button" className={lang === "bn" ? "active" : ""} onClick={() => switchLang("bn")}>বাংলা</button>
        </div>
      </div>

      {/* Top Merchant Logo & Business Name */}
      <div className="login-brand">
        {branding.logoDataUrl ? (
          <img
            src={branding.logoDataUrl}
            alt={branding.companyName}
            style={{ width: 72, height: 72, objectFit: "contain", borderRadius: 16, background: "rgba(255,255,255,.1)", padding: 6 }}
          />
        ) : (
          <BrandMark size={64} />
        )}
        <div style={{ textAlign: "center" }}>
          <div className="login-brand-title" style={{ fontSize: 23, fontWeight: 800, letterSpacing: "-0.01em" }}>
            {branding.companyName}
          </div>
          <div className="login-brand-sub" style={{ fontSize: 13, fontWeight: 600 }}>
            {t(lang, "appTagline")}
          </div>
        </div>
      </div>

      <form className="login-card" onSubmit={onSubmit}>
        <h2>{t(lang, "loginTitle")}</h2>
        <p style={{ color: "var(--muted)", margin: 0 }}>{t(lang, "loginSubtitle")}</p>
        <label htmlFor="email">{t(lang, "emailOrUsernameLabel")}</label>
        <input id="email" name="email" type="text" autoComplete="username" required />
        <label htmlFor="password">{t(lang, "passwordInputLabel")}</label>
        <div className="pw-input-wrap">
          <input
            id="password"
            name="password"
            type={showPassword ? "text" : "password"}
            autoComplete="current-password"
            required
          />
          <button
            type="button"
            className="pw-eye-btn"
            aria-label={showPassword ? t(lang, "hidePasswordLabel") : t(lang, "showPasswordLabel")}
            title={showPassword ? t(lang, "hidePasswordLabel") : t(lang, "showPasswordLabel")}
            aria-pressed={showPassword}
            onClick={() => setShowPassword((v) => !v)}
          >
            {showPassword ? (
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M17.94 17.94A10.94 10.94 0 0 1 12 20c-7 0-11-8-11-8a21.77 21.77 0 0 1 5.06-6.94" />
                <path d="M9.9 4.24A10.94 10.94 0 0 1 12 4c7 0 11 8 11 8a21.77 21.77 0 0 1-2.16 3.19" />
                <path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" />
                <line x1="1" y1="1" x2="23" y2="23" />
              </svg>
            ) : (
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
            )}
          </button>
        </div>

        <label style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 12, fontSize: 13.5, fontWeight: 500, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={rememberMe}
            onChange={(e) => setRememberMe(e.target.checked)}
            style={{ width: 16, height: 16, minHeight: 16, margin: 0 }}
          />
          <span>{t(lang, "rememberMe")}</span>
        </label>

        {err && <div className="error" style={{ marginTop: 14 }}>{err}</div>}
        <button type="submit" disabled={busy}>{busy ? t(lang, "signingInBtn") : t(lang, "signInBtn")}</button>
      </form>

      {/* Footer: Copyright + Business Name + Privacy Policy */}
      <footer className="login-footer" style={{ marginTop: 22, textAlign: "center", fontSize: 12.5 }}>
        <span>© {formatNum(new Date().getFullYear(), lang)} {branding.companyName} · {t(lang, "allRightsReserved")} · </span>
        <button
          type="button"
          onClick={() => setShowPrivacy(true)}
          style={{ background: "none", border: 0, color: "var(--green-600)", fontWeight: 700, textDecoration: "underline", padding: 0, minHeight: "auto", fontSize: 12.5 }}
        >
          {t(lang, "privacyPolicy")}
        </button>
      </footer>

      {showPrivacy && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "privacyPolicy")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setShowPrivacy(false)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <p style={{ fontSize: 13.5, color: "var(--muted)" }}>
              {branding.companyName}: {t(lang, "privacyPolicyBody")}
            </p>
            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 12 }}>
              <button type="button" className="sc-btn primary" onClick={() => setShowPrivacy(false)}>{t(lang, "okBtn")}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
