"use client";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { BrandMark, BrandWordmark } from "../../components/BrandMark";
import { api } from "../../lib/api";
import { t, type Lang } from "../../lib/i18n";

export default function LoginPage() {
  const router = useRouter();
  const [lang, setLang] = useState<Lang>("en");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const saved = typeof window !== "undefined" ? localStorage.getItem("isp_lang") : null;
    if (saved === "bn" || saved === "en") setLang(saved);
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
      await api("/v1/auth/login", { method: "POST", json: { email: f.get("email"), password: f.get("password") } });
      router.replace("/");
    } catch (ex) {
      setErr((ex as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-wrap">
      <div style={{ position: "fixed", top: 16, right: 16 }}>
        <div className="lang-pill">
          <button type="button" className={lang === "en" ? "active" : ""} onClick={() => switchLang("en")}>EN</button>
          <button type="button" className={lang === "bn" ? "active" : ""} onClick={() => switchLang("bn")}>বাংলা</button>
        </div>
      </div>
      <div className="login-brand">
        <BrandMark size={64} />
        <BrandWordmark large />
      </div>
      <form className="login-card" onSubmit={onSubmit}>
        <h2>{t(lang, "loginTitle")}</h2>
        <p style={{ color: "var(--muted)", margin: 0 }}>{t(lang, "loginSubtitle")}</p>
        <label htmlFor="email">{t(lang, "emailInputLabel")}</label>
        <input id="email" name="email" type="email" autoComplete="username" required />
        <label htmlFor="password">{t(lang, "passwordInputLabel")}</label>
        <input id="password" name="password" type="password" autoComplete="current-password" required />
        {err && <div className="error" style={{ marginTop: 14 }}>{err}</div>}
        <button type="submit" disabled={busy}>{busy ? t(lang, "signingInBtn") : t(lang, "signInBtn")}</button>
      </form>
    </div>
  );
}
