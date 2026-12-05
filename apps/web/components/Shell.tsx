"use client";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api, ApiError, type Me } from "../lib/api";
import { t, type DictKey, type Lang } from "../lib/i18n";

interface NavEntry {
  key: DictKey;
  href?: string;
}

const GROUPS: { titleKey: DictKey; items: NavEntry[] }[] = [
  { titleKey: "overview", items: [{ key: "dashboard", href: "/" }, { key: "clients", href: "/clients/" }, { key: "packages" }] },
  { titleKey: "network", items: [{ key: "mikrotik", href: "/mikrotik/" }, { key: "olt" }, { key: "ipLog" }, { key: "bandwidth" }] },
  { titleKey: "billing", items: [{ key: "collect", href: "/collect/" }, { key: "unmatchedPayments", href: "/payments/" }, { key: "reports", href: "/reports/" }, { key: "accounts", href: "/accounts/" }] },
  { titleKey: "supportComms", items: [{ key: "tickets", href: "/tickets/" }, { key: "sms", href: "/sms/" }] },
  { titleKey: "manage", items: [{ key: "reseller" }, { key: "employees", href: "/employees/" }, { key: "inventory", href: "/inventory/" }, { key: "hrm" }, { key: "activity", href: "/activity/" }, { key: "trash", href: "/trash/" }, { key: "backup" }, { key: "profile", href: "/profile/" }, { key: "settings", href: "/settings/" }] },
];

const TITLE_KEYS: Record<string, DictKey> = {
  "/": "dashboard",
  "/clients/": "clients",
  "/clients/new/": "newClient",
  "/mikrotik/": "mikrotik",
  "/collect/": "collect",
  "/payments/": "unmatchedPayments",
  "/tickets/": "tickets",
  "/sms/": "sms",
  "/inventory/": "inventory",
  "/accounts/": "accounts",
  "/employees/": "employees",
  "/activity/": "activity",
  "/trash/": "trash",
  "/reports/": "reports",
  "/profile/": "profile",
  "/settings/": "settings",
};

interface AppShellCtx {
  me: Me | null;
  lang: Lang;
  theme: "dark" | "light";
  toggleLang: () => void;
  toggleTheme: () => void;
}

const Ctx = createContext<AppShellCtx>({
  me: null,
  lang: "bn",
  theme: "dark",
  toggleLang: () => {},
  toggleTheme: () => {},
});

export function useAppShell() {
  return useContext(Ctx);
}

export function Shell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [lang, setLang] = useState<Lang>("bn");
  const [theme, setTheme] = useState<"dark" | "light">("dark");

  useEffect(() => {
    const savedLang = (typeof window !== "undefined" && localStorage.getItem("isp_lang")) as Lang | null;
    const savedTheme = (typeof window !== "undefined" && localStorage.getItem("isp_theme")) as "dark" | "light" | null;
    if (savedLang === "bn" || savedLang === "en") setLang(savedLang);
    if (savedTheme === "dark" || savedTheme === "light") setTheme(savedTheme);

    api<Me>("/v1/auth/me")
      .then((u) => {
        setMe(u);
        if (u.lang === "bn" || u.lang === "en") setLang(u.lang);
        if (u.theme === "dark" || u.theme === "light") setTheme(u.theme);
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) router.replace("/login/");
      });
  }, [router]);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = theme;
    }
  }, [theme]);

  const toggleLang = () => {
    const next: Lang = lang === "bn" ? "en" : "bn";
    setLang(next);
    if (typeof window !== "undefined") localStorage.setItem("isp_lang", next);
    api("/v1/auth/preferences", { method: "PATCH", json: { lang: next } }).catch(() => {});
  };

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    if (typeof window !== "undefined") localStorage.setItem("isp_theme", next);
    api("/v1/auth/preferences", { method: "PATCH", json: { theme: next } }).catch(() => {});
  };

  const titleKey = TITLE_KEYS[pathname] ?? "appName";

  return (
    <Ctx.Provider value={{ me, lang, theme, toggleLang, toggleTheme }}>
      <div className="app">
        <aside className="sidebar">
          <div className="brand">
            <div className="logo-mark">I</div>
            <div>
              <h1>{t(lang, "appName")}</h1>
              <p>{me ? me.name : "…"}</p>
            </div>
          </div>
          <nav className="nav">
            {GROUPS.map((g) => (
              <div key={g.titleKey}>
                <div className="nav-group">{t(lang, g.titleKey)}</div>
                {g.items.map((it) =>
                  it.href ? (
                    <Link key={it.key} href={it.href} className={`nav-item${pathname === it.href ? " active" : ""}`}>
                      {t(lang, it.key)}
                    </Link>
                  ) : (
                    <span key={it.key} className="nav-item soon" aria-disabled="true">
                      {t(lang, it.key)}
                      <span className="tag">{t(lang, "soon")}</span>
                    </span>
                  ),
                )}
              </div>
            ))}
          </nav>
        </aside>
        <div className="main">
          <header className="topbar">
            <h2>{t(lang, titleKey)}</h2>
            <div className="shortcuts">
              <button type="button" className="sc-btn" onClick={toggleLang}>{t(lang, "langToggle")}</button>
              <button type="button" className="sc-btn" onClick={toggleTheme}>
                {theme === "dark" ? t(lang, "themeLight") : t(lang, "themeDark")}
              </button>
              <Link className="sc-btn" href="/tickets/">{t(lang, "supportTicket")}</Link>
              <Link className="sc-btn" href="/collect/">{t(lang, "collectBill")}</Link>
              <Link className="sc-btn" href="/sms/">{t(lang, "sendSms")}</Link>
            </div>
          </header>
          <main className="content">{children}</main>
        </div>
      </div>
    </Ctx.Provider>
  );
}
