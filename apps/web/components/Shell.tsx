"use client";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { createContext, Suspense, useContext, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, ApiError } from "../lib/api";
import { formatDateTime, formatMoney, formatNum } from "../lib/format";
import { t, type DictKey, type Lang } from "../lib/i18n";
import { AiAssistantWidget } from "./AiAssistantWidget";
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
  impersonatingFrom?: { id: string; name: string } | null;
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
  setLanguage: (next: Lang) => void;
  toggleTheme: () => void;
}

const Ctx = createContext<AppShellCtx>({
  me: null,
  lang: "en",
  theme: "light",
  toggleLang: () => {},
  setLanguage: () => {},
  toggleTheme: () => {},
});

export function useAppShell() {
  return useContext(Ctx);
}

/** Root provider mounted in layout.tsx so every page and Shell share live lang, theme & me state. */
export function AppShellRoot({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [lang, setLang] = useState<Lang>("en");
  const [theme, setTheme] = useState<"dark" | "light">("light");

  useEffect(() => {
    if (typeof window === "undefined" || !pathname) return;
    if (
      !pathname.startsWith("/clients/profile") &&
      !pathname.startsWith("/login") &&
      !pathname.startsWith("/portal-expire")
    ) {
      sessionStorage.setItem("isp_profile_return_to", window.location.pathname + window.location.search);
    }
  }, [pathname]);

  useEffect(() => {
    const savedLang = typeof window !== "undefined" ? localStorage.getItem("isp_lang") : null;
    if (savedLang === "bn" || savedLang === "en") setLang(savedLang);
    const savedTheme = typeof window !== "undefined" ? localStorage.getItem("isp_theme") : null;
    if (!pathname?.startsWith("/login") && (savedTheme === "dark" || savedTheme === "light")) {
      setTheme(savedTheme);
    } else if (pathname?.startsWith("/login")) {
      setTheme("light");
    }
  }, [pathname]);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = theme;
      document.documentElement.lang = lang;
    }
  }, [theme, lang]);

  useEffect(() => {
    if (pathname?.startsWith("/login")) return;
    api<Me>("/v1/auth/me")
      .then((u) => {
        setMe(u);
        const localLang = typeof window !== "undefined" ? localStorage.getItem("isp_lang") : null;
        if (localLang === "bn" || localLang === "en") {
          setLang(localLang);
          if (u.lang !== localLang) {
            api("/v1/auth/preferences", { method: "PATCH", json: { lang: localLang } }).catch(() => {});
          }
        } else if (u.lang === "bn" || u.lang === "en") {
          setLang(u.lang);
          if (typeof window !== "undefined") localStorage.setItem("isp_lang", u.lang);
        }
        const resolvedTheme = u.theme === "dark" ? "dark" : "light";
        setTheme(resolvedTheme);
        if (typeof window !== "undefined") localStorage.setItem("isp_theme", resolvedTheme);
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) router.replace("/login/");
      });
  }, [pathname, router]);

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

  return (
    <Ctx.Provider value={{ me, lang, theme, toggleLang, setLanguage, toggleTheme }}>
      {children}
    </Ctx.Provider>
  );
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
      { key: "vatReportTab", href: "/due/?tab=vat" },
      { key: "refundsTab", href: "/due/?tab=refunds" },
      { key: "vouchersNav", href: "/vouchers/" },
      { key: "portalExpireNav", href: "/portal-expire/" },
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
      { key: "oltUsersNav", href: "/olt/?tab=users" },
      { key: "networkDiagramNav", href: "/network-diagram/" },
      { key: "gisMapNav", href: "/gis-map/" },
      { key: "onlineOfflineNav", href: "/online/" },
      { key: "popZoneArea", href: "/hierarchy/" },
      { key: "bandwidthNav", href: "/bandwidth/" },
      { key: "networkAlertsNav", href: "/alerts/" },
      { key: "ipLogNav", href: "/ip-logs/" },
    ],
  },
  { id: "tickets", icon: "🎫", key: "supportTicketsNav", href: "/tickets/" },
  { id: "schedule", icon: "🗓️", key: "fieldScheduleNav", href: "/field-schedule/" },
  { id: "expiry", icon: "📅", key: "expiryCalendar", href: "/expiry-calendar/" },
  {
    id: "resellers",
    icon: "🤝",
    key: "resellerNav",
    children: [{ key: "allResellerNav", href: "/resellers/" }],
  },
  { id: "employees", icon: "👤", key: "employeeNav", href: "/employees/" },
  { id: "accounts", icon: "🏦", key: "accountsNav", href: "/accounts/" },
  { id: "assets", icon: "🧰", key: "assetsNav", href: "/assets/" },
  { id: "call_center", icon: "📞", key: "callCenterNav", href: "/call-center/" },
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
  const { me, lang, theme, toggleTheme, setLanguage } = useAppShell();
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
  const [planInfo, setPlanInfo] = useState<{ planName: string; usedClients: number; effectiveClientLimit: number } | null>(null);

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
  const [showShortPass, setShowShortPass] = useState(false);
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [packageId, setPackageId] = useState("");
  const [routerId, setRouterId] = useState("");
  const [useCustomClientId, setUseCustomClientId] = useState(false);
  const [customClientId, setCustomClientId] = useState("");
  const [expireDate, setExpireDate] = useState("");
  const [addErr, setAddErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Employee Deposit Panel Notifications (Part 16.2) & Screen Pop (Part 13)
  const [panelNotifs, setPanelNotifs] = useState<{ id: string; kind: string; amountPaisa: number; message: string; readAt: string | null; createdAt: string }[]>([]);
  const [screenPop, setScreenPop] = useState<{
    activeCall: { id: string; callId: string; direction: string; callerNumber: string; receiverNumber: string; status: string } | null;
    matches: { id: string; code: string; name: string; phone: string; status: string; packageName: string; monthlyBillPaisa: number; duePaisa: number; expiresOn: string | null; zoneName: string; connectionType: string; recentTickets: { id: string; ticketNo: string; status: string }[] }[];
    unknown?: boolean;
  } | null>(null);
  const [dismissedCallId, setDismissedCallId] = useState<string | null>(null);
  const [popSearchQ, setPopSearchQ] = useState("");
  const [popSearchHits, setPopSearchHits] = useState<{ id: string; code: string; name: string; pppoeUsername: string }[]>([]);

  // Add Branch modal (Point 46: Branch Name, Address, Optional Branch Manager — NO Phone field)
  const [showAddBranch, setShowAddBranch] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");
  const [newBranchAddr, setNewBranchAddr] = useState("");
  const [newBranchMgr, setNewBranchMgr] = useState("");
  const [empCandidates, setEmpCandidates] = useState<{ id: string; name: string; managedBranchId?: string | null }[]>([]);
  const [branchErr, setBranchErr] = useState<string | null>(null);

  const loadContext = () => {
    if (!me) return;
    const has = (p: string) => me.role === "merchant" || me.permissions.includes(p);
    if (me.branchId) setCurrentBranchId(me.branchId);
    if (me.role !== "reseller" && me.role !== "sub_reseller" && me.role !== "retailer") {
      api<{ currentBranchId: string | null; items: BranchItem[] }>("/v1/merchant/branches/accessible")
        .then((b) => {
          setBranches(b.items);
          if (b.currentBranchId) setCurrentBranchId(b.currentBranchId);
        })
        .catch(() => {});
    }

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

    if (has("mikrotik.view") || has("olt.view")) {
      api<{ summary: { activeAlerts: number; critical: number } }>("/v1/merchant/alerts")
        .then((a) => {
          setActiveAlertsCount(a.summary.activeAlerts);
          setCriticalAlertsCount(a.summary.critical);
        })
        .catch(() => {});
    }

    if (has("settings.manage") || has("settings.view")) {
      api<{ profile: { companyName: string; logoDataUrl: string | null; planName: string; brandColor?: string | null }; usedClients: number; effectiveClientLimit: number }>("/v1/merchant/profile")
        .then((p) => {
          if (p.profile.companyName) setBizName(p.profile.companyName);
          if (p.profile.logoDataUrl) {
            setLogoUrl(p.profile.logoDataUrl);
            setLogoBroken(false);
          }
          if (p.profile.brandColor && typeof document !== "undefined") {
            document.documentElement.style.setProperty("--green-600", p.profile.brandColor);
          }
          setPlanInfo({
            planName: p.profile.planName,
            usedClients: p.usedClients,
            effectiveClientLimit: p.effectiveClientLimit,
          });
        })
        .catch(() => {});
    }

    if (me.role !== "reseller" && me.role !== "sub_reseller" && me.role !== "retailer") {
      api<{ items: typeof panelNotifs }>("/v1/merchant/accounts/notifications")
        .then((n) => setPanelNotifs(n.items ?? []))
        .catch(() => {});
    }
  };

  const pollScreenPop = () => {
    if (!me || me.role === "reseller" || me.role === "sub_reseller" || me.role === "retailer") return;
    if (!(me.role === "merchant" || me.permissions.includes("tickets.view") || me.permissions.includes("clients.view"))) return;
    api<typeof screenPop>("/v1/merchant/cti/screen-pop/active")
      .then((r) => {
        setScreenPop(r);
        if (r?.activeCall?.callId && r.activeCall.callId !== dismissedCallId) {
          // keep open when new ringing call arrives
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    const savedCol = typeof window !== "undefined" && localStorage.getItem("isp_sidebar_collapsed") === "1";
    if (savedCol) setSidebarCollapsed(true);
    if (!me) return;
    loadContext();
    const onAlertsUpdated = () => {
      if (!(me.role === "merchant" || me.permissions.includes("mikrotik.view") || me.permissions.includes("olt.view"))) return;
      api<{ summary: { activeAlerts: number; critical: number } }>("/v1/merchant/alerts")
        .then((a) => {
          setActiveAlertsCount(a.summary.activeAlerts);
          setCriticalAlertsCount(a.summary.critical);
        })
        .catch(() => {});
    };
    const onCtiUpdated = () => {
      setDismissedCallId(null);
      pollScreenPop();
    };
    pollScreenPop();
    const popTimer = setInterval(pollScreenPop, 5000);
    window.addEventListener("alerts-updated", onAlertsUpdated);
    window.addEventListener("cti-updated", onCtiUpdated);
    return () => {
      clearInterval(popTimer);
      window.removeEventListener("alerts-updated", onAlertsUpdated);
      window.removeEventListener("cti-updated", onCtiUpdated);
    };
  }, [me?.id]);

  useEffect(() => {
    setOpenGroup(findActiveGroupId(pathname, searchParams));
  }, [pathname, searchParams]);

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

  const switchBranch = async (branchId: string | null) => {
    if (branchId === null) {
      await api("/v1/merchant/branches/exit", { method: "POST" });
    } else {
      await api("/v1/merchant/branches/enter", { method: "POST", json: { branchId } });
    }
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
    if (routers.length === 0 && (me?.role === "merchant" || me?.permissions.includes("mikrotik.view"))) {
      api<{ items: typeof routers }>("/v1/merchant/routers")
        .then((r) => {
          setRouters(r.items);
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
          ...(useCustomClientId && customClientId.trim() ? { customClientId: customClientId.trim() } : {}),
        },
      });
      setShowAddUser(false);
      setPppoeUsername("");
      setPppoePassword("");
      setFullName("");
      setPhone("");
      setUseCustomClientId(false);
      setCustomClientId("");
      window.location.reload();
    } catch (ex) {
      setAddErr(ex instanceof Error ? ex.message : "Failed");
    } finally {
      setSaving(false);
    }
  };

  const isReseller = me?.role === "reseller" || me?.role === "sub_reseller" || me?.role === "retailer";
  const hasPerm = (p: string) => !me || me.role === "merchant" || me.permissions.includes(p);
  const canSeeGroup = (g: NavGroup): boolean => {
    if (!me || me.role === "merchant") return true;
    if (g.id === "dashboard") return hasPerm("dashboard.view");
    if (g.id === "clients") return hasPerm("clients.view");
    if (g.id === "billing") return hasPerm("billing.view") || hasPerm("billing.collect") || hasPerm("collection.view");
    if (g.id === "network") {
      return hasPerm("mikrotik.view") || hasPerm("olt.view") || hasPerm("packages.view") || hasPerm("bandwidth.view") || hasPerm("iplog.view") || hasPerm("settings.view");
    }
    if (g.id === "tickets") return hasPerm("tickets.view");
    if (g.id === "schedule") return hasPerm("schedule.view");
    if (g.id === "expiry") return hasPerm("billing.view");
    if (g.id === "resellers") return !isReseller && hasPerm("resellers.view");
    if (g.id === "employees") return hasPerm("employees.view");
    if (g.id === "accounts") return hasPerm("accounts.view");
    if (g.id === "assets") return hasPerm("assets.view");
    if (g.id === "call_center") return !isReseller && hasPerm("clients.view");
    if (g.id === "portal") return hasPerm("settings.view");
    if (g.id === "sms") return hasPerm("sms.view");
    if (g.id === "inventory") return hasPerm("inventory.view");
    if (g.id === "activity") return hasPerm("activity.view");
    if (g.id === "settings") return hasPerm("settings.view");
    return false;
  };
  const visibleChildren = (g: NavGroup): NavChild[] => {
    if (!g.children) return [];
    if (!me || me.role === "merchant") return g.children;
    return g.children.filter((ch) => {
      if (ch.href.startsWith("/mikrotik/")) return hasPerm("mikrotik.view");
      if (ch.href.startsWith("/packages/")) return hasPerm("packages.view");
      if (ch.href.startsWith("/olt/")) return hasPerm("olt.view");
      if (ch.href.startsWith("/network-diagram/")) return hasPerm("olt.view");
      if (ch.href.startsWith("/gis-map/")) return !isReseller && (hasPerm("mikrotik.view") || hasPerm("clients.view"));
      if (ch.href.startsWith("/online/")) return hasPerm("clients.view");
      if (ch.href.startsWith("/hierarchy/")) return hasPerm("settings.view");
      if (ch.href.startsWith("/bandwidth/")) return hasPerm("bandwidth.view");
      if (ch.href.startsWith("/alerts/")) return hasPerm("mikrotik.view") || hasPerm("olt.view");
      if (ch.href.startsWith("/ip-logs/")) return hasPerm("iplog.view");
      if (ch.href === "/payments/") return hasPerm("payments.unmatched.manage");
      if (ch.href === "/vouchers/") return hasPerm("vouchers.manage") || hasPerm("vouchers.unlock");
      if (ch.href.includes("tab=resellers")) return !isReseller && hasPerm("resellers.view");
      if (ch.href.includes("tab=deposits")) return !isReseller && hasPerm("collection.view");
      if (ch.href.includes("tab=vat") || ch.href.includes("tab=refunds")) return hasPerm("billing.view");
      return true;
    });
  };
  const currentBranchName = currentBranchId
    ? (branches.find((b) => b.id === currentBranchId)?.name ?? "Main Branch")
    : (lang === "bn" ? "সব ব্রাঞ্চ" : "All Branches");
  const otherBranches = branches.filter((b) => b.id !== currentBranchId);
  const initials = (bizName || me?.name || "AN").slice(0, 2).toUpperCase();
  const unreadPanelNotifs = panelNotifs.filter((n) => !n.readAt).length;
  const totalNotifs = unmatchedCount + activeAlertsCount + unreadPanelNotifs;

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
    <>
      <div className="app">
        <aside className={`sidebar${sidebarCollapsed ? " collapsed" : ""}`}>
          <nav className="nav">
            {NAV_GROUPS.filter((g) => canSeeGroup(g)).map((g) => {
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
              const kids = visibleChildren(g);
              if (kids.length === 0) return null;
              const groupActive = kids.some((ch) => isChildActive(ch.href));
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
                      {kids.map((ch) => (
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
              title={sidebarCollapsed ? t(lang, "expandMenuTooltip") : t(lang, "collapseMenuTooltip")}
              aria-label="Toggle Sidebar"
            >
              ☰
            </button>

            <Link href="/" title={t(lang, "dashboard")} className="topbar-brand">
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
              {hasPerm("tickets.view") && <Link className="icon-btn" href="/tickets/" title={t(lang, "supportTicket")}>🎫</Link>}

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
              {hasPerm("clients.create") && <button type="button" className="icon-btn green" title={t(lang, "lessInfoTitle")} onClick={openAddModal}>+</button>}

              {!isReseller && hasPerm("sms.view") && (
                <Link className="sms-pill" style={{ textDecoration: "none" }} href="/sms/">
                  {t(lang, "smsBalance")} : {smsBalancePaisa !== null ? formatMoney(smsBalancePaisa, lang) : "—"}
                </Link>
              )}

              <div style={{ position: "relative" }}>
                <button type="button" className="icon-btn" aria-label={t(lang, "notificationsTitle")} title={t(lang, "notificationsTitle")} onClick={() => { setNotifOpen(!notifOpen); setMenuOpen(false); }}>
                  🔔
                  {totalNotifs > 0 && <span className="badge-dot">{formatNum(totalNotifs, lang)}</span>}
                </button>
                {notifOpen && (
                  <div className="card" style={{ position: "absolute", top: 44, right: 0, width: 340, maxHeight: 420, overflowY: "auto", zIndex: 70, padding: 12 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 8 }}>
                      <strong>{t(lang, "notificationsTitle")}</strong>
                      {panelNotifs.some((n) => !n.readAt) && (
                        <button
                          type="button"
                          className="sc-btn"
                          style={{ minHeight: 24, padding: "2px 8px", fontSize: 11 }}
                          onClick={async () => {
                            await api("/v1/merchant/accounts/notifications/read-all", { method: "POST" });
                            const nowIso = new Date().toISOString();
                            setPanelNotifs((prev) => prev.map((x) => ({ ...x, readAt: x.readAt ?? nowIso })));
                          }}
                        >
                          {t(lang, "markAllReadBtn")}
                        </button>
                      )}
                    </div>
                    <div style={{ fontSize: 13 }}><Link href="/payments/" onClick={() => setNotifOpen(false)}>{t(lang, "unmatchedPaymentsLabel")}: {formatNum(unmatchedCount, lang)}</Link></div>
                    <div style={{ fontSize: 13, marginTop: 6 }}>
                      <Link href="/alerts/" onClick={() => setNotifOpen(false)}>
                        {t(lang, "activeNetworkAlertsLabel")}: {formatNum(activeAlertsCount, lang)}
                        {criticalAlertsCount > 0 ? ` (${formatNum(criticalAlertsCount, lang)} ${t(lang, "criticalAlertsLabel")})` : ""}
                      </Link>
                    </div>
                    {panelNotifs.length === 0 ? (
                      <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 10, paddingTop: 8, borderTop: "1px solid var(--line)" }}>
                        {t(lang, "noNotificationsMsg")}
                      </div>
                    ) : panelNotifs.slice(0, 25).map((n) => (
                      <div key={n.id} style={{ fontSize: 12, marginTop: 8, paddingTop: 8, borderTop: "1px solid var(--line)", opacity: n.readAt ? 0.72 : 1 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, marginBottom: 4 }}>
                          <span className={`pill ${n.readAt ? "gray" : "green"}`} style={{ fontSize: 10.5 }}>
                            {n.readAt ? t(lang, "readBadge") : t(lang, "unreadBadge")}
                          </span>
                          <span style={{ fontSize: 11, color: "var(--muted)" }}>{formatDateTime(n.createdAt, lang)}</span>
                        </div>
                        <div>{n.message}</div>
                        {!n.readAt && (
                          <button
                            type="button"
                            className="sc-btn"
                            style={{ minHeight: 24, padding: "2px 8px", fontSize: 11, marginTop: 4 }}
                            onClick={async () => {
                              await api(`/v1/merchant/accounts/notifications/${n.id}/read`, { method: "POST" });
                              setPanelNotifs((prev) => prev.map((x) => (x.id === n.id ? { ...x, readAt: new Date().toISOString() } : x)));
                            }}
                          >
                            {t(lang, "markReadBtn")}
                          </button>
                        )}
                      </div>
                    ))}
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

                    {/* Points 45, 51, 52: Only Current Branch + Switch Branch + All Branches return */}
                    {!isReseller && (
                      <>
                        {me?.role === "merchant" && currentBranchId !== null && (
                          <button type="button" className="pm-item" onClick={() => void switchBranch(null)}>
                            <span><strong>{lang === "bn" ? "সব ব্রাঞ্চ (মার্চেন্ট ভিউ)" : "All Branches (Merchant View)"}</strong></span>
                            <span>⇄</span>
                          </button>
                        )}
                        {branches.length >= 1 && otherBranches.length >= 1 && (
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
                                      <span style={{ fontSize: 11, color: "var(--muted)" }}>{formatNum(b.clientCount ?? 0, lang)} {t(lang, "usersUnitLabel")}</span>
                                    </span>
                                    <span>›</span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        )}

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
                          <span style={{ fontSize: 11, color: "var(--muted)" }}>
                            {planInfo ? `${planInfo.planName} · ${formatNum(planInfo.usedClients, lang)} / ${formatNum(planInfo.effectiveClientLimit, lang)} ${t(lang, "usersUnitLabel")}` : "…"}
                          </span>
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

          {me?.impersonatingFrom && (
            <div className="banner" style={{ margin: "10px 20px 0", borderColor: "var(--amber)", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <span>
                <strong>{t(lang, "impersonatingBanner")}:</strong> {me.name} ({me.role})
              </span>
              <button
                type="button"
                className="sc-btn primary"
                onClick={async () => {
                  await api("/v1/auth/stop-impersonate", { method: "POST" });
                  window.location.href = "/resellers/";
                }}
              >
                {t(lang, "returnToMerchantBtn")}
              </button>
            </div>
          )}

          <main className="content">{children}</main>
        </div>
      </div>

      <AiAssistantWidget
        lang={lang}
        allowed={Boolean(me && (me.role === "merchant" || me.permissions?.includes("ai_assistant.use")))}
      />

      {/* Point 15 & Part 2 & Part 5.3: Short Add modal includes optional MikroTik Router & Custom Client ID, closes ONLY by × / Cancel */}
      {showAddUser && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "lessInfoTitle")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setShowAddUser(false)}>×</button>
            </div>
            {addErr && <div className="error" style={{ marginBottom: 10 }}>{addErr}</div>}
            <form className="form" onSubmit={submitLessInfo}>
              <label style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 8 }}>
                <input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={useCustomClientId} onChange={(e) => setUseCustomClientId(e.target.checked)} />
                <span>{t(lang, "customClientIdLabel")}</span>
              </label>
              {useCustomClientId && (
                <label>{t(lang, "clientIdCol")} *<input required value={customClientId} onChange={(e) => setCustomClientId(e.target.value)} /></label>
              )}
              <label>{t(lang, "pppoeUsername")} *<input required autoComplete="off" value={pppoeUsername} onChange={(e) => setPppoeUsername(e.target.value)} /></label>
              <label>{t(lang, "pppoePassword")} *
                <div style={{ position: "relative" }}>
                  <input required type={showShortPass ? "text" : "password"} autoComplete="new-password" value={pppoePassword} onChange={(e) => setPppoePassword(e.target.value)} style={{ width: "100%", paddingRight: 38 }} />
                  <button type="button" onClick={() => setShowShortPass((v) => !v)} aria-label="Toggle Password" style={{ position: "absolute", right: 8, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", cursor: "pointer", padding: 4 }}>
                    {showShortPass ? "🙈" : "👁"}
                  </button>
                </div>
              </label>
              <label>{t(lang, "fullName")} *<input required value={fullName} onChange={(e) => setFullName(e.target.value)} /></label>
              <label>{t(lang, "phone")} *<input required value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+88017..." /></label>
              <label>{t(lang, "mikrotikRouter")}
                <select value={routerId} onChange={(e) => setRouterId(e.target.value)}>
                  <option value="">{t(lang, "noMikrotikOption")}</option>
                  {routers.map((r) => <option key={r.id} value={r.id}>{r.name} ({r.host})</option>)}
                </select>
              </label>
              <label>{t(lang, "packageLabel")} *
                <select required value={packageId} onChange={(e) => setPackageId(e.target.value)}>
                  {packages.map((p) => <option key={p.id} value={p.id}>{p.name} ({formatMoney(p.pricePaisa, lang)})</option>)}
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

      {/* Point 46: + Add Branch (never closes on backdrop click) */}
      {showAddBranch && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "addBranchBtn")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setShowAddBranch(false)}>×</button>
            </div>
            {branchErr && <div className="error" style={{ marginBottom: 10 }}>{branchErr}</div>}
            <form className="form" onSubmit={submitAddBranch}>
              <label>{t(lang, "branchNameLabel")} *<input required value={newBranchName} onChange={(e) => setNewBranchName(e.target.value)} /></label>
              <label>{t(lang, "branchAddressLabel")}<input value={newBranchAddr} onChange={(e) => setNewBranchAddr(e.target.value)} /></label>
              <label>{t(lang, "branchManagerLabel")}
                <select value={newBranchMgr} onChange={(e) => setNewBranchMgr(e.target.value)}>
                  <option value="">{t(lang, "noneOpt")}</option>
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

      {/* Part 13.1 & 13.2: Incoming Call Screen Pop before answer */}
      {screenPop?.activeCall && screenPop.activeCall.callId !== dismissedCallId && (
        <div className="screen-pop-float" role="dialog" aria-label="Incoming Call Screen Pop">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span className="pill green">📞 {screenPop.activeCall.status.toUpperCase()}</span>
              <strong>{formatNum(screenPop.activeCall.callerNumber, lang)}</strong>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <button
                type="button"
                className="sc-btn"
                style={{ padding: "2px 8px", fontSize: 11.5, color: "var(--red)", borderColor: "var(--red)" }}
                onClick={async () => {
                  const cid = screenPop.activeCall!.id;
                  const cCallId = screenPop.activeCall!.callId;
                  try {
                    await api(`/v1/merchant/cti/calls/${cid}`, { method: "PATCH", json: { status: "completed" } });
                  } catch { /* ignore */ }
                  setDismissedCallId(cCallId);
                  setScreenPop((prev) => (prev ? { ...prev, activeCall: null } : null));
                }}
              >
                {lang === "bn" ? "কল শেষ" : "End Call"}
              </button>
              <button
                type="button"
                className="sc-btn"
                style={{ padding: "2px 8px" }}
                onClick={async () => {
                  const cid = screenPop.activeCall!.id;
                  const cCallId = screenPop.activeCall!.callId;
                  if (screenPop.activeCall!.status === "ringing") {
                    try {
                      await api(`/v1/merchant/cti/calls/${cid}`, { method: "PATCH", json: { status: "no_answer" } });
                    } catch { /* ignore */ }
                  }
                  setDismissedCallId(cCallId);
                  setScreenPop((prev) => (prev ? { ...prev, activeCall: null } : null));
                }}
              >
                ×
              </button>
            </div>
          </div>
          {screenPop.matches.length > 0 ? (
            <div style={{ display: "grid", gap: 6, fontSize: 13 }}>
              {screenPop.matches.map((m) => (
                <div key={m.id} style={{ padding: "8px 10px", background: "var(--surface2)", borderRadius: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <strong>{m.name} ({m.code})</strong>
                    <span className="pill gray">{m.status}</span>
                  </div>
                  <div style={{ color: "var(--muted)", fontSize: 12, marginTop: 4 }}>
                    {m.packageName} · {formatMoney(m.monthlyBillPaisa, lang)} · {t(lang, "dueCard")}: <strong>{formatMoney(m.duePaisa, lang)}</strong>
                  </div>
                  <div style={{ color: "var(--muted)", fontSize: 12 }}>
                    {m.zoneName} ({m.connectionType}) · {t(lang, "expireDate")}: {m.expiresOn ?? "—"} (11:59 AM)
                  </div>
                  <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                    <Link className="sc-btn primary" href={`/clients/profile/?id=${m.id}`}>{t(lang, "viewProfileBtn")}</Link>
                    <Link className="sc-btn" href="/call-center/">{t(lang, "callCenterNav")}</Link>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ fontSize: 13 }}>
              <div style={{ marginBottom: 8 }}>
                <span className="pill amber">{t(lang, "ctiUnknownCallerBadge")}</span>
              </div>
              <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
                <input
                  value={popSearchQ}
                  onChange={(e) => {
                    const v = e.target.value;
                    setPopSearchQ(v);
                    if (v.trim().length >= 2) {
                      api<{ items: typeof popSearchHits }>(`/v1/merchant/search?q=${encodeURIComponent(v.trim())}`)
                        .then((r) => setPopSearchHits(r.items))
                        .catch(() => {});
                    } else setPopSearchHits([]);
                  }}
                  placeholder={t(lang, "clientSearchPlaceholder")}
                  style={{ flex: 1, fontSize: 12.5, padding: "6px 10px" }}
                />
                <Link className="sc-btn primary" href="/clients/?add=1">{t(lang, "addCustomerBtn")}</Link>
              </div>
              {popSearchHits.slice(0, 3).map((h) => (
                <Link key={h.id} href={`/clients/profile/?id=${h.id}`} style={{ display: "block", fontSize: 12.5, padding: "4px 0" }}>
                  {h.name} ({h.pppoeUsername})
                </Link>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={<div style={{ padding: 24 }}>…</div>}>
      <ShellInner>{children}</ShellInner>
    </Suspense>
  );
}
