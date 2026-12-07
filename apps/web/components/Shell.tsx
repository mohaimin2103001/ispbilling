"use client";
import { formatBDT } from "@isp/domain";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, ApiError, type Me } from "../lib/api";
import { t, type DictKey, type Lang } from "../lib/i18n";
import { BrandMark } from "./BrandMark";
import { DateInput } from "./DateInput";

const NAV_ITEMS: { key: DictKey; href: string }[] = [
  { key: "dashboard", href: "/" },
  { key: "clients", href: "/clients/" },
  { key: "mikrotik", href: "/mikrotik/" },
  { key: "onlineOfflineNav", href: "/online/" },
  { key: "olt", href: "/olt/" },
  { key: "networkDiagramNav", href: "/network-diagram/" },
  { key: "bandwidthNav", href: "/bandwidth/" },
  { key: "alertsNav", href: "/alerts/" },
  { key: "popZoneArea", href: "/hierarchy/" },
  { key: "ipLog", href: "/ip-logs/" },
  { key: "collect", href: "/collect/" },
  { key: "reports", href: "/reports/" },
  { key: "expiryCalendar", href: "/expiry-calendar/" },
  { key: "dueNav", href: "/due/" },
  { key: "packages", href: "/packages/" },
  { key: "paymentGateway", href: "/settings/" },
  { key: "reseller", href: "/resellers/" },
  { key: "tickets", href: "/tickets/" },
  { key: "sms", href: "/sms/" },
  { key: "customerApp", href: "/customer-app/" },
  { key: "inventory", href: "/inventory/" },
  { key: "accounts", href: "/accounts/" },
  { key: "employees", href: "/employees/" },
  { key: "backup", href: "/backup/" },
  { key: "activity", href: "/activity/" },
  { key: "settings", href: "/settings/" },
];

interface AppShellCtx {
  me: Me | null;
  lang: Lang;
  theme: "dark" | "light";
  toggleLang: () => void;
  toggleTheme: () => void;
}

const Ctx = createContext<AppShellCtx>({
  me: null,
  lang: "en",
  theme: "light",
  toggleLang: () => {},
  toggleTheme: () => {},
});

export function useAppShell() {
  return useContext(Ctx);
}

interface BranchItem {
  id: string;
  name: string;
  clientCount?: number;
}

