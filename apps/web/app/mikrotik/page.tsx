"use client";
import { floatMenu } from "../../lib/floatMenu";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { CustomCalendarModal } from "../../components/CustomCalendar";
import { PasswordInput } from "../../components/PasswordInput";
import { SectionTrash } from "../../components/SectionTrash";
import { Shell, useAppShell } from "../../components/Shell";
import { GivenRouters } from "./GivenRouters";
import { localizedType } from "../../lib/alertText";
import { api } from "../../lib/api";
import { formatDateTime, formatDisplayDate, formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { errText } from "../../lib/errors";
import { t, tf, type DictKey } from "../../lib/i18n";
import { BulkPushModal, type BulkPushReport } from "../../components/BulkPushModal";
import { TableBox, useTableRows } from "../../components/TableBox";

interface RouterRow {
  /** Set when the MikroTik belongs to a reseller. */
  resellerName?: string | null;
  id: string;
  branchId?: string | null;
  branchName?: string | null;
  name: string;
  host: string;
  apiPort: number;
  useTls?: boolean;
  natPublicIp?: string | null;
  username: string;
  boardModel: string | null;
  routerosVersion: string | null;
  syncIntervalMinutes: 1 | 5 | 10 | 30;
  autoHeal: boolean;
  status: string;
  pollReachable: boolean | null;
  lastSyncAt: string | null;
  lastSyncStatus: string;
  totalUsers: number;
  onlineUsers: number;
  offlineUsers: number;
  unknownUsers: number;
  syncedPackageCount: number;
}

interface RouterSummary {
  totalRouters: number;
  totalUsers: number;
  onlineUsers: number;
  offlineUsers: number;
  unknownUsers: number;
}

interface ProfileItem {
  name: string;
  rateLimit: string | null;
  aliasName?: string | null;
  priceTaka?: number | null;
}

interface MismatchPkg {
  packageId: string;
  packageName: string;
  profileName: string;
}

interface RouterAlertRow {
  id: string;
  routerName: string;
  alertType: string;
  message: string;
  createdAt: string;
}

interface SyncPreviewItem {
  pppoeUsername: string;
  comment: string | null;
  profile: string;
  disabled: boolean;
  hasPackage: boolean;
  packageId: string | null;
  packageName: string | null;
}

interface UnmappedProfile {
  profile: string;
  userCount: number;
  rateLimit: string | null;
  speedMbps: number | null;
}

interface SyncPreview {
  hasSyncedPackages: boolean;
  syncedPackageCount: number;
  unmappedProfiles: UnmappedProfile[];
  items: SyncPreviewItem[];
}

interface UnknownClientItem {
  id: string;
  code: string;
  name: string;
  phone: string;
  pppoeUsername: string;
  packageId: string;
  packageName: string;
  mikrotikProfile: string;
  popId: string | null;
  popName: string | null;
  zoneId: string | null;
  zoneName: string | null;
  areaId: string | null;
  areaName: string | null;
  ownerId: string | null;
  ownerName: string;
  status: string;
}

interface BlacklistRow {
  id: string;
  routerId: string;
  routerName?: string;
  pppoeUsername: string;
  reason: string | null;
  createdAt: string;
}

function defaultOneMonthLaterIso(): string {
  const d = new Date(Date.now() + 6 * 3600 * 1000);
  d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString().slice(0, 10);
}

interface UserImportReport {
  routerName: string;
  totalUsers: number;
  onlineUsers: number;
  offlineUsers: number;
  importedCount: number;
  restoredCount: number;
  removedTrashedCount: number;
  skippedUnmatched: { pppoeUsername: string; profile: string }[];
}

export default function MikrotikPage() {
  const { lang, me } = useAppShell();
  if (!me) return <Shell>{null}</Shell>;
  const reseller = ["reseller", "sub_reseller", "retailer"].includes(me.role);
  if (reseller && !me.permissions.includes("mikrotik.view")) return <Shell><GivenRouters lang={lang} /></Shell>;
  return <AllRouters />;
}

/** Routers of the merchant, or a reseller's own. */
function AllRouters() {
  const { lang, me } = useAppShell();
  const [routers, setRouters] = useState<RouterRow[]>([]);
  const [summary, setSummary] = useState<RouterSummary>({
    totalRouters: 0,
    totalUsers: 0,
    onlineUsers: 0,
    offlineUsers: 0,
    unknownUsers: 0,
  });
  const [alerts, setAlerts] = useState<RouterAlertRow[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [msgOk, setMsgOk] = useState(false);

  // Add / Edit Router Modal
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [host, setHost] = useState("");
  const [apiPort, setApiPort] = useState("8728");
  const [useTls, setUseTls] = useState(false);
  const [formBranchId, setFormBranchId] = useState("");
  const [branches, setBranches] = useState<{ id: string; name: string }[]>([]);
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [syncInterval, setSyncInterval] = useState<1 | 5 | 10 | 30>(5);
  const [natPublicIp, setNatPublicIp] = useState("");
  const [testingForm, setTestingForm] = useState(false);
  const [testedStatus, setTestedStatus] = useState<"unknown" | "connected" | "failed">("unknown");
  const [testedModel, setTestedModel] = useState<string | null>(null);
  const [testedVersion, setTestedVersion] = useState<string | null>(null);
  const [formTestResult, setFormTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [savingForm, setSavingForm] = useState(false);
  const [testingRouterId, setTestingRouterId] = useState<string | null>(null);
  const [routerTestMap, setRouterTestMap] = useState<Record<string, { ok: boolean; text: string }>>({});

  // Part 3: Package Sync (router first -> checkboxes + alias + price + match report)
  const [syncRouterId, setSyncRouterId] = useState("");
  const [loadingProfiles, setLoadingProfiles] = useState(false);
  const [profiles, setProfiles] = useState<ProfileItem[]>([]);
  const [checkedProfiles, setCheckedProfiles] = useState<Set<string>>(new Set());
  const [profilePrices, setProfilePrices] = useState<Record<string, string>>({});
  const [profileAliases, setProfileAliases] = useState<Record<string, string>>({});
  const [mismatchReport, setMismatchReport] = useState<{
    matched: MismatchPkg[];
    missingOnRouter: MismatchPkg[];
    missingInSoftware: string[];
  } | null>(null);
  const [mapChoice, setMapChoice] = useState<Record<string, string>>({});
  const [allPackages, setAllPackages] = useState<{ id: string; name: string; pricePaisa: number; mikrotikProfile?: string | null; routerName?: string | null; totalClients?: number }[]>([]);
  const [delPkg, setDelPkg] = useState<{ id: string; name: string; routerName?: string | null; totalClients?: number } | null>(null);
  const [deletingPkg, setDeletingPkg] = useState(false);

  // Part 4 & Part 5 Reports
  const [importReport, setImportReport] = useState<UserImportReport | null>(null);
  const [bulkReport, setBulkReport] = useState<BulkPushReport | null>(null);
  /** The open Bulk Push window: a router's own users, or the ticked users of the Unknown Client tab. */
  const [pushFor, setPushFor] = useState<{ routerId: string; clientIds?: string[] } | null>(null);

  // Part 7 & Part 15 Tabs
  const [mtTab, setMtTab] = useState<"routers" | "selectClients" | "unknownClients" | "blacklist" | "commands">("routers");
  const [commands, setCommands] = useState<{
    id: string;
    topic: string;
    payload: Record<string, unknown>;
    status: string;
    attempts: number;
    maxAttempts: number;
    lastError: string | null;
    createdAt: string;
    confirmedAt: string | null;
  }[]>([]);
  const [healthModal, setHealthModal] = useState<{
    routerId: string;
    name: string;
    connectionMode: "direct" | "tunnel";
    tunnelStatus: string;
    tunnelVerified: boolean;
    wanPingTarget: string;
    cpuLoad: number | null;
    ramUsedPct: number | null;
    wanLatencyMs: number | null;
    wanLossPercent: number | null;
    script: string;
  } | null>(null);
  const [pops, setPops] = useState<{ id: string; name: string }[]>([]);
  const [zones, setZones] = useState<{ id: string; popId: string; name: string }[]>([]);
  const [areas, setAreas] = useState<{ id: string; popId: string; zoneId: string | null; name: string }[]>([]);

  // Select Clients state (Part 15)
  const [scRouterId, setScRouterId] = useState("");
  const [scLoading, setScLoading] = useState(false);
  const [scData, setScData] = useState<SyncPreview | null>(null);
  const [scPkgForm, setScPkgForm] = useState<Record<string, { name?: string; price?: string; speed?: string }>>({});
  const [scPkgSaving, setScPkgSaving] = useState<string | null>(null);
  const [scSearch, setScSearch] = useState("");
  const [scSelected, setScSelected] = useState<Set<string>>(new Set());
  /** Client IDs typed while importing, by PPPoE username. Blank = the next automatic ID. */
  const [scCodes, setScCodes] = useState<Record<string, string>>({});
  const [scRowErr, setScRowErr] = useState<Record<string, string>>({});
  const [scExpiresOn, setScExpiresOn] = useState(defaultOneMonthLaterIso);
  const [scCalOpen, setScCalOpen] = useState(false);
  const [scSaving, setScSaving] = useState(false);

  // Unknown Client state (Part 7)
  const [ukLoading, setUkLoading] = useState(false);
  const [ukData, setUkData] = useState<{
    totalUnknown: number;
    items: UnknownClientItem[];
    packages: { id: string; name: string; count: number }[];
    owners: { id: string; name: string }[];
  }>({ totalUnknown: 0, items: [], packages: [], owners: [] });
  const [ukQ, setUkQ] = useState("");
  const [ukPkgId, setUkPkgId] = useState("");
  const [ukPopId, setUkPopId] = useState("");
  const [ukZoneId, setUkZoneId] = useState("");
  const [ukAreaId, setUkAreaId] = useState("");
  const [ukOwnerId, setUkOwnerId] = useState("");
  const [ukSelected, setUkSelected] = useState<Set<string>>(new Set());
  const [ukRowErrors, setUkRowErrors] = useState<Record<string, string>>({});

  // Black List state (Part 15)
  const [blRouterId, setBlRouterId] = useState("");
  const [blLoading, setBlLoading] = useState(false);
  const [blItems, setBlItems] = useState<BlacklistRow[]>([]);

  // Per-router ⋮ Action Menu (Package Sync + User Sync)
  const [openRouterMenuId, setOpenRouterMenuId] = useState<string | null>(null);
  const [routerMenuUp, setRouterMenuUp] = useState(false);
  const [routerMenuAlignRight, setRouterMenuAlignRight] = useState(false);
  const routerMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!openRouterMenuId) return;
    const onDown = (e: MouseEvent) => {
      if (routerMenuRef.current && routerMenuRef.current.contains(e.target as Node)) return;
      const tgt = e.target as HTMLElement | null;
      if (tgt?.closest?.("[data-router-menu-trigger]")) return;
      setOpenRouterMenuId(null);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [openRouterMenuId]);

  const canManage = !me || me.role === "merchant" || me.permissions.includes("mikrotik.manage");
  const canSync = !me || me.role === "merchant" || me.permissions.includes("mikrotik.sync");

  const loadRouters = useCallback(
    () =>
      api<{ items: RouterRow[]; summary?: RouterSummary }>("/v1/merchant/routers").then((r) => {
        setRouters(r.items);
        if (r.summary) setSummary(r.summary);
      }),
    [],
  );

  // The server polls routers in the background; keep the list in step with it.
  useEffect(() => {
    const id = setInterval(() => {
      if (!document.hidden) loadRouters().catch(() => {});
    }, 30_000);
    return () => clearInterval(id);
  }, [loadRouters]);

  const load = useCallback(() => {
    loadRouters().catch((e: unknown) => setErr(errText(lang, e)));
    api<{ items: RouterAlertRow[] }>("/v1/merchant/routers/alerts")
      .then((r) => setAlerts(r.items))
      .catch(() => {});
    api<{ items: typeof allPackages }>("/v1/merchant/packages")
      .then((r) => setAllPackages(r.items))
      .catch(() => {});
    api<{ pops: typeof pops; zones: typeof zones; areas: typeof areas }>("/v1/merchant/hierarchy/options")
      .then((r) => {
        setPops(r.pops ?? []);
        setZones(r.zones ?? []);
        setAreas(r.areas ?? []);
      })
      .catch(() => {});
    api<{ currentBranchId: string | null; items: { id: string; name: string }[] }>("/v1/merchant/branches/accessible")
      .then((r) => {
        setBranches(r.items ?? []);
        if (!formBranchId && (r.currentBranchId || r.items?.[0]?.id)) {
          setFormBranchId(r.currentBranchId || r.items[0]!.id);
        }
      })
      .catch(() => {});
  }, []);

  const loadSelectClients = useCallback(async (routerId: string, keepTicks = false) => {
    setScRouterId(routerId);
    if (!keepTicks) {
      setScSelected(new Set());
      scTable.setPage(1);
      setScPkgForm({});
      setScCodes({});
      setScRowErr({});
    }
    if (!routerId) {
      setScData(null);
      return;
    }
    setScLoading(true);
    setErr(null);
    try {
      const res = await api<SyncPreview>(`/v1/merchant/routers/${routerId}/sync-preview`);
      setScData(res);
    } catch (ex) {
      setScData(null);
      setErr(errText(lang, ex));
    } finally {
      setScLoading(false);
    }
  }, [lang]);

  const loadUnknownClients = useCallback(async () => {
    setUkLoading(true);
    setErr(null);
    try {
      const qs = new URLSearchParams();
      if (ukQ.trim()) qs.set("q", ukQ.trim());
      if (ukPkgId) qs.set("packageId", ukPkgId);
      if (ukPopId) qs.set("popId", ukPopId);
      if (ukZoneId) qs.set("zoneId", ukZoneId);
      if (ukAreaId) qs.set("areaId", ukAreaId);
      if (ukOwnerId) qs.set("ownerId", ukOwnerId);
      const res = await api<typeof ukData>(`/v1/merchant/unknown-clients?${qs}`);
      setUkData(res);
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setUkLoading(false);
    }
  }, [ukQ, ukPkgId, ukPopId, ukZoneId, ukAreaId, ukOwnerId, lang]);

  const loadBlacklist = useCallback(async (routerId: string) => {
    setBlRouterId(routerId);
    if (!routerId) {
      setBlItems([]);
      return;
    }
    setBlLoading(true);
    setErr(null);
    try {
      const res = await api<{ items: BlacklistRow[] }>(`/v1/merchant/routers/${routerId}/blacklist`);
      const rName = routers.find((r) => r.id === routerId)?.name;
      setBlItems((res.items ?? []).map((it) => ({ ...it, routerName: it.routerName ?? rName })));
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setBlLoading(false);
    }
  }, [routers, lang]);

  useEffect(() => {
    load();
    if (typeof window !== "undefined") {
      const qs = new URLSearchParams(window.location.search);
      const rid = qs.get("routerId");
      const tabParam = qs.get("tab");
      if (rid) setSyncRouterId(rid);
      if (tabParam === "selectClients" || tabParam === "unknownClients" || tabParam === "blacklist") {
        setMtTab(tabParam);
        if (tabParam === "selectClients" && rid) loadSelectClients(rid);
      }
    }
  }, [load, loadSelectClients]);

  useEffect(() => {
    if (mtTab === "unknownClients") loadUnknownClients();
  }, [mtTab, loadUnknownClients]);

  useEffect(() => {
    if (mtTab === "blacklist" && blRouterId) loadBlacklist(blRouterId);
  }, [mtTab, blRouterId, loadBlacklist]);

  const reasonText = (reasonKey?: string) => {
    if (reasonKey === "bad_credentials") return t(lang, "reasonBadCreds");
    if (reasonKey === "api_disabled") return t(lang, "reasonApiDisabled");
    if (reasonKey === "wrong_port") return t(lang, "reasonWrongPort");
    if (reasonKey === "connection_timeout") return t(lang, "alertReason_connection_timeout");
    return t(lang, "reasonUnreachable");
  };

  const openAddForm = () => {
    setEditingId(null);
    setName("");
    setHost("");
    setApiPort("8728");
    setUseTls(false);
    setFormBranchId(me?.branchId || branches[0]?.id || "");
    setUsername("admin");
    setPassword("");
    setSyncInterval(5);
    setNatPublicIp("");
    setTestedStatus("unknown");
    setTestedModel(null);
    setTestedVersion(null);
    setFormTestResult(null);
    setFormOpen(true);
  };

  const openEditForm = (r: RouterRow) => {
    setEditingId(r.id);
    setName(r.name);
    setHost(r.host);
    setApiPort(String(r.apiPort));
    setUseTls(Boolean(r.useTls ?? r.apiPort === 8729));
    setFormBranchId(r.branchId || me?.branchId || branches[0]?.id || "");
    setUsername(r.username);
    setPassword("");
    setSyncInterval(r.syncIntervalMinutes ?? 5);
    setNatPublicIp(r.natPublicIp ?? "");
    setTestedStatus(r.status === "connected" ? "connected" : r.status === "failed" ? "failed" : "unknown");
    setTestedModel(r.boardModel ?? null);
    setTestedVersion(r.routerosVersion ?? null);
    setFormTestResult(null);
    setFormOpen(true);
  };

  const testFormConnection = async () => {
    if (!host.trim() || !username.trim()) return;
    setTestingForm(true);
    setFormTestResult(null);
    try {
      const res = await api<{ ok: boolean; model?: string | null; version?: string | null; latencyMs?: number; reasonKey?: string; detail?: string }>(
        "/v1/merchant/routers/test-connection",
        {
          method: "POST",
          json: {
            ...(editingId ? { routerId: editingId, useSavedPassword: !password } : {}),
            host: host.trim(),
            apiPort: Number(apiPort) || 8728,
            username: username.trim(),
            password,
            useTls,
          },
        },
      );
      if (res.ok) {
        setTestedStatus("connected");
        setTestedModel(res.model ?? null);
        setTestedVersion(res.version ?? null);
        const lat = res.latencyMs != null ? ` · ${t(lang, "latencyLabel")}: ${formatNum(res.latencyMs, lang)} ms` : "";
        setFormTestResult({
          ok: true,
          text: `${t(lang, "connSuccessModel")}: ${res.model ?? "—"}, RouterOS: ${res.version ?? "—"}${lat}`,
        });
      } else {
        setTestedStatus("failed");
        setTestedModel(null);
        setTestedVersion(null);
        setFormTestResult({
          ok: false,
          text: `${t(lang, "connFailed")}: ${res.detail || reasonText(res.reasonKey)}`,
        });
      }
    } catch (ex) {
      setTestedStatus("failed");
      setFormTestResult({
        ok: false,
        text: `${t(lang, "connFailed")}: ${errText(lang, ex)}`,
      });
    } finally {
      setTestingForm(false);
    }
  };

  const [delPreview, setDelPreview] = useState<{
    router: RouterRow;
    clientCount: number;
    packageCount: number;
  } | null>(null);
  const [deletingRouter, setDeletingRouter] = useState(false);

  const openRouterDelete = async (r: RouterRow) => {
    setErr(null);
    try {
      const p = await api<{ clientCount: number; packageCount: number }>(`/v1/merchant/routers/${r.id}/delete-preview`);
      setDelPreview({ router: r, clientCount: p.clientCount, packageCount: p.packageCount });
    } catch (ex) {
      setErr(errText(lang, ex));
    }
  };

  const confirmDeletePkg = async () => {
    if (!delPkg) return;
    setDeletingPkg(true);
    setErr(null);
    setMsg(null);
    try {
      await api(`/v1/merchant/packages/${delPkg.id}`, { method: "DELETE" });
      setMsgOk(true);
      setMsg(`${delPkg.name}: ${t(lang, "pkgDeletedMsg")}`);
      setDelPkg(null);
      load();
    } catch (ex) {
      setErr(errText(lang, ex));
      setDelPkg(null);
    } finally {
      setDeletingPkg(false);
    }
  };

  const confirmRouterDelete = async (mode?: "delete_packages" | "keep_unlinked") => {
    if (!delPreview) return;
    setDeletingRouter(true);
    setErr(null);
    try {
      const qs = mode ? `?mode=${mode}` : "";
      await api(`/v1/merchant/routers/${delPreview.router.id}${qs}`, { method: "DELETE" });
      setMsgOk(true);
      setMsg(`${delPreview.router.name}: ${t(lang, "deletedMsg")}`);
      setDelPreview(null);
      load();
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setDeletingRouter(false);
    }
  };

  const submitRouterForm = async (e: FormEvent) => {
    e.preventDefault();
    setSavingForm(true);
    setErr(null);
    setMsg(null);
    try {
      let savedId = editingId;
      if (editingId) {
        await api(`/v1/merchant/routers/${editingId}`, {
          method: "PATCH",
          json: {
            name: name.trim(),
            ...(formBranchId ? { branchId: formBranchId } : {}),
            host: host.trim(),
            apiPort: Number(apiPort) || 8728,
            useTls,
            username: username.trim(),
            ...(password ? { password } : {}),
            syncIntervalMinutes: syncInterval,
            natPublicIp: natPublicIp.trim() || null,
            status: testedStatus,
            ...(testedModel ? { boardModel: testedModel } : {}),
            ...(testedVersion ? { routerosVersion: testedVersion } : {}),
          },
        });
      } else {
        const created = await api<{ id: string }>("/v1/merchant/routers", {
          method: "POST",
          json: {
            name: name.trim(),
            ...(formBranchId ? { branchId: formBranchId } : {}),
            host: host.trim(),
            apiPort: Number(apiPort) || 8728,
            useTls,
            username: username.trim(),
            password,
            syncIntervalMinutes: syncInterval,
            natPublicIp: natPublicIp.trim() || null,
            autoHeal: true,
            status: testedStatus,
            boardModel: testedModel,
            routerosVersion: testedVersion,
          },
        });
        savedId = created.id;
      }
      setFormOpen(false);
      setMsgOk(true);
      setMsg(t(lang, "routerSavedMsg"));
      load();
      // Saved without a passing test: check it now, so the list does not sit at "Unknown".
      if (savedId && testedStatus !== "connected") void testSavedRouter(savedId);
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setSavingForm(false);
    }
  };

  const testSavedRouter = async (id: string) => {
    setErr(null);
    setMsg(null);
    setMsgOk(false);
    setTestingRouterId(id);
    try {
      const res = await api<{ ok: boolean; model?: string | null; version?: string | null; latencyMs?: number; reasonKey?: string; detail?: string }>(
        `/v1/merchant/routers/${id}/test-live`,
        { method: "POST" },
      );
      if (res.ok) {
        const lat = res.latencyMs != null ? ` · ${t(lang, "latencyLabel")}: ${formatNum(res.latencyMs, lang)} ms` : "";
        const fullText = `${t(lang, "connSuccessModel")}: ${res.model ?? "—"}, RouterOS: ${res.version ?? "—"}${lat}`;
        setMsgOk(true);
        setMsg(fullText);
        setRouterTestMap((prev) => ({
          ...prev,
          [id]: {
            ok: true,
            text: res.latencyMs != null ? `${t(lang, "latencyLabel")}: ${formatNum(res.latencyMs, lang)} ms` : formatStatusLabel("connected", lang),
          },
        }));
      } else {
        const failDetail = res.detail || reasonText(res.reasonKey);
        setErr(`${t(lang, "connFailed")}: ${failDetail}`);
        setRouterTestMap((prev) => ({
          ...prev,
          [id]: { ok: false, text: failDetail },
        }));
      }
      load();
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("alerts-updated"));
    } catch (ex) {
      const failDetail = errText(lang, ex);
      setErr(`${t(lang, "connFailed")}: ${failDetail}`);
      setRouterTestMap((prev) => ({
        ...prev,
        [id]: { ok: false, text: failDetail },
      }));
    } finally {
      setTestingRouterId(null);
    }
  };

  const loadProfilesForRouter = async (id: string) => {
    setSyncRouterId(id);
    if (!id) {
      setProfiles([]);
      setMismatchReport(null);
      return;
    }
    setErr(null);
    setLoadingProfiles(true);
    try {
      const res = await api<{
        profiles: ProfileItem[];
        mismatchReport: { matched: MismatchPkg[]; missingOnRouter: MismatchPkg[]; missingInSoftware: string[] };
      }>(`/v1/merchant/routers/${id}/profiles-live`);
      setProfiles(res.profiles);
      setMismatchReport(res.mismatchReport);
      setCheckedProfiles(new Set());
      const prices: Record<string, string> = {};
      const aliases: Record<string, string> = {};
      for (const p of res.profiles) {
        prices[p.name] = p.priceTaka != null ? String(p.priceTaka) : "500";
        aliases[p.name] = p.aliasName && p.aliasName !== p.name ? p.aliasName : "";
      }
      setProfilePrices(prices);
      setProfileAliases(aliases);
    } catch (ex) {
      setProfiles([]);
      setMismatchReport(null);
      setErr(errText(lang, ex));
    } finally {
      setLoadingProfiles(false);
    }
  };

  const importCheckedProfiles = async () => {
    if (!syncRouterId || checkedProfiles.size === 0) return;
    setErr(null);
    try {
      const res = await api<{ imported: { profileName: string; packageId: string }[] }>(
        `/v1/merchant/routers/${syncRouterId}/sync-packages-live`,
        {
          method: "POST",
          json: {
            profiles: [...checkedProfiles].map((profileName) => ({
              profileName,
              aliasName: (profileAliases[profileName] ?? "").trim() || profileName,
              priceTaka: Number(profilePrices[profileName] ?? 500),
            })),
          },
        },
      );
      setMsgOk(true);
      setMsg(`${t(lang, "importCheckedBtn")}: ${formatNum(res.imported.length, lang)} ✓`);
      load();
      loadProfilesForRouter(syncRouterId);
    } catch (ex) {
      setErr(errText(lang, ex));
    }
  };

  const syncUsers = async (r: RouterRow) => {
    if (r.syncedPackageCount === 0) {
      setErr(t(lang, "syncPackagesFirstMsg"));
      return;
    }
    setMtTab("selectClients");
    loadSelectClients(r.id);
  };

  const scReady = (scData?.items ?? []).filter((u) => u.hasPackage && scSelected.has(u.pppoeUsername)).map((u) => u.pppoeUsername);
  const scCodeOf = (name: string) => (scCodes[name] ?? "").trim();
  const scTwice = useMemo(() => {
    const seen = new Set<string>();
    const twice = new Set<string>();
    for (const [name, code] of Object.entries(scCodes)) {
      const c = code.trim().toLowerCase();
      if (!c || !scSelected.has(name)) continue;
      (seen.has(c) ? twice : seen).add(c);
    }
    return twice;
  }, [scCodes, scSelected]);

  /** What the form shows for a profile: what was typed, else what we already know. Never a made-up price or speed. */
  const scPkgValues = (p: UnmappedProfile) => {
    const f = scPkgForm[p.profile] ?? {};
    const name = f.name ?? p.profile;
    const same = allPackages.find((x) => x.name.toLowerCase() === name.trim().toLowerCase());
    return {
      name,
      same,
      price: f.price ?? (same ? String(same.pricePaisa / 100) : ""),
      speed: f.speed ?? (p.speedMbps ? String(p.speedMbps) : ""),
    };
  };

  const addPackageForProfile = async (p: UnmappedProfile) => {
    const v = scPkgValues(p);
    const pkgName = v.name.trim();
    if (v.same && v.same.mikrotikProfile !== p.profile) {
      setErr(tf(lang, "sc_nameTaken", { name: v.same.name }));
      return;
    }
    setScPkgSaving(p.profile);
    setErr(null);
    setMsg(null);
    try {
      await api(`/v1/merchant/routers/${scRouterId}/sync-packages-live`, {
        method: "POST",
        json: { profiles: [{ profileName: p.profile, aliasName: pkgName, priceTaka: Number(v.price), realSpeedMbps: Number(v.speed) }] },
      });
      setMsgOk(true);
      setMsg(tf(lang, "sc_pkgAdded", { name: pkgName }));
      load();
      await loadSelectClients(scRouterId, true);
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setScPkgSaving(null);
    }
  };

  const saveSelectedClients = async () => {
    if (!scRouterId || scReady.length === 0) return;
    setScSaving(true);
    setErr(null);
    setMsg(null);
    try {
      const res = await api<{
        imported?: number;
        importedCount?: number;
        importedUsernames?: string[];
        skippedRows?: { pppoeUsername: string; reason: string; reasonKey: string }[];
        withoutPassword?: number;
        restoredCount?: number;
        removedTrashedCount?: number;
      }>(
        `/v1/merchant/routers/${scRouterId}/select-clients-import`,
        {
          method: "POST",
          json: {
            usernames: scReady,
            expiresOn: scExpiresOn,
            codes: Object.fromEntries(scReady.filter(scCodeOf).map((name) => [name, scCodeOf(name)])),
          },
        },
      );
      const savedCount = res.importedCount ?? res.imported ?? scReady.length;
      const namesPreview = (res.importedUsernames ?? []).slice(0, 5).join(", ");
      setMsgOk(true);
      setMsg(
        `${t(lang, "saveSelectedClientsBtn")}: ${formatNum(savedCount, lang)}${namesPreview ? ` (${namesPreview})` : ""} ✓`,
      );
      const skipped = res.skippedRows ?? [];
      // Whoever was not saved stays ticked with the typed ID and the reason beside it.
      setScSelected(new Set(skipped.map((s) => s.pppoeUsername)));
      setScCodes((prev) => Object.fromEntries(skipped.filter((s) => prev[s.pppoeUsername]).map((s) => [s.pppoeUsername, prev[s.pppoeUsername]!])));
      setScRowErr(Object.fromEntries(skipped.map((s) => [s.pppoeUsername, s.reasonKey])));
      load();
      await loadSelectClients(scRouterId, true);
      const notes: string[] = [];
      if (skipped.length > 0) notes.push(`${tf(lang, "sc_notSaved", { n: formatNum(skipped.length, lang) })}${lang === "bn" ? "।" : "."}`);
      if (skipped.some((s) => s.reasonKey === "plan_limit")) notes.push(t(lang, "e_plan_limit"));
      if (skipped.some((s) => s.reasonKey.startsWith("code_"))) notes.push(t(lang, "sc_fixIds"));
      if (res.withoutPassword) notes.push(tf(lang, "sc_noPw", { n: formatNum(res.withoutPassword, lang) }));
      if (notes.length > 0) setErr(notes.join(" "));
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setScSaving(false);
    }
  };

  const moveSelectedToBlacklist = async () => {
    if (!scRouterId || scSelected.size === 0) return;
    setScSaving(true);
    setErr(null);
    try {
      await api(`/v1/merchant/routers/${scRouterId}/blacklist`, {
        method: "POST",
        json: { usernames: [...scSelected], reason: "Blacklisted during client sync" },
      });
      setMsgOk(true);
      setMsg(`${t(lang, "moveToBlacklistBtn")}: ${formatNum(scSelected.size, lang)} ✓`);
      setScSelected(new Set());
      loadSelectClients(scRouterId);
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setScSaving(false);
    }
  };

  const removeFromBlacklist = async (routerId: string, pppoeUsername: string) => {
    setErr(null);
    try {
      await api(`/v1/merchant/routers/${routerId}/blacklist/${encodeURIComponent(pppoeUsername)}`, {
        method: "DELETE",
      });
      setMsgOk(true);
      setMsg(`${pppoeUsername}: ${t(lang, "removeFromBlacklistBtn")} ✓`);
      loadBlacklist(routerId);
    } catch (ex) {
      setErr(errText(lang, ex));
    }
  };

  const pushDone = (res: BulkPushReport) => {
    const unknown = pushFor?.clientIds !== undefined;
    setPushFor(null);
    setBulkReport(res);
    const summary = `${res.routerName}: ${t(lang, "createdCountLabel")} ${formatNum(res.created, lang)} · ${t(lang, "updatedCountLabel")} ${formatNum(res.updated, lang)} · ${t(lang, "failedCountLabel")} ${formatNum(res.failed, lang)}`;
    const nothing = res.pushed === 0;
    setErr(nothing ? summary : null);
    setMsg(nothing ? null : summary);
    setMsgOk(res.failed === 0);
    load();
    if (unknown) {
      setUkRowErrors((prev) => ({ ...prev, ...Object.fromEntries((res.failedRows ?? []).map((f) => [f.pppoeUsername, f.reason])) }));
      setUkSelected(new Set());
      void loadUnknownClients();
    }
  };

  const scFiltered = useMemo(() => {
    const all = scData?.items ?? [];
    const q = scSearch.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (it) =>
        it.pppoeUsername.toLowerCase().includes(q) ||
        (it.comment ?? "").toLowerCase().includes(q) ||
        it.profile.toLowerCase().includes(q),
    );
  }, [scData, scSearch]);

  const scTable = useTableRows(scFiltered, {
    name: (u) => u.pppoeUsername, profile: (u) => u.profile, package: (u) => u.packageName, comment: (u) => u.comment, status: (u) => (u.disabled ? "1" : "0"),
  });
  const ukTable = useTableRows(ukData.items, {
    code: (c) => c.code, name: (c) => c.name, login: (c) => c.pppoeUsername, package: (c) => c.packageName,
    place: (c) => [c.popName, c.zoneName, c.areaName].filter(Boolean).join(" / "), owner: (c) => c.ownerName,
  });
  // Packages of one MikroTik stay together; those without a MikroTik come last.
  const packagesByRouter = useMemo(
    () => [...allPackages].sort((a, b) =>
      Number(!a.routerName) - Number(!b.routerName) ||
      (a.routerName ?? "").localeCompare(b.routerName ?? "", undefined, { numeric: true }) ||
      a.name.localeCompare(b.name, undefined, { numeric: true })),
    [allPackages],
  );

  const syncLabel = (mins: number) => {
    if (mins === 1) return t(lang, "every1Min");
    if (mins === 10) return t(lang, "every10Min");
    if (mins === 30) return t(lang, "every30Min");
    return t(lang, "every5Min");
  };

  const statusPillClass = (s: string) => {
    if (s === "connected" || s === "online") return "green";
    if (s === "failed") return "red";
    return "amber"; // unknown = grey/yellow — never red
  };

  return (
    <Shell>
      {/* Top Header + Add MikroTik button */}
      <div className="toolbar" style={{ marginBottom: 14 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "mikrotik")}</h2>
        {canManage && (
          <span style={{ marginLeft: "auto", display: "inline-flex", gap: 8 }}>
            <SectionTrash section="mikrotik" lang={lang} onRestored={load} />
            <button type="button" className="sc-btn primary" onClick={openAddForm}>{t(lang, "addMikrotikBtn")}</button>
          </span>
        )}
      </div>

      {/* Part 1: Summary Numbers */}
      <div className="stats" style={{ marginBottom: 16 }}>
        <div className="stat">
          <div className="k">{t(lang, "totalMikrotikCard")}</div>
          <div className="v">{formatNum(summary.totalRouters, lang)}</div>
        </div>
        <div className="stat">
          <div className="k">{t(lang, "totalUsersCard")}</div>
          <div className="v">{formatNum(summary.totalUsers, lang)}</div>
        </div>
        <div className="stat">
          <div className="k">{formatStatusLabel("online", lang)}</div>
          <div className="v" style={{ color: "var(--green-600)" }}>{formatNum(summary.onlineUsers, lang)}</div>
        </div>
        <div className="stat">
          <div className="k">{formatStatusLabel("offline", lang)}</div>
          <div className="v" style={{ color: "var(--red)" }}>{formatNum(summary.offlineUsers, lang)}</div>
        </div>
        <div className="stat">
          <div className="k">{t(lang, "unknownCard")}</div>
          <div className="v" style={{ color: "var(--amber)" }}>{formatNum(summary.unknownUsers, lang)}</div>
        </div>
      </div>

      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}
      {msg && <div className={msgOk ? "success" : "notice"} style={{ marginBottom: 12 }}>{msg}</div>}
      {pushFor && (
        <BulkPushModal routers={routers} routerId={pushFor.routerId} clientIds={pushFor.clientIds} onClose={() => setPushFor(null)} onDone={pushDone} />
      )}

      {/* Part 7 & Part 15 Navigation Tabs */}
      <div className="toolbar" style={{ marginBottom: 14, flexWrap: "wrap" }}>
        <button type="button" className={`sc-btn ${mtTab === "routers" ? "primary" : ""}`} onClick={() => setMtTab("routers")}>
          MikroTik ({formatNum(routers.length, lang)})
        </button>
        <button
          type="button"
          className={`sc-btn ${mtTab === "selectClients" ? "primary" : ""}`}
          onClick={() => {
            setMtTab("selectClients");
            if (!scRouterId && routers[0]) loadSelectClients(routers[0].id);
          }}
        >
          {t(lang, "selectClientsTab")}
        </button>
        <button
          type="button"
          className={`sc-btn ${mtTab === "unknownClients" ? "primary" : ""}`}
          onClick={() => setMtTab("unknownClients")}
        >
          {t(lang, "unknownClientsTab")} ({formatNum(ukData.totalUnknown, lang)})
        </button>
        <button
          type="button"
          className={`sc-btn ${mtTab === "blacklist" ? "primary" : ""}`}
          onClick={() => {
            setMtTab("blacklist");
            const rid = blRouterId || scRouterId || routers[0]?.id || "";
            if (rid) loadBlacklist(rid);
          }}
        >
          {t(lang, "blacklistTab")}
        </button>
        <button
          type="button"
          className={`sc-btn ${mtTab === "commands" ? "primary" : ""}`}
          onClick={() => {
            setMtTab("commands");
            api<{ items: typeof commands }>("/v1/merchant/routers/commands").then((r) => setCommands(r.items ?? [])).catch(() => {});
          }}
        >
          {t(lang, "commandQueueTitle")}
        </button>
      </div>

      {mtTab === "routers" && (
        <>
      {/* Part 1: Router List Table with ⋮ menu for Package Sync & User Sync */}
      <div className="card" style={{ marginBottom: 18 }}>
        <div className="toolbar" style={{ marginBottom: 10 }}>
          <div>
            <h3 style={{ margin: 0 }}>{t(lang, "routersListTitle")}</h3>
            <div style={{ fontSize: 12.5, color: "var(--muted)", marginTop: 2 }}>{t(lang, "routersSubtitle")}</div>
          </div>
        </div>
        <TableBox>
        <table>
          <thead>
            <tr>
              <th>{t(lang, "routerNameLabel")}</th>
              <th>{t(lang, "routerIpLabel")} : {t(lang, "apiPortLabel")}</th>
              <th>{t(lang, "modelVersionCol")}</th>
              <th>{t(lang, "statusCol")}</th>
              <th>{t(lang, "usersCol")}</th>
              <th>{t(lang, "onlineOfflineCol")}</th>
              <th>{t(lang, "syncTimeLabel")}</th>
              <th>{t(lang, "autoHealCol")}</th>
              <th>{t(lang, "routerLastSyncCol")}</th>
              <th>{t(lang, "actionsCol")}</th>
            </tr>
          </thead>
          <tbody>
            {routers.map((r) => (
              <tr key={r.id}>
                <td>
                  <strong>{r.name}</strong>{r.resellerName && me?.role !== "reseller" && me?.role !== "sub_reseller" && <span className="pill gray" style={{ marginLeft: 6 }}>{r.resellerName}</span>}
                  {r.branchName && (
                    <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 2 }}>{r.branchName}</div>
                  )}
                </td>
                <td><code>{r.host}:{r.apiPort}</code></td>
                <td>
                  <div>{r.boardModel ?? "—"}</div>
                  <div style={{ fontSize: 12, color: "var(--muted)" }}>{r.routerosVersion ? `RouterOS ${r.routerosVersion}` : "—"}</div>
                </td>
                <td>
                  <span className={`pill ${statusPillClass(r.status)}`}>{formatStatusLabel(r.status === "online" ? "connected" : r.status, lang)}</span>
                  {routerTestMap[r.id] && (
                    <div
                      style={{
                        fontSize: 11.5,
                        fontWeight: 600,
                        marginTop: 4,
                        color: routerTestMap[r.id]!.ok ? "var(--green-600)" : "var(--red)",
                        maxWidth: 190,
                        wordBreak: "break-word",
                      }}
                    >
                      {routerTestMap[r.id]!.text}
                    </div>
                  )}
                </td>
                <td>{formatNum(r.totalUsers, lang)}</td>
                <td>
                  {r.pollReachable === false && r.unknownUsers > 0 ? (
                    <span className="pill amber">{formatNum(r.unknownUsers, lang)} {t(lang, "unknownCard")}</span>
                  ) : (
                    <span>{formatNum(r.onlineUsers, lang)} / {formatNum(r.offlineUsers, lang)}</span>
                  )}
                </td>
                <td>{syncLabel(r.syncIntervalMinutes ?? 5)}</td>
                <td>
                  <button
                    type="button"
                    className={`sc-btn ${r.autoHeal ? "primary" : ""}`}
                    onClick={async () => {
                      await api(`/v1/merchant/routers/${r.id}/auto-heal`, { method: "PATCH", json: { autoHeal: !r.autoHeal } });
                      load();
                    }}
                  >
                    {t(lang, r.autoHeal ? "onStatusUpper" : "offStatusUpper")}
                  </button>
                </td>
                <td style={{ fontSize: 12 }}>
                  {r.lastSyncAt ? formatDateTime(r.lastSyncAt, lang) : t(lang, "neverSynced")}
                </td>
                <td style={{ position: "relative" }}>
                  <div style={{ display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center", width: 260 }}>
                    <button
                      type="button"
                      className="sc-btn"
                      disabled={testingRouterId === r.id}
                      onClick={() => testSavedRouter(r.id)}
                    >
                      {testingRouterId === r.id ? t(lang, "testingConnection") : t(lang, "testBtn")}
                    </button>
                    <button
                      type="button"
                      className="sc-btn"
                      onClick={async () => {
                        const res = await api<{
                          router: {
                            name: string;
                            connectionMode?: "direct" | "tunnel";
                            tunnelStatus?: string;
                            tunnelVerified?: boolean;
                            wanPingTarget?: string;
                            cpuLoad?: number | null;
                            memoryUsedBytes?: string | null;
                            memoryTotalBytes?: string | null;
                            wanLatencyMs?: number | null;
                            wanLossPercent?: number | null;
                          } | null;
                        }>(`/v1/merchant/routers/${r.id}/health-history`);
                        const rt = res.router;
                        const memU = Number(rt?.memoryUsedBytes ?? 0);
                        const memT = Number(rt?.memoryTotalBytes ?? 0);
                        setHealthModal({
                          routerId: r.id,
                          name: rt?.name ?? r.name,
                          connectionMode: rt?.connectionMode === "tunnel" ? "tunnel" : "direct",
                          tunnelStatus: rt?.tunnelVerified ? (rt?.tunnelStatus ?? "unknown") : "unknown",
                          tunnelVerified: Boolean(rt?.tunnelVerified),
                          wanPingTarget: rt?.wanPingTarget ?? "1.1.1.1",
                          cpuLoad: rt?.cpuLoad ?? null,
                          ramUsedPct: memT > 0 ? Math.round((memU / memT) * 100) : null,
                          wanLatencyMs: rt?.wanLatencyMs ?? null,
                          wanLossPercent: rt?.wanLossPercent ?? null,
                          script: "",
                        });
                      }}
                    >
                      {t(lang, "cpuRamLabel")}
                    </button>
                    {canSync && (
                      <button type="button" className="sc-btn" onClick={() => (setErr(null), setMsg(null), setPushFor({ routerId: r.id }))}>{t(lang, "bulkPushBtn")}</button>
                    )}
                    {canManage && (
                      <>
                        <button type="button" className="sc-btn" onClick={() => openEditForm(r)}>{t(lang, "editBtn")}</button>
                        <button
                          type="button"
                          className="sc-btn"
                          style={{ color: "var(--red)" }}
                          onClick={() => void openRouterDelete(r)}
                        >
                          {t(lang, "deleteBtn")}
                        </button>
                      </>
                    )}
                    <div style={{ position: "relative", display: "inline-flex" }}>
                      <button
                        type="button"
                        className="sc-btn"
                        data-router-menu-trigger="true"
                        aria-label={t(lang, "actionsCol")}
                        onClick={(e) => {
                          if (openRouterMenuId === r.id) {
                            setOpenRouterMenuId(null);
                          } else {
                            const rect = e.currentTarget.getBoundingClientRect();
                            setRouterMenuUp(rect.bottom + 115 > window.innerHeight && rect.top > 120);
                            setRouterMenuAlignRight(rect.left + 200 > window.innerWidth - 16);
                            setOpenRouterMenuId(r.id);
                          }
                        }}
                      >
                        ⋮
                      </button>
                      {openRouterMenuId === r.id && (
                        <div
                          ref={floatMenu(routerMenuRef)}
                          className={`action-menu-dropdown ${routerMenuUp ? "open-up" : "open-down"}`}
                          style={{
                            display: "grid",
                            gap: 4,
                            padding: 8,
                            minWidth: 190,
                            left: routerMenuAlignRight ? "auto" : 0,
                            right: routerMenuAlignRight ? 0 : "auto",
                          }}
                        >
                          <button
                            type="button"
                            className="sc-btn"
                            style={{ justifyContent: "flex-start" }}
                            onClick={() => {
                              setOpenRouterMenuId(null);
                              loadProfilesForRouter(r.id);
                            }}
                          >
                            ⇅ {t(lang, "packageSyncMenuLabel")}
                          </button>
                          {canSync && (
                            <button
                              type="button"
                              className="sc-btn"
                              style={{ justifyContent: "flex-start" }}
                              onClick={() => {
                                setOpenRouterMenuId(null);
                                syncUsers(r);
                              }}
                            >
                              ⇅ {t(lang, "userSyncBtn")}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </td>
              </tr>
            ))}
            {routers.length === 0 && (
              <tr><td colSpan={10} style={{ color: "var(--muted)" }}>{t(lang, "noRouter")}</td></tr>
            )}
          </tbody>
        </table>
        </TableBox>
      </div>

      {/* Package Sync Modal — opened ONLY from each router's ⋮ menu (single sync path) */}
      {syncRouterId && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(760px, 96vw)", maxHeight: "88vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>
                {t(lang, "packageSyncMenuLabel")} — {routers.find((rt) => rt.id === syncRouterId)?.name ?? ""}
              </h3>
              <button type="button" className="sc-btn" onClick={() => setSyncRouterId("")} aria-label={t(lang, "closeBtn")}>×</button>
            </div>

            {loadingProfiles && <p style={{ color: "var(--muted)" }}>{t(lang, "testingConnection")}</p>}

            {!loadingProfiles && profiles.length > 0 && (() => {
              const unsyncedProfiles = profiles.filter((p) => !p.aliasName);
              if (unsyncedProfiles.length === 0) {
                return (
                  <div className="success" style={{ fontSize: 13, marginBottom: 8 }}>
                    {t(lang, "allProfilesSyncedMsg")}
                  </div>
                );
              }
              return (
              <>
                <div className="banner" style={{ fontSize: 12.5, marginBottom: 8 }}>
                  {t(lang, "pkgSyncDefaultsNotice")}
                </div>
                <TableBox style={{ marginTop: 10 }}>
                  <table>
                    <thead>
                      <tr>
                        <th />
                        <th>{t(lang, "profileNameLabel")}</th>
                        <th>{t(lang, "profileAliasLabel")}</th>
                        <th>{t(lang, "priceTakaLabel")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {unsyncedProfiles.map((p) => {
                        const checked = checkedProfiles.has(p.name);
                        return (
                          <tr key={p.name}>
                            <td>
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => {
                                  const next = new Set(checkedProfiles);
                                  if (e.target.checked) next.add(p.name);
                                  else next.delete(p.name);
                                  setCheckedProfiles(next);
                                }}
                              />
                            </td>
                            <td><strong>{p.name}</strong> {p.rateLimit ? <span style={{ color: "var(--muted)", fontSize: 12 }}>({p.rateLimit})</span> : ""}</td>
                            <td>
                              <input
                                type="text"
                                maxLength={80}
                                placeholder={p.name}
                                style={{ width: 170 }}
                                value={profileAliases[p.name] ?? ""}
                                onChange={(e) => setProfileAliases((prev) => ({ ...prev, [p.name]: e.target.value }))}
                              />
                            </td>
                            <td>
                              <input
                                type="number"
                                min="0"
                                style={{ width: 100 }}
                                value={profilePrices[p.name] ?? "500"}
                                onChange={(e) => setProfilePrices((prev) => ({ ...prev, [p.name]: e.target.value }))}
                              />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </TableBox>
                <div style={{ marginTop: 10 }}>
                  <button type="button" className="sc-btn primary" disabled={checkedProfiles.size === 0} onClick={importCheckedProfiles}>
                    {t(lang, "importCheckedBtn")} ({formatNum(checkedProfiles.size, lang)})
                  </button>
                </div>
              </>
              );
            })()}

            {mismatchReport && (
              <div style={{ marginTop: 16 }}>
                <h4 style={{ marginBottom: 8 }}>{t(lang, "pkgMatchTitle")}</h4>
                <TableBox>
                  <table>
                    <thead>
                      <tr>
                        <th>{t(lang, "packageIdCol")}</th>
                        <th>{t(lang, "nameCol")}</th>
                        <th>{t(lang, "profileNameLabel")}</th>
                        <th>{t(lang, "statusCol")}</th>
                        <th>{t(lang, "actionsCol")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {mismatchReport.matched.map((m) => (
                        <tr key={m.packageId}>
                          <td><code style={{ fontSize: 11 }}>{m.packageId}</code></td>
                          <td>{m.packageName}</td>
                          <td><code>{m.profileName}</code></td>
                          <td><span className="pill green">{t(lang, "matchedPill")}</span></td>
                          <td>—</td>
                        </tr>
                      ))}
                      {mismatchReport.missingOnRouter.map((m) => (
                        <tr key={m.packageId}>
                          <td><code style={{ fontSize: 11 }}>{m.packageId}</code></td>
                          <td>{m.packageName}</td>
                          <td><code>{m.profileName}</code></td>
                          <td><span className="pill amber">{t(lang, "notMatchedPill")}</span></td>
                          <td style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                            <button
                              type="button"
                              className="sc-btn"
                              onClick={async () => {
                                await api(`/v1/merchant/routers/${syncRouterId}/create-profile`, { method: "POST", json: { packageId: m.packageId } });
                                loadProfilesForRouter(syncRouterId);
                              }}
                            >
                              {t(lang, "createOnRouterBtn")}
                            </button>
                            <select value={mapChoice[m.packageId] ?? ""} onChange={(e) => setMapChoice((prev) => ({ ...prev, [m.packageId]: e.target.value }))}>
                              <option value="">{t(lang, "selectShort")}</option>
                              {profiles.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
                            </select>
                            <button
                              type="button"
                              className="sc-btn"
                              disabled={!mapChoice[m.packageId]}
                              onClick={async () => {
                                await api(`/v1/merchant/routers/${syncRouterId}/map-package`, {
                                  method: "POST",
                                  json: { packageId: m.packageId, routerProfileName: mapChoice[m.packageId] },
                                });
                                loadProfilesForRouter(syncRouterId);
                              }}
                            >
                              {t(lang, "mapToProfileBtn")}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableBox>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Synced Packages DB ID Reference Table */}
      {allPackages.length > 0 && (
        <div className="card" style={{ marginBottom: 16 }}>
          <h3>{t(lang, "packagesSyncedTitle")}</h3>
          <TableBox style={{ marginTop: 8 }}>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "packageIdCol")}</th>
                  <th>{t(lang, "nameCol")}</th>
                  <th>MikroTik</th>
                  <th>{t(lang, "usersCol")}</th>
                  <th>{t(lang, "priceTakaLabel")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {packagesByRouter.map((p) => (
                  <tr key={p.id}>
                    <td><code style={{ fontSize: 11.5, whiteSpace: "nowrap" }}>{p.id}</code></td>
                    <td><strong>{p.name}</strong></td>
                    <td>
                      <span className={`pill ${p.routerName ? "blue" : "gray"}`}>
                        {p.routerName ?? t(lang, "noMikrotikBadge")}
                      </span>
                    </td>
                    <td><strong>{formatNum(p.totalClients ?? 0, lang)}</strong></td>
                    <td>{formatMoney(p.pricePaisa, lang)}</td>
                    <td>
                      <div style={{ display: "flex", gap: 6, flexWrap: "nowrap" }}>
                        <Link className="sc-btn" href={`/packages/?editId=${encodeURIComponent(p.id)}`}>
                          {t(lang, "editBtn")}
                        </Link>
                        <button
                          type="button"
                          className="sc-btn danger"
                          disabled={(p.totalClients ?? 0) > 0}
                          title={(p.totalClients ?? 0) > 0 ? `${t(lang, "pkgDeleteBlockedHint")} (${formatNum(p.totalClients ?? 0, lang)})` : t(lang, "deleteBtn")}
                          onClick={() => setDelPkg(p)}
                        >
                          {t(lang, "deleteBtn")}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableBox>
        </div>
      )}

      {/* Delete Package Confirmation Modal */}
      {delPkg && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(440px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "deletePkgTitle")} — {delPkg.name}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setDelPkg(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <div style={{ fontSize: 13.5, color: "var(--muted)", marginBottom: 12 }}>
              MikroTik: <strong style={{ color: "var(--ink)" }}>{delPkg.routerName ?? t(lang, "noMikrotikBadge")}</strong> · {t(lang, "usersCol")}: <strong style={{ color: "var(--ink)" }}>{formatNum(delPkg.totalClients ?? 0, lang)}</strong>
            </div>
            <p style={{ marginTop: 0, marginBottom: 14, fontSize: 13.5 }}>
              {t(lang, "deletePkgConfirmMsg")}
            </p>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button type="button" className="sc-btn" onClick={() => setDelPkg(null)}>{t(lang, "cancel")}</button>
              <button type="button" className="sc-btn danger" disabled={deletingPkg} onClick={confirmDeletePkg}>
                {deletingPkg ? t(lang, "saving") : t(lang, "deleteBtn")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* User Import Report */}
      {importReport && (
        <div className="card" style={{ marginBottom: 16 }}>
          <h3>{t(lang, "userImportReportTitle")}: {importReport.routerName}</h3>
          <p style={{ marginTop: 6 }}>
            {t(lang, "importedPendingLabel")}: <strong>{formatNum(importReport.importedCount, lang)}</strong> ·{" "}
            {t(lang, "autoHealedLabel")}: <strong>{formatNum(importReport.restoredCount, lang)}</strong> ·{" "}
            {t(lang, "trashedRemovedLabel")}: <strong>{formatNum(importReport.removedTrashedCount, lang)}</strong>
          </p>
          {importReport.skippedUnmatched.length > 0 && (
            <div style={{ marginTop: 10 }}>
              <strong>{t(lang, "unmatchedSecretsTitle")} ({formatNum(importReport.skippedUnmatched.length, lang)}):</strong>
              <ul style={{ marginTop: 4, fontSize: 13 }}>
                {importReport.skippedUnmatched.map((u, idx) => (
                  <li key={idx}><code>{u.pppoeUsername}</code> — {u.profile}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* Bulk Push Report */}
      {bulkReport && (
        <div className="card" style={{ marginBottom: 16 }}>
          <h3>{t(lang, "bulkPushReportTitle")}: {bulkReport.routerName}</h3>
          <p style={{ marginTop: 6 }}>
            {t(lang, "createdCountLabel")}: <strong>{formatNum(bulkReport.created, lang)}</strong> ·{" "}
            {t(lang, "updatedCountLabel")}: <strong>{formatNum(bulkReport.updated, lang)}</strong> ·{" "}
            {t(lang, "skippedCountLabel")}: <strong>{formatNum(bulkReport.skipped, lang)}</strong> ·{" "}
            {t(lang, "failedCountLabel")}: <strong>{formatNum(bulkReport.failed, lang)}</strong>
          </p>
          {bulkReport.skippedRows.length > 0 && (
            <div style={{ marginTop: 8, fontSize: 13 }}>
              {bulkReport.skippedRows.map((s, idx) => (
                <div key={idx} style={{ color: "var(--amber)" }}>
                  <code>{s.pppoeUsername}</code> ({s.profile}): {s.reason}
                </div>
              ))}
            </div>
          )}
          {bulkReport.failedRows.length > 0 && (
            <div style={{ marginTop: 8, fontSize: 13 }}>
              {bulkReport.failedRows.map((f, idx) => (
                <div key={idx} style={{ color: "var(--red)" }}>
                  <code>{f.pppoeUsername}</code>: {f.reason}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Auto-Heal Alerts */}
      {alerts.length > 0 && (
        <div className="card">
          <h3>{t(lang, "autoHealAlertsTitle")}</h3>
          <TableBox style={{ marginTop: 8 }}>
            <table>
              <thead>
                <tr><th>MikroTik</th><th>{t(lang, "typeCol")}</th><th>{t(lang, "statusCol")}</th><th>{t(lang, "dateCol")}</th></tr>
              </thead>
              <tbody>
                {alerts.map((a) => (
                  <tr key={a.id}>
                    <td>{a.routerName}</td>
                    <td>{localizedType(a.alertType, lang)}</td>
                    <td>{a.message}</td>
                    <td>{formatDateTime(a.createdAt, lang)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableBox>
        </div>
      )}
        </>
      )}

      {/* ───────── PART 15: SELECT CLIENTS (MIKROTIK USER SYNC) ───────── */}
      {mtTab === "selectClients" && (
        <div className="card" style={{ marginBottom: 16 }}>
          <div className="toolbar" style={{ marginBottom: 12, flexWrap: "wrap", gap: 8 }}>
            <h3 style={{ margin: 0 }}>{t(lang, "selectClientsTab")}</h3>
            <select value={scRouterId} onChange={(e) => loadSelectClients(e.target.value)}>
              <option value="">{t(lang, "selectRouterOpt")}</option>
              {routers.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name} ({r.host}) — {formatNum(r.syncedPackageCount, lang)} {t(lang, "packages")}
                </option>
              ))}
            </select>
            <input type="search"
              placeholder={t(lang, "searchShortPlaceholder")}
              value={scSearch}
              onChange={(e) => {
                setScSearch(e.target.value);
                scTable.setPage(1);
              }}
              style={{ maxWidth: 260 }}
            />
          </div>

          {scRouterId && canSync && (scData?.unmappedProfiles.length ?? 0) > 0 && (
            <div style={{ marginBottom: 14, padding: 14, border: "1px solid var(--line)", borderRadius: 10, background: "var(--surface2)" }}>
              <strong>{t(lang, "sc_needTitle")}</strong>
              <p style={{ margin: "4px 0 12px", color: "var(--muted)", fontSize: 13 }}>{t(lang, "sc_needSub")}</p>
              <div style={{ display: "grid", gap: 12 }}>
                {scData!.unmappedProfiles.map((p) => {
                  const v = scPkgValues(p);
                  const set = (patch: { name?: string; price?: string; speed?: string }) =>
                    setScPkgForm((prev) => ({ ...prev, [p.profile]: { ...prev[p.profile], ...patch } }));
                  const ok = v.name.trim() !== "" && v.price !== "" && Number(v.price) >= 0 && Number.isInteger(Number(v.speed)) && Number(v.speed) > 0;
                  return (
                    <form
                      key={p.profile}
                      onSubmit={(e) => { e.preventDefault(); if (ok) addPackageForProfile(p); }}
                      style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "end" }}
                    >
                      <div style={{ minWidth: 150, flex: "1 1 150px" }}>
                        <code>{p.profile}</code>
                        <div style={{ color: "var(--muted)", fontSize: 12.5, marginTop: 2 }}>
                          {tf(lang, "sc_users", { n: formatNum(p.userCount, lang) })}
                          {p.rateLimit ? ` · ${p.rateLimit}` : ""}
                        </div>
                      </div>
                      <label style={{ display: "grid", gap: 4, fontSize: 12.5, flex: "1 1 160px" }}>
                        {t(lang, "sc_pkgName")}
                        <input style={{ width: "100%", minWidth: 0 }} value={v.name} maxLength={80} onChange={(e) => set({ name: e.target.value })} />
                      </label>
                      <label style={{ display: "grid", gap: 4, fontSize: 12.5, flex: "0 1 110px", minWidth: 90 }}>
                        {t(lang, "priceTakaLabel")}
                        <input style={{ width: "100%", minWidth: 0 }} type="number" min={0} value={v.price} onChange={(e) => set({ price: e.target.value })} />
                      </label>
                      <label style={{ display: "grid", gap: 4, fontSize: 12.5, flex: "0 1 110px", minWidth: 90 }}>
                        {t(lang, "profileSpeedMbpsLabel")}
                        <input style={{ width: "100%", minWidth: 0 }} type="number" min={1} step={1} value={v.speed} onChange={(e) => set({ speed: e.target.value })} />
                      </label>
                      <button type="submit" className="sc-btn primary" disabled={!ok || scPkgSaving !== null}>
                        {scPkgSaving === p.profile ? t(lang, "saving") : t(lang, "sc_addPkg")}
                      </button>
                    </form>
                  );
                })}
              </div>
            </div>
          )}

          {scLoading && <p style={{ color: "var(--muted)" }}>{t(lang, "loadingText")}</p>}

          {scRouterId && !scLoading && !scData && (
            <button type="button" className="sc-btn" onClick={() => loadSelectClients(scRouterId)}>{t(lang, "sc_retry")}</button>
          )}

          {scRouterId && !scLoading && scData && (
            <>
              {/* Expire Date (Custom Calendar) + 11:59 AM + Direct Save + Move to Black List */}
              <div className="toolbar" style={{ flexWrap: "wrap", gap: 10, padding: 12, background: "var(--surface2)", borderRadius: 10 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <strong>{t(lang, "expireDate")}:</strong>
                  <button type="button" className="sc-btn" onClick={() => setScCalOpen(true)}>
                    {formatDisplayDate(scExpiresOn, lang)}
                  </button>
                  <span style={{ color: "var(--muted)", background: "var(--surface)", border: "1px solid var(--line)", padding: "4px 8px", borderRadius: 6, fontSize: 12 }}>
                    11:59 AM
                  </span>
                </div>
                {scSelected.size > scReady.length && (
                  <span style={{ color: "var(--muted)", fontSize: 13 }}>
                    {tf(lang, "sc_someNeedPkg", { n: formatNum(scSelected.size - scReady.length, lang) })}
                  </span>
                )}
                <div style={{ display: "flex", gap: 8, marginLeft: "auto" }}>
                  <button
                    type="button"
                    className="sc-btn"
                    disabled={scSaving || scSelected.size === 0}
                    onClick={moveSelectedToBlacklist}
                  >
                    {t(lang, "moveToBlacklistBtn")} ({formatNum(scSelected.size, lang)})
                  </button>
                  <button
                    type="button"
                    className="sc-btn primary"
                    disabled={scSaving || scReady.length === 0 || scTwice.size > 0}
                    onClick={saveSelectedClients}
                  >
                    {scSaving ? t(lang, "saving") : `${t(lang, "saveSelectedClientsBtn")} (${formatNum(scReady.length, lang)})`}
                  </button>
                </div>
              </div>
              <p className="hint" style={{ marginTop: 0 }}>{t(lang, "sc_idHint")}</p>
              <TableBox
                pager={scTable.pager}
                sort={scTable.sort}
                left={
                  <>
                    <span className={`pill ${scSelected.size ? "green" : "gray"}`}>{tf(lang, "sc_ticked", { n: formatNum(scSelected.size, lang) })}</span>
                    {scSelected.size > 0 && <button type="button" className="sc-btn" onClick={() => setScSelected(new Set())}>{t(lang, "clearBtn")}</button>}
                  </>
                }
              >
                <table>
                  <thead>
                    <tr>
                      <th>
                        <input
                          type="checkbox"
                          aria-label={t(lang, "sc_tickPage")}
                          title={t(lang, "sc_tickPage")}
                          checked={
                            scTable.shown.length > 0 && scTable.shown.every((r) => scSelected.has(r.pppoeUsername))
                          }
                          onChange={(e) => {
                            const next = new Set(scSelected);
                            for (const r of scTable.shown) {
                              if (e.target.checked) next.add(r.pppoeUsername);
                              else next.delete(r.pppoeUsername);
                            }
                            setScSelected(next);
                          }}
                        />
                      </th>
                      <th data-key="name">{t(lang, "pppoeUsername")}</th>
                      <th>{t(lang, "clientIdCol")}</th>
                      <th data-key="profile">{t(lang, "profileNameLabel")}</th>
                      <th data-key="package">{t(lang, "packageCol")}</th>
                      <th data-key="comment">{t(lang, "nameCol")} / {t(lang, "noteLabel")}</th>
                      <th data-key="status">{t(lang, "statusCol")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {scTable.shown.map((u) => {
                      const checked = scSelected.has(u.pppoeUsername);
                      const twice = checked && scTwice.has(scCodeOf(u.pppoeUsername).toLowerCase());
                      const rowErr = twice ? "code_duplicate" : scRowErr[u.pppoeUsername];
                      return (
                        <tr key={u.pppoeUsername}>
                          <td>
                            <input
                              type="checkbox"
                              checked={checked}
                              aria-label={u.pppoeUsername}
                              onChange={(e) => {
                                const next = new Set(scSelected);
                                if (e.target.checked) next.add(u.pppoeUsername);
                                else next.delete(u.pppoeUsername);
                                setScSelected(next);
                              }}
                            />
                          </td>
                          <td><code>{u.pppoeUsername}</code></td>
                          <td>
                            <input
                              className="cell-input"
                              value={scCodes[u.pppoeUsername] ?? ""}
                              maxLength={40}
                              disabled={!u.hasPackage || scSaving}
                              placeholder={t(lang, "sc_idAuto")}
                              aria-label={`${t(lang, "clientIdCol")} — ${u.pppoeUsername}`}
                              aria-invalid={Boolean(rowErr?.startsWith("code_"))}
                              onChange={(e) => {
                                const code = e.target.value;
                                setScCodes((prev) => ({ ...prev, [u.pppoeUsername]: code }));
                                setScRowErr(({ [u.pppoeUsername]: _, ...rest }) => rest);
                                if (code.trim() && !checked) setScSelected(new Set(scSelected).add(u.pppoeUsername));
                              }}
                            />
                            {rowErr && <div style={{ color: "var(--red)", fontSize: 12, marginTop: 3 }}>{t(lang, `sc_err_${rowErr}` as DictKey)}</div>}
                          </td>
                          <td><code>{u.profile}</code></td>
                          <td>
                            {u.packageName ? (
                              <span className="pill green">{u.packageName}</span>
                            ) : (
                              <span className="pill amber">{t(lang, "sc_needPkg")}</span>
                            )}
                          </td>
                          <td>{u.comment || "—"}</td>
                          <td>
                            <span className={`pill ${u.disabled ? "gray" : "green"}`}>
                              {formatStatusLabel(u.disabled ? "disabled" : "active", lang)}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                    {scTable.shown.length === 0 && (
                      <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>
                    )}
                  </tbody>
                </table>
              </TableBox>

            </>
          )}
        </div>
      )}

      {/* ───────── PART 7: UNKNOWN CLIENT & PUSH ───────── */}
      {mtTab === "unknownClients" && (
        <div className="card" style={{ marginBottom: 16 }}>
          <div className="toolbar" style={{ marginBottom: 12, flexWrap: "wrap", gap: 8 }}>
            <h3 style={{ margin: 0 }}>{t(lang, "unknownClientsTab")} ({formatNum(ukData.totalUnknown, lang)})</h3>
            <input type="search"
              placeholder={t(lang, "searchShortPlaceholder")}
              value={ukQ}
              onChange={(e) => { setUkQ(e.target.value); ukTable.setPage(1); }}
              style={{ maxWidth: 220 }}
            />
            <select value={ukPkgId} onChange={(e) => { setUkPkgId(e.target.value); ukTable.setPage(1); }}>
              <option value="">{t(lang, "packages")} ({t(lang, "allStatus")})</option>
              {ukData.packages.map((p) => (
                <option key={p.id} value={p.id}>{p.name} ({formatNum(p.count, lang)})</option>
              ))}
            </select>
            <select value={ukPopId} onChange={(e) => { setUkPopId(e.target.value); setUkZoneId(""); setUkAreaId(""); ukTable.setPage(1); }}>
              <option value="">POP ({t(lang, "allStatus")})</option>
              {pops.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <select value={ukZoneId} onChange={(e) => { setUkZoneId(e.target.value); setUkAreaId(""); ukTable.setPage(1); }}>
              <option value="">{t(lang, "zoneLabel")} ({t(lang, "allStatus")})</option>
              {zones.filter((z) => !ukPopId || z.popId === ukPopId).map((z) => (
                <option key={z.id} value={z.id}>{z.name}</option>
              ))}
            </select>
            <select value={ukAreaId} onChange={(e) => { setUkAreaId(e.target.value); ukTable.setPage(1); }}>
              <option value="">{t(lang, "areaLabel")} ({t(lang, "allStatus")})</option>
              {areas.filter((a) => (!ukPopId || a.popId === ukPopId) && (!ukZoneId || a.zoneId === ukZoneId)).map((a) => (
                <option key={a.id} value={a.id}>{a.name}</option>
              ))}
            </select>
            <select value={ukOwnerId} onChange={(e) => { setUkOwnerId(e.target.value); ukTable.setPage(1); }}>
              <option value="">{t(lang, "ownerLabel")} ({t(lang, "allStatus")})</option>
              <option value="merchant">{t(lang, "rs_merchant")}</option>
              {ukData.owners.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
            <div style={{ display: "flex", gap: 6, marginLeft: "auto" }}>
              {ukSelected.size > 0 && (
                <button
                  type="button"
                  className="sc-btn primary"
                  onClick={() => setPushFor({ routerId: "", clientIds: [...ukSelected] })}
                >
                  {t(lang, "bulkPushBtn")} ({formatNum(ukSelected.size, lang)})
                </button>
              )}
              <button type="button" className="sc-btn" onClick={loadUnknownClients}>{t(lang, "refreshBtn")}</button>
            </div>
          </div>

          {ukLoading && <p style={{ color: "var(--muted)" }}>{t(lang, "loadingText")}</p>}

          <TableBox pager={ukTable.pager} sort={ukTable.sort}>
            <table>
              <thead>
                <tr>
                  <th>
                    <input
                      type="checkbox"
                      aria-label={t(lang, "sc_tickPage")}
                      title={t(lang, "sc_tickPage")}
                      checked={ukTable.shown.length > 0 && ukTable.shown.every((r) => ukSelected.has(r.id))}
                      onChange={(e) => {
                        const next = new Set(ukSelected);
                        for (const r of ukTable.shown) {
                          if (e.target.checked) next.add(r.id);
                          else next.delete(r.id);
                        }
                        setUkSelected(next);
                      }}
                    />
                  </th>
                  <th data-key="code">{t(lang, "clientIdCol")}</th>
                  <th data-key="name">{t(lang, "nameCol")}</th>
                  <th data-key="login">{t(lang, "pppoeUsername")}</th>
                  <th data-key="package">{t(lang, "packageCol")}</th>
                  <th data-key="place">{t(lang, "popZoneArea")}</th>
                  <th data-key="owner">{t(lang, "ownerLabel")}</th>
                  <th>MikroTik</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {ukTable.shown.map((c) => {
                  const rowErr = ukRowErrors[c.pppoeUsername];
                  return (
                    <tr key={c.id}>
                      <td>
                        <input
                          type="checkbox"
                          checked={ukSelected.has(c.id)}
                          onChange={(e) => {
                            const next = new Set(ukSelected);
                            if (e.target.checked) next.add(c.id);
                            else next.delete(c.id);
                            setUkSelected(next);
                          }}
                        />
                      </td>
                      <td><code>{c.code}</code></td>
                      <td><strong>{c.name}</strong></td>
                      <td><code>{c.pppoeUsername}</code></td>
                      <td>{c.packageName}</td>
                      <td style={{ fontSize: 12 }}>{[c.popName, c.zoneName, c.areaName].filter(Boolean).join(" / ") || "—"}</td>
                      <td>{c.ownerName}</td>
                      <td>
                        <span className="pill amber">{t(lang, "noMikrotikBadge")}</span>
                        {rowErr && <div style={{ color: "var(--red)", fontSize: 11, marginTop: 2 }}>{t(lang, "failedLabel")}: {rowErr}</div>}
                      </td>
                      <td>
                        <button
                          type="button"
                          className="sc-btn"
                          onClick={() => setPushFor({ routerId: "", clientIds: [c.id] })}
                        >
                          {t(lang, "singlePushBtn")}
                        </button>
                      </td>
                    </tr>
                  );
                })}
                {ukTable.shown.length === 0 && (
                  <tr><td colSpan={9} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>
                )}
              </tbody>
            </table>
          </TableBox>
        </div>
      )}

      {/* ───────── PART 15: BLACK LIST TAB ───────── */}
      {mtTab === "blacklist" && (
        <div className="card" style={{ marginBottom: 16 }}>
          <div className="toolbar" style={{ marginBottom: 12, gap: 8 }}>
            <h3 style={{ margin: 0 }}>{t(lang, "blacklistTab")}</h3>
            <select value={blRouterId} onChange={(e) => loadBlacklist(e.target.value)}>
              <option value="">{t(lang, "selectRouterOpt")}</option>
              {routers.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
          </div>
          {blLoading && <p style={{ color: "var(--muted)" }}>{t(lang, "loadingText")}</p>}
          <TableBox>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "pppoeUsername")}</th>
                  <th>MikroTik</th>
                  <th>{t(lang, "noteLabel")}</th>
                  <th>{t(lang, "dateCol")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {blItems.map((b) => (
                  <tr key={b.id}>
                    <td><code>{b.pppoeUsername}</code></td>
                    <td>{b.routerName ?? "—"}</td>
                    <td>{b.reason ?? "—"}</td>
                    <td>{formatDateTime(b.createdAt, lang)}</td>
                    <td>
                      <button type="button" className="sc-btn" onClick={() => removeFromBlacklist(b.routerId, b.pppoeUsername)}>
                        {t(lang, "removeFromBlacklistBtn")}
                      </button>
                    </td>
                  </tr>
                ))}
                {blItems.length === 0 && (
                  <tr><td colSpan={5} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>
                )}
              </tbody>
            </table>
          </TableBox>
        </div>
      )}

      {/* Command Queue & Retries Tab */}
      {mtTab === "commands" && (
        <div className="card" style={{ marginBottom: 16 }}>
          <div className="toolbar" style={{ marginBottom: 10 }}>
            <h3 style={{ margin: 0 }}>{t(lang, "commandQueueTitle")} ({formatNum(commands.length, lang)})</h3>
            {canSync && (
              <button
                type="button"
                className="sc-btn primary"
                style={{ marginLeft: "auto" }}
                onClick={async () => {
                  await api("/v1/merchant/routers/commands/process", { method: "POST" });
                  const r = await api<{ items: typeof commands }>("/v1/merchant/routers/commands");
                  setCommands(r.items ?? []);
                }}
              >
                {t(lang, "lg_retryAll")}
              </button>
            )}
          </div>
          <TableBox>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "lg_job")}</th>
                  <th>{t(lang, "statusCol")}</th>
                  <th>{t(lang, "lg_tries")}</th>
                  <th>{t(lang, "noteLabel")}</th>
                  <th>{t(lang, "dateCol")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {commands.map((cm) => (
                  <tr key={cm.id}>
                    <td><code>{cm.topic}</code></td>
                    <td>
                      <span className={`pill ${cm.status === "confirmed" ? "green" : cm.status === "failed" ? "red" : "amber"}`}>
                        {cm.status}
                      </span>
                    </td>
                    <td>{formatNum(cm.attempts, lang)} / {formatNum(cm.maxAttempts, lang)}</td>
                    <td style={{ fontSize: 12, color: "var(--red)" }}>{cm.lastError ?? "—"}</td>
                    <td style={{ fontSize: 12 }}>{formatDateTime(cm.confirmedAt ?? cm.createdAt, lang)}</td>
                    <td>
                      {cm.status !== "confirmed" && canSync && (
                        <button
                          type="button"
                          className="sc-btn"
                          onClick={async () => {
                            await api(`/v1/merchant/routers/commands/${cm.id}/retry`, { method: "POST" });
                            const r = await api<{ items: typeof commands }>("/v1/merchant/routers/commands");
                            setCommands(r.items ?? []);
                          }}
                        >
                          {t(lang, "retryBtn")}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {commands.length === 0 && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </TableBox>
        </div>
      )}

      {/* Router Health & CGNAT Tunnel Modal */}
      {healthModal && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(520px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{healthModal.name} — {t(lang, "cpuRamLabel")}</h3>
              <button type="button" className="sc-btn" onClick={() => setHealthModal(null)}>×</button>
            </div>
            <div className="stats" style={{ marginBottom: 12 }}>
              <div className="stat"><div className="label">CPU</div><div className="num">{healthModal.cpuLoad != null ? `${formatNum(healthModal.cpuLoad, lang)}%` : "—"}</div></div>
              <div className="stat"><div className="label">RAM</div><div className="num">{healthModal.ramUsedPct != null ? `${formatNum(healthModal.ramUsedPct, lang)}%` : "—"}</div></div>
              <div className="stat"><div className="label">{t(lang, "wanPingLabel")}</div><div className="num">{healthModal.wanLatencyMs != null ? `${formatNum(healthModal.wanLatencyMs, lang)}ms (${formatNum(healthModal.wanLossPercent ?? 0, lang)}%)` : "—"}</div></div>
            </div>
            <div className="banner" style={{ marginBottom: 12, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span>{t(lang, "tunnelStatusLabel")}:</span>
              <span className={`pill ${healthModal.tunnelVerified && healthModal.tunnelStatus === "connected" ? "green" : "amber"}`}>
                {formatStatusLabel(healthModal.tunnelVerified ? healthModal.tunnelStatus : "unknown", lang)}
              </span>
            </div>
            <form
              className="form"
              onSubmit={async (e) => {
                e.preventDefault();
                const res = await api<{ script?: string }>(`/v1/merchant/routers/${healthModal.routerId}/connection-config`, {
                  method: "PATCH",
                  json: { connectionMode: healthModal.connectionMode, wanPingTarget: healthModal.wanPingTarget },
                });
                setHealthModal({ ...healthModal, script: res.script ?? "" });
                setMsgOk(true);
                setMsg(`${healthModal.name} ✓`);
                load();
              }}
            >
              <label>{t(lang, "cgnatTunnelLabel")}
                <select value={healthModal.connectionMode} onChange={(e) => setHealthModal({ ...healthModal, connectionMode: e.target.value as "direct" | "tunnel" })}>
                  <option value="direct">{t(lang, "directModeLabel")}</option>
                  <option value="tunnel">{t(lang, "tunnelModeLabel")}</option>
                </select>
              </label>
              <label>{t(lang, "wanPingTargetLabel")}
                <input value={healthModal.wanPingTarget} onChange={(e) => setHealthModal({ ...healthModal, wanPingTarget: e.target.value })} placeholder="1.1.1.1" />
              </label>
              {healthModal.script && (
                <pre style={{ fontSize: 11.5, background: "var(--surface2)", padding: 10, borderRadius: 8, overflowX: "auto" }}>
                  {healthModal.script}
                </pre>
              )}
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button type="button" className="sc-btn" onClick={() => setHealthModal(null)}>{t(lang, "closeBtn")}</button>
                {canManage && <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>}
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Custom Calendar Modal for Select Clients Expire Date (Part 15.4) */}
      {scCalOpen && (
        <CustomCalendarModal
          initialDate={scExpiresOn}
          lang={lang}
          title={t(lang, "expireDate")}
          onCancel={() => setScCalOpen(false)}
          onConfirm={(iso) => {
            setScExpiresOn(iso);
            setScCalOpen(false);
          }}
        />
      )}

      {/* Part 2: Add / Edit MikroTik Modal (exact field order: Name, IP, API Port, Username, Password, Sync Time) */}
      {formOpen && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(520px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>{editingId ? t(lang, "editMikrotikTitle") : t(lang, "addMikrotikBtn")}</h3>
              <button type="button" className="sc-btn" onClick={() => setFormOpen(false)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={submitRouterForm}>
              <label>{t(lang, "routerNameLabel")} *<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
              {branches.length > 0 && (
                <label>
                  {t(lang, "branchLabel")} *
                  <select required value={formBranchId} onChange={(e) => setFormBranchId(e.target.value)}>
                    {branches.map((b) => (
                      <option key={b.id} value={b.id}>{b.name}</option>
                    ))}
                  </select>
                </label>
              )}
              <label>{t(lang, "routerIpLabel")} *<input required value={host} onChange={(e) => { setHost(e.target.value); setTestedStatus("unknown"); }} /></label>
              <label>{t(lang, "apiPortLabel")} *<input required type="number" min={1} max={65535} value={apiPort} onChange={(e) => { const v = e.target.value; setApiPort(v); if (Number(v) === 8729) setUseTls(true); else if (Number(v) === 8728) setUseTls(false); setTestedStatus("unknown"); }} /></label>
              <label style={{ display: "flex", alignItems: "center", gap: 8, flexDirection: "row" }}>
                <input type="checkbox" checked={useTls} onChange={(e) => { setUseTls(e.target.checked); setTestedStatus("unknown"); }} style={{ width: "auto" }} />
                <span>{t(lang, "useTlsLabel")}</span>
              </label>
              <label>{t(lang, "routerUserLabel")} *<input required autoComplete="off" value={username} onChange={(e) => { setUsername(e.target.value); setTestedStatus("unknown"); }} /></label>
              <label>
                {t(lang, "routerPassLabel")}
                <PasswordInput
                  placeholder={editingId ? t(lang, "keepPassPlaceholder") : "••••••"}
                  value={password}
                  onChange={(e) => { setPassword(e.target.value); setTestedStatus("unknown"); }}
                />
              </label>
              <label>
                {t(lang, "syncTimeLabel")}
                <select value={syncInterval} onChange={(e) => setSyncInterval(Number(e.target.value) as 1 | 5 | 10 | 30)}>
                  <option value={1}>{t(lang, "every1Min")}</option>
                  <option value={5}>{t(lang, "every5Min")}</option>
                  <option value={10}>{t(lang, "every10Min")}</option>
                  <option value={30}>{t(lang, "every30Min")}</option>
                </select>
              </label>
              <label>
                {t(lang, "mikrotikNatIpLabel")}
                <input value={natPublicIp} onChange={(e) => setNatPublicIp(e.target.value)} placeholder="103.x.x.x" />
              </label>

              {formTestResult && (
                <div className={formTestResult.ok ? "success" : "error"}>{formTestResult.text}</div>
              )}

              <div style={{ display: "flex", gap: 8, justifyContent: "space-between", marginTop: 8 }}>
                <button
                  type="button"
                  className="sc-btn"
                  disabled={testingForm || !host.trim() || !username.trim()}
                  onClick={testFormConnection}
                >
                  {testingForm ? t(lang, "testingConnection") : t(lang, "testConnectionBtn")}
                </button>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" className="sc-btn" onClick={() => setFormOpen(false)}>{t(lang, "cancel")}</button>
                  <button type="submit" className="sc-btn primary" disabled={savingForm}>
                    {savingForm ? t(lang, "saving") : t(lang, "submitRouterBtn")}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* Delete Router Guard / Package Choice Modal (6.2) */}
      {delPreview && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(500px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "routerDeleteChoiceTitle")}: {delPreview.router.name}</h3>
              <button type="button" className="sc-btn" onClick={() => setDelPreview(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            {delPreview.clientCount > 0 ? (
              <div className="error" style={{ marginBottom: 12 }}>
                {t(lang, "routerDeleteBlockedHint")} ({formatNum(delPreview.clientCount, lang)} {t(lang, "clients")})
              </div>
            ) : delPreview.packageCount > 0 ? (
              <div className="banner" style={{ marginBottom: 12, fontSize: 13 }}>
                {t(lang, "routerDeleteChoiceHint")} ({formatNum(delPreview.packageCount, lang)} {t(lang, "packages")})
              </div>
            ) : (
              <p style={{ fontSize: 13.5 }}>{t(lang, "confirmDeleteRouter")}</p>
            )}
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
              <button type="button" className="sc-btn" onClick={() => setDelPreview(null)}>{t(lang, "cancel")}</button>
              {delPreview.clientCount === 0 && delPreview.packageCount > 0 && (
                <>
                  <button type="button" className="sc-btn" disabled={deletingRouter} onClick={() => void confirmRouterDelete("keep_unlinked")}>
                    {t(lang, "keepPackagesNoMikrotikBtn")}
                  </button>
                  <button type="button" className="sc-btn danger" disabled={deletingRouter} onClick={() => void confirmRouterDelete("delete_packages")}>
                    {t(lang, "deletePackagesTooBtn")}
                  </button>
                </>
              )}
              {delPreview.clientCount === 0 && delPreview.packageCount === 0 && (
                <button type="button" className="sc-btn danger" disabled={deletingRouter} onClick={() => void confirmRouterDelete()}>
                  {t(lang, "deleteBtn")}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </Shell>
  );
}
