"use client";
import { formatBDT } from "@isp/domain";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { createContext, Suspense, useContext, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, ApiError } from "../lib/api";
import { t, type DictKey, type Lang } from "../lib/i18n";
import { BrandMark } from "./BrandMark";
import { ClientStatusDot } from "./ClientStatusDot";
import { DateInput } from "./DateInput";

interface Me {
  id: string;
  tenantId: string;
  branchId?: string | null;
  homeBranchId?: string | null;
  managedBranchId?: string | null;
  name: string;
  role: string;
  lang: Lang;
  theme: "dark" | "light";
  maxDiscountPaisa: number;
  maxExtendDays?: number;
  partialDueCapPaisa?: number;
  clientLimit?: number;
  maxBranches?: number | null;
  permissions: string[];
}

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
  address?: string | null;
  clientCount?: number;
  managerId?: string | null;
  managerName?: string | null;
}

interface NavChild {
  key: DictKey;
  href: string;
}

interface NavGroup {
  id: string;
  icon: string;
  key: DictKey;
  href?: string;
  children?: NavChild[];
}

// Points 10–13, 35, A3: Hierarchical Module -> Features sidebar (no standalone Reports or top-level Total Collection)
const NAV_GROUPS: NavGroup[] = [
  { id: "dashboard", icon: "📊", key: "dashboard", href: "/" },
  {
    id: "billing",
    icon: "💳",
    key: "billingCollectionNav",
    children: [
      { key: "totalCollectionNav", href: "/collect/" },
      { key: "dueNav", href: "/due/" },
      { key: "freeClientsNav", href: "/due/?tab=free" },
      { key: "vipClientsNav", href: "/due/?tab=vip" },
      { key: "advanceClientsNav", href: "/due/?tab=advance" },
      { key: "resellerDueNav", href: "/due/?tab=resellers" },
      { key: "employeeDepositsNav", href: "/due/?tab=deposits" },
      { key: "unmatchedPaymentsNav", href: "/payments/" },
    ],
  },
  { id: "clients", icon: "👥", key: "clients", href: "/clients/" },
  {
    id: "network",
    icon: "🌐",
    key: "networkNav",
    children: [
      { key: "mikrotikNav", href: "/mikrotik/" },
      { key: "packagesNav", href: "/packages/" },
      { key: "oltNav", href: "/olt/" },
      { key: "onuNav", href: "/olt/?tab=onus" },
      { key: "networkDiagramNav", href: "/network-diagram/" },
      { key: "onlineOfflineNav", href: "/online/" },
      { key: "popZoneArea", href: "/hierarchy/" },
      { key: "bandwidthNav", href: "/bandwidth/" },
      { key: "networkAlertsNav", href: "/alerts/" },
      { key: "ipLogNav", href: "/ip-logs/" },
    ],
  },
  { id: "tickets", icon: "🎫", key: "supportTicketsNav", href: "/tickets/" },
  { id: "expiry", icon: "📅", key: "expiryCalendar", href: "/expiry-calendar/" },
  {
    id: "resellers",
    icon: "🤝",
    key: "resellerNav",
    children: [{ key: "allResellerNav", href: "/resellers/" }],
  },
  { id: "employees", icon: "🪪", key: "employeeNav", href: "/employees/" },
  { id: "accounts", icon: "🏦", key: "accountsNav", href: "/accounts/" },
  { id: "portal", icon: "📱", key: "customerApp", href: "/customer-app/" },
  { id: "sms", icon: "✉️", key: "smsNav", href: "/sms/" },
  { id: "inventory", icon: "📦", key: "inventoryNav", href: "/inventory/" },
  { id: "activity", icon: "📜", key: "activityLogNav", href: "/activity/" },
  { id: "settings", icon: "⚙️", key: "settingsNav", href: "/settings/" },
];

