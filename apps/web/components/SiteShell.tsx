"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { formatNum } from "../lib/format";
import { t } from "../lib/i18n";
import { Wordmark } from "./BrandMark";
import { Icon } from "./Icon";
import { useAppShell } from "./Shell";

export function LangTheme() {
  const { lang, theme, setLanguage, toggleTheme } = useAppShell();
  return (
    <>
      <div className="lang-pill">
        <button type="button" className={lang === "en" ? "active" : ""} onClick={() => setLanguage("en")}>EN</button>
        <button type="button" className={lang === "bn" ? "active" : ""} onClick={() => setLanguage("bn")}>বাংলা</button>
      </div>
      <button type="button" className="icon-btn" onClick={toggleTheme} aria-label={t(lang, "s_theme")} title={t(lang, "s_theme")}>
        <Icon name={theme === "dark" ? "sun" : "moon"} />
      </button>
    </>
  );
}

export function SiteShell({ children }: { children: ReactNode }) {
  const { lang, me } = useAppShell();
  const path = usePathname();
  const [stuck, setStuck] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const on = () => setStuck(window.scrollY > 8);
    on();
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, []);
  useEffect(() => setOpen(false), [path]);
  const link = (href: string, label: string) => <Link href={href} className={path === href ? "active" : ""}>{label}</Link>;
  return (
    <>
      <header className={`site-head${stuck || open ? " stuck" : ""}`}>
        <div className="site-wrap">
          <Link href="/" className="wordmark"><Wordmark /></Link>
          <nav className={`site-nav${open ? " open" : ""}`}>
            {link("/features/", t(lang, "s_navFeatures"))}
            {link("/pricing/", t(lang, "s_navPricing"))}
            {open && (me ? link("/dashboard/", t(lang, "s_openDashboard")) : link("/login/", t(lang, "s_signIn")))}
          </nav>
          <div className="site-actions">
            <LangTheme />
            {me ? (
              <Link className="sc-btn primary hide-sm" href="/dashboard/">{t(lang, "s_openDashboard")}</Link>
            ) : (
              <>
                <Link className="sc-btn hide-sm" href="/login/">{t(lang, "s_signIn")}</Link>
                <Link className="sc-btn primary hide-sm" href="/signup/">{t(lang, "s_startFree")}</Link>
              </>
            )}
            <button type="button" className="icon-btn site-menu-btn" onClick={() => setOpen(!open)} aria-expanded={open} aria-label={t(lang, "s_menu")}><Icon name={open ? "close" : "menu"} /></button>
          </div>
        </div>
      </header>
      <main>{children}</main>
      <footer className="site-foot">
        <div className="site-wrap">
          <span className="wordmark"><Wordmark size={24} /></span>
          <Link href="/features/">{t(lang, "s_navFeatures")}</Link>
          <Link href="/pricing/">{t(lang, "s_navPricing")}</Link>
          <Link href="/terms/">{t(lang, "s_terms")}</Link>
          <Link href="/privacy/">{t(lang, "s_privacy")}</Link>
          <span className="copy">© {formatNum(new Date().getFullYear(), lang)} AutoNovaQ · {t(lang, "s_footRights")}</span>
        </div>
      </footer>
    </>
  );
}

/** Split screen used by sign-in, sign-up and password pages. */
export function AuthShell({ title, sub, children, brand }: { title: string; sub: string; children: ReactNode; brand?: ReactNode }) {
  const { lang } = useAppShell();
  return (
    <div className="auth">
      <aside className="auth-side">
        <Link href="/" className="wordmark"><Wordmark /></Link>
        <div>
          <h1>{t(lang, "s_sideTitle")}</h1>
          <ul>
            {(["s_side1", "s_side2", "s_side3"] as const).map((k) => <li key={k}><Icon name="check" />{t(lang, k)}</li>)}
          </ul>
        </div>
        <span className="hint">© {formatNum(new Date().getFullYear(), lang)} AutoNovaQ</span>
      </aside>
      <main className="auth-main">
        <div className="auth-top">
          <Link href="/" className="wordmark"><Wordmark /></Link>
          <LangTheme />
        </div>
        <div className="auth-form">
          {brand}
          <h2>{title}</h2>
          <p>{sub}</p>
          {children}
        </div>
        <div className="auth-foot">
          <Link href="/terms/">{t(lang, "s_terms")}</Link> · <Link href="/privacy/">{t(lang, "s_privacy")}</Link>
        </div>
      </main>
    </div>
  );
}