export function Shell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [lang, setLang] = useState<Lang>("en");
  const [theme, setTheme] = useState<"dark" | "light">("light");

  // Topbar data
  const [smsBalancePaisa, setSmsBalancePaisa] = useState<number | null>(null);
  const [unmatchedCount, setUnmatchedCount] = useState(0);
  const [activeAlertsCount, setActiveAlertsCount] = useState(0);
  const [criticalAlertsCount, setCriticalAlertsCount] = useState(0);
  const [branches, setBranches] = useState<BranchItem[]>([]);
  const [currentBranchId, setCurrentBranchId] = useState<string | null>(null);
  const [bizName, setBizName] = useState("AutoNovaQ ISP");
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [logoBroken, setLogoBroken] = useState(false);
  const [planSub, setPlanSub] = useState("Starter");

  // Popovers & Less-Info modal
  const [menuOpen, setMenuOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [searchQ, setSearchQ] = useState("");
  const [searchHits, setSearchHits] = useState<{ id: string; name: string; pppoeUsername: string; branchName?: string }[]>([]);

  const [showAddUser, setShowAddUser] = useState(false);
  const [packages, setPackages] = useState<{ id: string; name: string; pricePaisa: number }[]>([]);
  const [pppoeUsername, setPppoeUsername] = useState("");
  const [pppoePassword, setPppoePassword] = useState("");
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [packageId, setPackageId] = useState("");
  const [expireDate, setExpireDate] = useState("");
  const [addErr, setAddErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const loadContext = () => {
    api<Me>("/v1/auth/me")
      .then((u) => {
        setMe(u);
        if (u.lang === "bn" || u.lang === "en") setLang(u.lang);
        if (u.theme === "dark" || u.theme === "light") setTheme(u.theme);
        if (u.branchId) setCurrentBranchId(u.branchId);
        if (u.role !== "reseller" && u.role !== "sub_reseller" && u.role !== "retailer") {
          api<{ currentBranchId: string | null; items: BranchItem[] }>("/v1/merchant/branches/accessible")
            .then((b) => {
              setBranches(b.items);
              if (b.currentBranchId) setCurrentBranchId(b.currentBranchId);
            })
            .catch(() => {});
        }
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) router.replace("/login/");
      });

    api<{
      smsBalancePaisa: number;
      actionCounters: { unmatchedPaymentsWaiting: number };
      networkAlertsSummary?: { activeAlerts: number; critical: number };
    }>("/v1/merchant/billing/dashboard")
      .then((d) => {
        setSmsBalancePaisa(d.smsBalancePaisa);
        setUnmatchedCount(d.actionCounters?.unmatchedPaymentsWaiting ?? 0);
        if (d.networkAlertsSummary) {
          setActiveAlertsCount(d.networkAlertsSummary.activeAlerts);
          setCriticalAlertsCount(d.networkAlertsSummary.critical);
        }
      })
      .catch(() => {});

    api<{ summary: { activeAlerts: number; critical: number } }>("/v1/merchant/alerts")
      .then((a) => {
        setActiveAlertsCount(a.summary.activeAlerts);
        setCriticalAlertsCount(a.summary.critical);
      })
      .catch(() => {});

    api<{ profile: { companyName: string; logoDataUrl: string | null; planName: string }; usedClients: number; effectiveClientLimit: number }>("/v1/merchant/profile")
      .then((p) => {
        if (p.profile.companyName) setBizName(p.profile.companyName);
        if (p.profile.logoDataUrl) {
          setLogoUrl(p.profile.logoDataUrl);
          setLogoBroken(false);
        }
        setPlanSub(`${p.profile.planName} · ${p.usedClients} / ${p.effectiveClientLimit} users`);
      })
      .catch(() => {});
  };

  useEffect(() => {
    const savedLang = (typeof window !== "undefined" && localStorage.getItem("isp_lang")) as Lang | null;
    const savedTheme = (typeof window !== "undefined" && localStorage.getItem("isp_theme")) as "dark" | "light" | null;
    if (savedLang === "bn" || savedLang === "en") setLang(savedLang);
    if (savedTheme === "dark" || savedTheme === "light") setTheme(savedTheme);
    loadContext();
    const onAlertsUpdated = () => {
      api<{ summary: { activeAlerts: number; critical: number } }>("/v1/merchant/alerts")
        .then((a) => {
          setActiveAlertsCount(a.summary.activeAlerts);
          setCriticalAlertsCount(a.summary.critical);
        })
        .catch(() => {});
    };
    window.addEventListener("alerts-updated", onAlertsUpdated);
    return () => window.removeEventListener("alerts-updated", onAlertsUpdated);
  }, [router]);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = theme;
    }
  }, [theme]);

  useEffect(() => {
    if (searchQ.trim().length < 2) {
      setSearchHits([]);
      return;
    }
    const timer = setTimeout(() => {
      api<{ items: typeof searchHits }>(`/v1/merchant/search?q=${encodeURIComponent(searchQ.trim())}`)
        .then((r) => setSearchHits(r.items))
        .catch(() => setSearchHits([]));
    }, 250);
    return () => clearTimeout(timer);
  }, [searchQ]);

  const setLanguage = (next: Lang) => {
    setLang(next);
    if (typeof window !== "undefined") localStorage.setItem("isp_lang", next);
    api("/v1/auth/preferences", { method: "PATCH", json: { lang: next } }).catch(() => {});
  };

  const toggleLang = () => setLanguage(lang === "bn" ? "en" : "bn");

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    if (typeof window !== "undefined") localStorage.setItem("isp_theme", next);
    api("/v1/auth/preferences", { method: "PATCH", json: { theme: next } }).catch(() => {});
  };

  const switchBranch = async (branchId: string) => {
    await api("/v1/merchant/branches/enter", { method: "POST", json: { branchId } });
    setMenuOpen(false);
    window.location.reload();
  };

  const logout = async () => {
    await api("/v1/auth/logout", { method: "POST" }).catch(() => {});
    router.replace("/login/");
  };

  const openAddModal = () => {
    setAddErr(null);
    setShowAddUser(true);
    if (packages.length === 0) {
      api<{ items: typeof packages }>("/v1/merchant/packages")
        .then((r) => {
          setPackages(r.items);
          if (r.items[0] && !packageId) setPackageId(r.items[0].id);
        })
        .catch(() => {});
    }
  };

  const submitLessInfo = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setAddErr(null);
    try {
      await api("/v1/merchant/clients/less-info", {
        method: "POST",
        json: { pppoeUsername, pppoePassword, name: fullName, phone, packageId, expireDate },
      });
      setShowAddUser(false);
      setPppoeUsername("");
      setPppoePassword("");
      setFullName("");
      setPhone("");
      window.location.reload();
    } catch (ex) {
      setAddErr(ex instanceof Error ? ex.message : "Failed");
    } finally {
      setSaving(false);
    }
  };

  const isReseller = me?.role === "reseller" || me?.role === "sub_reseller" || me?.role === "retailer";
  const currentBranchName = branches.find((b) => b.id === currentBranchId)?.name ?? "Main Branch";
  const initials = (bizName || me?.name || "AN").slice(0, 2).toUpperCase();
  const totalNotifs = unmatchedCount + activeAlertsCount;

  return (
    <Ctx.Provider value={{ me, lang, theme, toggleLang, toggleTheme }}>
      <div className="app">
        <aside className="sidebar">
          <nav className="nav">
            {NAV_ITEMS.map((it) => {
              const active = pathname === it.href;
              return (
                <Link key={it.key} href={it.href} className={`nav-item${active ? " active" : ""}`}>
                  {t(lang, it.key)}
                </Link>
              );
            })}
          </nav>
        </aside>

        <div className="main">
          <header className="topbar">
            <Link href="/" title="Dashboard" className="topbar-brand">
              {logoUrl && !logoBroken ? (
                <img
                  src={logoUrl}
                  alt={bizName}
                  onError={() => setLogoBroken(true)}
                  className="merchant-corner-logo"
                />
              ) : (
                <BrandMark size={32} />
              )}
              <span className="topbar-biz-name">{bizName}</span>
            </Link>

            <div className="topbar-search">
              <input
                placeholder={t(lang, "globalSearchPlaceholder")}
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
              />
              {searchHits.length > 0 && (
                <div className="card" style={{ position: "absolute", top: 42, left: 0, right: 0, zIndex: 60, padding: 8 }}>
                  {searchHits.map((h) => (
                    <div key={h.id} style={{ padding: "6px 8px", borderTop: "1px solid var(--line)", display: "flex", justifyContent: "space-between", fontSize: 13 }}>
                      <span>{h.name} ({h.pppoeUsername})</span>
                      {h.branchName && <span className="pill gray">{h.branchName}</span>}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="topbar-right">
              <Link className="icon-btn" href="/tickets/" title={t(lang, "supportTicket")}>🎫</Link>

              <div className="lang-pill">
                <button type="button" className={lang === "en" ? "active" : ""} onClick={() => setLanguage("en")}>EN</button>
                <button type="button" className={lang === "bn" ? "active" : ""} onClick={() => setLanguage("bn")}>বাংলা</button>
              </div>

              <button type="button" className="icon-btn green" title={t(lang, "addUser")} onClick={openAddModal}>+</button>

              <Link className="sms-pill" style={{ textDecoration: "none" }} href="/sms/">
                {t(lang, "smsBalance")} : {smsBalancePaisa !== null ? formatBDT(smsBalancePaisa) : "—"}
              </Link>

              <div style={{ position: "relative" }}>
                <button type="button" className="icon-btn" onClick={() => { setNotifOpen(!notifOpen); setMenuOpen(false); }}>
                  🔔
                  {totalNotifs > 0 && <span className="badge-dot">{totalNotifs}</span>}
                </button>
                {notifOpen && (
                  <div className="card" style={{ position: "absolute", top: 44, right: 0, width: 280, zIndex: 70, padding: 12 }}>
                    <div style={{ fontWeight: 700, marginBottom: 8 }}>{t(lang, "notificationsTitle")}</div>
                    <div style={{ fontSize: 13 }}><Link href="/payments/">{t(lang, "unmatchedPaymentsLabel")}: {lang === "bn" ? String(unmatchedCount).replace(/\d/g, (d) => ["০","১","২","৩","৪","৫","৬","৭","৮","৯"][Number(d)]!) : unmatchedCount}</Link></div>
                    <div style={{ fontSize: 13, marginTop: 6 }}>
                      <Link href="/alerts/" onClick={() => setNotifOpen(false)}>
                        {t(lang, "activeNetworkAlertsLabel")}: {lang === "bn" ? String(activeAlertsCount).replace(/\d/g, (d) => ["০","১","২","৩","৪","৫","৬","৭","৮","৯"][Number(d)]!) : activeAlertsCount}
                        {criticalAlertsCount > 0 ? ` (${lang === "bn" ? String(criticalAlertsCount).replace(/\d/g, (d) => ["০","১","২","৩","৪","৫","৬","৭","৮","৯"][Number(d)]!) : criticalAlertsCount} ${t(lang, "criticalAlertsLabel")})` : ""}
                      </Link>
                    </div>
                  </div>
                )}
              </div>

              <div style={{ position: "relative" }}>
                <button type="button" className="profile-btn" onClick={() => { setMenuOpen(!menuOpen); setNotifOpen(false); }}>
                  <div className="avatar-circle">
                    {logoUrl && !logoBroken ? (
                      <img src={logoUrl} alt="" onError={() => setLogoBroken(true)} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                    ) : initials}
                  </div>
                  <div style={{ lineHeight: 1.15 }}>
                    <div style={{ fontSize: 13, fontWeight: 700 }}>{me?.role === "merchant" ? bizName : (me?.name ?? "…")}</div>
                    {!isReseller && <div style={{ fontSize: 11, color: "var(--muted)" }}>{currentBranchName}</div>}
                  </div>
                  <span style={{ fontSize: 11, color: "var(--muted)" }}>▾</span>
                </button>

                {menuOpen && (
                  <div className="profile-menu">
                    <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 10px", background: "rgba(255,255,255,.06)", borderRadius: 10, marginBottom: 10 }}>
                      <div className="avatar-circle">
                        {logoUrl && !logoBroken ? (
                          <img src={logoUrl} alt="" onError={() => setLogoBroken(true)} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                        ) : initials}
                      </div>
                      <div>
                        <div style={{ fontWeight: 700, fontSize: 14 }}>{bizName}</div>
                        {!isReseller && <div style={{ fontSize: 12, color: "#9db8ae" }}>{t(lang, "currentBranch")}: {currentBranchName}</div>}
                      </div>
                    </div>

                    {!isReseller && branches.length > 0 && (
                      <>
                        <div style={{ fontSize: 11, color: "#8b949e", padding: "4px 10px", letterSpacing: ".06em" }}>{t(lang, "switchBranch")}</div>
                        {branches.filter((b) => b.id !== currentBranchId).map((b) => (
                          <button key={b.id} type="button" className="pm-item" onClick={() => switchBranch(b.id)}>
                            <span>
                              <strong style={{ display: "block", fontSize: 13 }}>{bizName} — {b.name}</strong>
                              <span style={{ fontSize: 11.5, color: "#8b949e" }}>{b.clientCount ?? 0} clients</span>
                            </span>
                            <span>›</span>
                          </button>
                        ))}
                        <hr style={{ borderColor: "#30363d", margin: "8px 0" }} />
                      </>
                    )}

                    <Link href="/profile/" onClick={() => setMenuOpen(false)}><span>{t(lang, "myProfile")}</span><span>›</span></Link>
                    <Link href="/settings/" onClick={() => setMenuOpen(false)}><span>{t(lang, "settings")}</span><span>›</span></Link>
                    <Link href="/settings/" onClick={() => setMenuOpen(false)}>
                      <span>
                        <span style={{ display: "block" }}>{t(lang, "myPackage")}</span>
                        <span style={{ fontSize: 11, color: "#8b949e" }}>{planSub}</span>
                      </span>
                      <span>›</span>
                    </Link>
                    <Link href="/tickets/" onClick={() => setMenuOpen(false)}><span>{t(lang, "helpSupport")}</span><span>›</span></Link>
                    <button type="button" className="pm-item" onClick={toggleTheme}>
                      <span>{t(lang, "displayMode")}: {theme === "dark" ? t(lang, "themeDark") : t(lang, "themeLight")}</span>
                    </button>
                    <button type="button" className="pm-item" onClick={logout} style={{ color: "#f87171" }}>
                      <span>{t(lang, "logout")}</span>
                    </button>

                    {!isReseller && (
                      <div style={{ fontSize: 11, color: "#8b949e", padding: "8px 10px 2px", borderTop: "1px solid #30363d", marginTop: 6 }}>
                        {t(lang, "branchFooter")}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </header>

          <main className="content">{children}</main>
        </div>
      </div>

      {showAddUser && (
        <div className="modal-backdrop" onClick={() => setShowAddUser(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginBottom: 12 }}>{t(lang, "lessInfoTitle")}</h3>
            {addErr && <div className="error" style={{ marginBottom: 10 }}>{addErr}</div>}
            <form className="form" onSubmit={submitLessInfo}>
              <label>{t(lang, "pppoeUsername")} *<input required value={pppoeUsername} onChange={(e) => setPppoeUsername(e.target.value)} /></label>
              <label>{t(lang, "pppoePassword")} *<input required type="password" value={pppoePassword} onChange={(e) => setPppoePassword(e.target.value)} /></label>
              <label>{t(lang, "fullName")} *<input required value={fullName} onChange={(e) => setFullName(e.target.value)} /></label>
              <label>{t(lang, "phone")} *<input required value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+88017..." /></label>
              <label>{t(lang, "packageLabel")} *
                <select required value={packageId} onChange={(e) => setPackageId(e.target.value)}>
                  {packages.map((p) => <option key={p.id} value={p.id}>{p.name} ({formatBDT(p.pricePaisa)})</option>)}
                </select>
              </label>
              <label>{t(lang, "expireDate")} *<DateInput required value={expireDate} onChange={setExpireDate} /></label>
              <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 6 }}>
                <button type="button" className="sc-btn" onClick={() => setShowAddUser(false)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary" disabled={saving}>{saving ? t(lang, "saving") : t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Ctx.Provider>
  );
}