function findActiveGroupId(pathname: string, searchParams: { get: (k: string) => string | null }): string | null {
  for (const g of NAV_GROUPS) {
    if (!g.children) continue;
    for (const ch of g.children) {
      const [base, qs] = ch.href.split("?");
      if (qs) {
        const sp = new URLSearchParams(qs);
        const tabVal = sp.get("tab");
        if (pathname === base && searchParams.get("tab") === tabVal) return g.id;
      } else if (pathname === base && !searchParams.get("tab")) {
        return g.id;
      }
    }
  }
  for (const g of NAV_GROUPS) {
    if (!g.children) continue;
    for (const ch of g.children) {
      const [base] = ch.href.split("?");
      if (base && (pathname === base || pathname.startsWith(`${base.replace(/\/$/, "")}/`))) {
        return g.id;
      }
    }
  }
  return null;
}

function ShellInner({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [lang, setLang] = useState<Lang>("en");
  const [theme, setTheme] = useState<"dark" | "light">("light");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [openGroup, setOpenGroup] = useState<string | null>(() => findActiveGroupId(pathname, searchParams));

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

  // Popovers & Short Add modal (Point 15)
  const [menuOpen, setMenuOpen] = useState(false);
  const [branchSubOpen, setBranchSubOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [searchQ, setSearchQ] = useState("");
  const [searchHits, setSearchHits] = useState<
    { id: string; name: string; pppoeUsername: string; branchName?: string; isOnline?: boolean }[]
  >([]);

  const [showAddUser, setShowAddUser] = useState(false);
  const [packages, setPackages] = useState<{ id: string; name: string; pricePaisa: number }[]>([]);
  const [routers, setRouters] = useState<{ id: string; name: string; host: string }[]>([]);
  const [pppoeUsername, setPppoeUsername] = useState("");
  const [pppoePassword, setPppoePassword] = useState("");
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [packageId, setPackageId] = useState("");
  const [routerId, setRouterId] = useState("");
  const [expireDate, setExpireDate] = useState("");
  const [addErr, setAddErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Add Branch modal (Point 46: Branch Name, Address, Optional Branch Manager — NO Phone field)
  const [showAddBranch, setShowAddBranch] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");
  const [newBranchAddr, setNewBranchAddr] = useState("");
  const [newBranchMgr, setNewBranchMgr] = useState("");
  const [empCandidates, setEmpCandidates] = useState<{ id: string; name: string; managedBranchId?: string | null }[]>([]);
  const [branchErr, setBranchErr] = useState<string | null>(null);

  const loadContext = () => {
    api<Me>("/v1/auth/me")
      .then((u) => {
        setMe(u);
        if (u.lang === "bn" || u.lang === "en") setLang(u.lang);
        const resolvedTheme = u.theme === "dark" ? "dark" : "light";
        setTheme(resolvedTheme);
        if (typeof window !== "undefined") localStorage.setItem("isp_theme", resolvedTheme);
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
    const savedCol = typeof window !== "undefined" && localStorage.getItem("isp_sidebar_collapsed") === "1";
    if (savedLang === "bn" || savedLang === "en") setLang(savedLang);
    if (savedTheme === "dark" || savedTheme === "light") setTheme(savedTheme);
    if (savedCol) setSidebarCollapsed(true);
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
    setOpenGroup(findActiveGroupId(pathname, searchParams));
  }, [pathname, searchParams]);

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

  const toggleSidebar = () => {
    const next = !sidebarCollapsed;
    setSidebarCollapsed(next);
    if (typeof window !== "undefined") localStorage.setItem("isp_sidebar_collapsed", next ? "1" : "0");
  };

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
    setBranchSubOpen(false);
    window.location.reload();
  };

  const openAddBranchModal = () => {
    setMenuOpen(false);
    setBranchErr(null);
    setNewBranchName("");
    setNewBranchAddr("");
    setNewBranchMgr("");
    setShowAddBranch(true);
    api<{ items: typeof empCandidates }>("/v1/merchant/employees")
      .then((r) => setEmpCandidates(r.items.filter((e) => !e.managedBranchId)))
      .catch(() => {});
  };

  const submitAddBranch = async (e: FormEvent) => {
    e.preventDefault();
    setBranchErr(null);
    try {
      await api("/v1/merchant/hierarchy/branches", {
        method: "POST",
        json: {
          name: newBranchName.trim(),
          address: newBranchAddr.trim() || null,
          managerId: newBranchMgr || null,
        },
      });
      setShowAddBranch(false);
      loadContext();
    } catch (ex) {
      setBranchErr(ex instanceof Error ? ex.message : "Failed to create branch");
    }
  };

  const logout = async () => {
    await api("/v1/auth/logout", { method: "POST" }).catch(() => {});
    if (typeof window !== "undefined") localStorage.removeItem("isp_theme");
    if (typeof document !== "undefined") document.documentElement.dataset.theme = "light";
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
    if (routers.length === 0) {
      api<{ items: typeof routers }>("/v1/merchant/mikrotik/routers")
        .then((r) => {
          setRouters(r.items);
          if (r.items[0] && !routerId) setRouterId(r.items[0].id);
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
        json: {
          pppoeUsername,
          pppoePassword,
          name: fullName,
          phone,
          packageId,
          expireDate,
          ...(routerId ? { routerId } : {}),
        },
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
  const otherBranches = branches.filter((b) => b.id !== currentBranchId);
  const initials = (bizName || me?.name || "AN").slice(0, 2).toUpperCase();
  const totalNotifs = unmatchedCount + activeAlertsCount;

  const isChildActive = (href: string) => {
    const [base, qs] = href.split("?");
    if (qs) {
      const sp = new URLSearchParams(qs);
      const tabVal = sp.get("tab");
      return pathname === base && searchParams.get("tab") === tabVal;
    }
    return pathname === base && !searchParams.get("tab");
  };

  return (
    <Ctx.Provider value={{ me, lang, theme, toggleLang, toggleTheme }}>
      <div className="app">
        <aside className={`sidebar${sidebarCollapsed ? " collapsed" : ""}`}>
          <nav className="nav">
            {NAV_GROUPS.map((g) => {
              if (!g.children) {
                const active = pathname === g.href;
                return (
                  <Link
                    key={g.id}
                    href={g.href!}
                    title={t(lang, g.key)}
                    className={`nav-item${active ? " active" : ""}`}
                  >
                    <span style={{ fontSize: 16, width: 20, textAlign: "center", flexShrink: 0 }}>{g.icon}</span>
                    <span className="nav-label">{t(lang, g.key)}</span>
                  </Link>
                );
              }
              const groupActive = g.children.some((ch) => isChildActive(ch.href));
              const isOpen = openGroup === g.id;
              return (
                <div key={g.id} className="nav-group">
                  <button
                    type="button"
                    title={t(lang, g.key)}
                    className={`nav-group-btn${groupActive ? " active" : ""}`}
                    onClick={() => {
                      if (sidebarCollapsed) {
                        setSidebarCollapsed(false);
                        if (typeof window !== "undefined") localStorage.setItem("isp_sidebar_collapsed", "0");
                        setOpenGroup(g.id);
                      } else {
                        setOpenGroup((prev) => (prev === g.id ? null : g.id));
                      }
                    }}
                  >
                    <span style={{ fontSize: 16, width: 20, textAlign: "center", flexShrink: 0 }}>{g.icon}</span>
                    <span className="nav-label">{t(lang, g.key)}</span>
                    <span className="nav-caret">{isOpen ? "▾" : "▸"}</span>
                  </button>
                  {isOpen && !sidebarCollapsed && (
                    <div className="nav-sub">
                      {g.children.map((ch) => (
                        <Link
                          key={ch.href + ch.key}
                          href={ch.href}
                          className={`nav-sub-item${isChildActive(ch.href) ? " active" : ""}`}
                        >
                          {t(lang, ch.key)}
                        </Link>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </nav>
        </aside>

        <div className="main">
          <header className="topbar">
            <button
              type="button"
              className="icon-btn"
              onClick={toggleSidebar}
              title={sidebarCollapsed ? "Expand Menu" : "Collapse Menu"}
              aria-label="Toggle Sidebar"
            >
              ☰
            </button>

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
                    <div
                      key={h.id}
                      onClick={() => {
                        setSearchQ("");
                        router.push(`/clients/?q=${encodeURIComponent(h.pppoeUsername)}`);
                      }}
                      style={{
                        padding: "6px 8px",
                        borderTop: "1px solid var(--line)",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        fontSize: 13,
                        cursor: "pointer",
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <ClientStatusDot online={h.isOnline} lang={lang} />
                        {h.name} ({h.pppoeUsername})
                      </span>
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

              {/* FIX 5: Top-bar Light / Dark theme toggle (Light is default) */}
              <button
                type="button"
                className="icon-btn"
                data-testid="theme-toggle"
                onClick={toggleTheme}
                title={`${t(lang, "displayMode")}: ${theme === "dark" ? t(lang, "themeDark") : t(lang, "themeLight")}`}
                aria-label="Toggle Light/Dark Theme"
              >
                {theme === "dark" ? "☀️" : "🌙"}
              </button>

              {/* Point 15: Short Add directly on + button */}
              <button type="button" className="icon-btn green" title={t(lang, "lessInfoTitle")} onClick={openAddModal}>+</button>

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
                    <div style={{ fontSize: 13 }}><Link href="/payments/" onClick={() => setNotifOpen(false)}>{t(lang, "unmatchedPaymentsLabel")}: {lang === "bn" ? String(unmatchedCount).replace(/\d/g, (d) => ["০","১","২","৩","৪","৫","৬","৭","৮","৯"][Number(d)]!) : unmatchedCount}</Link></div>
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
                <button type="button" className="profile-btn" onClick={() => { setMenuOpen(!menuOpen); setBranchSubOpen(false); setNotifOpen(false); }}>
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
                    <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 10px", background: "var(--surface2)", borderRadius: 10, marginBottom: 10 }}>
                      <div className="avatar-circle">
                        {logoUrl && !logoBroken ? (
                          <img src={logoUrl} alt="" onError={() => setLogoBroken(true)} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                        ) : initials}
                      </div>
                      <div>
                        <div style={{ fontWeight: 700, fontSize: 14 }}>{bizName}</div>
                        {!isReseller && <div style={{ fontSize: 12, color: "var(--muted)" }}>{t(lang, "currentBranch")}: {currentBranchName}</div>}
                      </div>
                    </div>

                    {/* Points 45, 51, 52: Only Current Branch + Switch Branch (2 = direct click toggle; >2 = arrow submenu) + Add Branch inside */}
                    {!isReseller && (
                      <>
                        {branches.length === 2 && otherBranches[0] ? (
                          <button type="button" className="pm-item" onClick={() => switchBranch(otherBranches[0]!.id)}>
                            <span>
                              <span style={{ fontSize: 11, color: "var(--muted)", display: "block" }}>{t(lang, "switchBranch")}</span>
                              <strong>{otherBranches[0].name}</strong>
                            </span>
                            <span>⇄</span>
                          </button>
                        ) : branches.length > 2 ? (
                          <div>
                            <button type="button" className="pm-item" onClick={() => setBranchSubOpen(!branchSubOpen)}>
                              <span>{t(lang, "switchBranch")}</span>
                              <span>{branchSubOpen ? "▾" : "›"}</span>
                            </button>
                            {branchSubOpen && (
                              <div style={{ paddingLeft: 10, borderLeft: "1px solid var(--line)", marginLeft: 8, marginBottom: 4 }}>
                                {otherBranches.map((b) => (
                                  <button key={b.id} type="button" className="pm-item" onClick={() => switchBranch(b.id)}>
                                    <span>
                                      <strong style={{ display: "block", fontSize: 13 }}>{b.name}</strong>
                                      <span style={{ fontSize: 11, color: "var(--muted)" }}>{b.clientCount ?? 0} clients</span>
                                    </span>
                                    <span>›</span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        ) : null}

                        {me?.role === "merchant" && (
                          <button type="button" className="pm-item" style={{ color: "var(--green-600)", fontWeight: 700 }} onClick={openAddBranchModal}>
                            <span>{t(lang, "addBranchBtn")}</span>
                            <span>+</span>
                          </button>
                        )}
                        <hr style={{ borderColor: "var(--line)", margin: "8px 0" }} />
                      </>
                    )}

                    <Link href="/profile/" onClick={() => setMenuOpen(false)}><span>{t(lang, "myProfile")}</span><span>›</span></Link>
                    <Link href="/settings/" onClick={() => setMenuOpen(false)}><span>{t(lang, "settings")}</span><span>›</span></Link>

                    {/* Point 55: My Package / User Limit visible ONLY to Merchant */}
                    {me?.role === "merchant" && (
                      <Link href="/settings/?tab=plan" onClick={() => setMenuOpen(false)}>
                        <span>
                          <span style={{ display: "block" }}>{t(lang, "myPackage")}</span>
                          <span style={{ fontSize: 11, color: "#8b949e" }}>{planSub}</span>
                        </span>
                        <span>›</span>
                      </Link>
                    )}

                    <Link href="/tickets/" onClick={() => setMenuOpen(false)}><span>{t(lang, "helpSupport")}</span><span>›</span></Link>
                    <button type="button" className="pm-item" onClick={toggleTheme}>
                      <span>{t(lang, "displayMode")}: {theme === "dark" ? t(lang, "themeDark") : t(lang, "themeLight")}</span>
                    </button>
                    <button type="button" className="pm-item" onClick={logout} style={{ color: "#f87171" }}>
                      <span>{t(lang, "logout")}</span>
                    </button>

                    {!isReseller && (
                      <div style={{ fontSize: 11, color: "var(--muted)", padding: "8px 10px 2px", borderTop: "1px solid var(--line)", marginTop: 6 }}>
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

      {/* Point 15: Short Add modal includes MikroTik Router selector */}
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
              <label>{t(lang, "mikrotikRouter")}
                <select value={routerId} onChange={(e) => setRouterId(e.target.value)}>
                  <option value="">— Auto / Default —</option>
                  {routers.map((r) => <option key={r.id} value={r.id}>{r.name} ({r.host})</option>)}
                </select>
              </label>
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

      {/* Point 46: + Add Branch (Name, Address, Optional Branch Manager — NO Phone field) */}
      {showAddBranch && (
        <div className="modal-backdrop" onClick={() => setShowAddBranch(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginBottom: 12 }}>{t(lang, "addBranchBtn")}</h3>
            {branchErr && <div className="error" style={{ marginBottom: 10 }}>{branchErr}</div>}
            <form className="form" onSubmit={submitAddBranch}>
              <label>{t(lang, "branchNameLabel")} *<input required value={newBranchName} onChange={(e) => setNewBranchName(e.target.value)} /></label>
              <label>{t(lang, "branchAddressLabel")}<input value={newBranchAddr} onChange={(e) => setNewBranchAddr(e.target.value)} /></label>
              <label>{t(lang, "branchManagerLabel")}
                <select value={newBranchMgr} onChange={(e) => setNewBranchMgr(e.target.value)}>
                  <option value="">— None —</option>
                  {empCandidates.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
                </select>
              </label>
              <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 6 }}>
                <button type="button" className="sc-btn" onClick={() => setShowAddBranch(false)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "createBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Ctx.Provider>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={<div style={{ padding: 24 }}>Loading…</div>}>
      <ShellInner>{children}</ShellInner>
    </Suspense>
  );
}
