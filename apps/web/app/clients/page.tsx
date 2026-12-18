"use client";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { DateInput } from "../../components/DateInput";
import { ClientStatusDot } from "../../components/ClientStatusDot";
import { RechargeModal } from "../../components/RechargeModal";
import { Shell, useAppShell } from "../../components/Shell";
import { api, apiText } from "../../lib/api";
import { formatDisplayDate, formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";

interface ClientRow {
  id: string;
  code: string;
  name: string;
  phone: string;
  pppoeUsername: string;
  status: string;
  isOnline?: boolean | null;
  duePaisa: string | number;
  advancePaisa?: number;
  billPaisa?: number;
  packageId?: string | null;
  packageName?: string | null;
  displaySpeedMbps?: number | null;
  popId?: string | null;
  popName?: string | null;
  zoneId?: string | null;
  zoneName?: string | null;
  areaId?: string | null;
  areaName?: string | null;
  branchName?: string | null;
  resellerId?: string | null;
  resellerName?: string | null;
  routerId?: string | null;
  routerName?: string | null;
  isMacUser?: boolean;
  billDay?: number | null;
  clientType?: "regular" | "free" | "vip";
  billingSystem?: "fixed_date" | "date_to_date";
  dayLeft?: number | null;
  expiresOn: string | null;
  disabledOnOlt?: boolean;
}

interface ClientsSummaryResp {
  items: ClientRow[];
  total?: number;
  totalPages?: number;
  page?: number;
  totals?: { billPaisa: number; advancePaisa: number; duePaisa: number };
  counts?: { all: number; paid: number; unpaid: number; due: number; expired: number; blocked: number; inactive: number; free: number; others?: number };
}

interface BulkPreviewResp {
  action: string;
  totalSelected: number;
  grandTotalPaisa: number;
  estimatedSmsCostPaisa: number;
  smsWalletBalancePaisa: number;
}

interface BulkRunResp {
  jobId?: string;
  succeededCount: number;
  failedCount: number;
  failures: { clientId: string; code?: string; reason: string }[];
}

const PILL: Record<string, string> = {
  active: "green",
  due: "amber",
  expired: "red",
  inactive: "gray",
  blocked: "red",
  disabled: "amber",
  left: "gray",
};
const LABEL: Record<string, string> = {
  active: "Active",
  due: "Due",
  expired: "Expired",
  inactive: "Inactive",
  blocked: "Locked",
  disabled: "Disabled",
  left: "Left",
};

function ClientsPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { me, lang } = useAppShell();
  const [q, setQ] = useState(() => searchParams.get("q") ?? "");
  const [status, setStatus] = useState(() => searchParams.get("status") ?? "");
  const openedAddRef = useRef(false);
  useEffect(() => {
    const s = searchParams.get("status");
    if (s !== null) setStatus(s);
    const qParam = searchParams.get("q");
    if (qParam !== null) {
      setQ(qParam);
      setPage(1);
    }
  }, [searchParams]);
  const [rows, setRows] = useState<ClientRow[]>([]);
  const [popFilter, setPopFilter] = useState("");
  const [zoneFilter, setZoneFilter] = useState("");
  const [areaFilter, setAreaFilter] = useState("");
  const [pkgFilter, setPkgFilter] = useState("");
  const [resellerFilter, setResellerFilter] = useState("");
  const [billDayFilter, setBillDayFilter] = useState("");
  const [onlineFilter, setOnlineFilter] = useState<"" | "online" | "offline">("");
  const [routerFilter, setRouterFilter] = useState("");
  const [oltFilter, setOltFilter] = useState("");
  const [olts, setOlts] = useState<{ id: string; name: string; routerId?: string | null }[]>([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totals, setTotals] = useState({ billPaisa: 0, advancePaisa: 0, duePaisa: 0 });
  const [counts, setCounts] = useState({ all: 0, paid: 0, unpaid: 0, due: 0, expired: 0, blocked: 0, inactive: 0, free: 0, others: 0 });
  const [filterOpen, setFilterOpen] = useState(false);
  const [revealedMap, setRevealedMap] = useState<Record<string, string>>({});
  const [csvOpen, setCsvOpen] = useState(false);
  const [csvMode, setCsvMode] = useState<"new" | "edit">("new");
  const [csvText, setCsvText] = useState("");
  const [csvUploading, setCsvUploading] = useState(false);
  const [csvResult, setCsvResult] = useState<{
    approvedCount: number;
    rejectedCount: number;
    approvedRows: { rowNumber: number; pppoeUsername: string; clientId: string; mode: string }[];
    rejectedRows: { rowNumber: number; pppoeUsername: string; reason: string }[];
    approvedCsv: string;
    rejectedCsv: string;
  } | null>(null);
  const [boxes, setBoxes] = useState<{ id: string; popId: string; areaId: string | null; name: string }[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkAction, setBulkAction] = useState("");
  const [bulkValue, setBulkValue] = useState("");
  const [bulkPreview, setBulkPreview] = useState<BulkPreviewResp | null>(null);
  const [bulkPackages, setBulkPackages] = useState<{ id: string; name: string; pricePaisa?: number }[]>([]);
  const [bulkResult, setBulkResult] = useState<BulkRunResp | null>(null);
  const [bulkRunning, setBulkRunning] = useState(false);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [menuOpenUp, setMenuOpenUp] = useState(false);
  const openMenuRef = useRef<HTMLDivElement | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  // Quick Row Recharge & Edit modals
  const [rechargeClient, setRechargeClient] = useState<ClientRow | null>(null);
  const [rechargeAmt, setRechargeAmt] = useState("");
  const [rechargeMethod, setRechargeMethod] = useState<"cash" | "bkash" | "nagad">("cash");
  const [editClient, setEditClient] = useState<ClientRow | null>(null);
  const [editName, setEditName] = useState("");
  const [editPhone, setEditPhone] = useState("");
  const [editPopId, setEditPopId] = useState("");
  const [editZoneId, setEditZoneId] = useState("");
  const [editAreaId, setEditAreaId] = useState("");

  // Less Info modal on Clients page
  const [lessOpen, setLessOpen] = useState(false);
  const [lessErr, setLessErr] = useState<string | null>(null);
  const [lessSaving, setLessSaving] = useState(false);
  const [lessUser, setLessUser] = useState("");
  const [lessPass, setLessPass] = useState("");
  const [showLessPass, setShowLessPass] = useState(false);
  const [showWizPass, setShowWizPass] = useState(false);
  const [lessName, setLessName] = useState("");
  const [lessPhone, setLessPhone] = useState("");
  const [lessPkg, setLessPkg] = useState("");
  const [lessExpire, setLessExpire] = useState("");
  const [lessCustomIdEnabled, setLessCustomIdEnabled] = useState(false);
  const [lessCustomId, setLessCustomId] = useState("");

  // 3-Step Add Wizard state
  const [wizardOpen, setWizardOpen] = useState(false);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [wizErr, setWizErr] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Options
  const [packages, setPackages] = useState<{ id: string; name: string; pricePaisa: number }[]>([]);
  const [routers, setRouters] = useState<{ id: string; name: string }[]>([]);
  const [pops, setPops] = useState<{ id: string; name: string }[]>([]);
  const [zones, setZones] = useState<{ id: string; popId: string; name: string }[]>([]);
  const [areas, setAreas] = useState<{ id: string; popId: string; zoneId: string | null; name: string }[]>([]);
  const [resellers, setResellers] = useState<{ id: string; name: string }[]>([]);

  // Step 1
  const [customIdEnabled, setCustomIdEnabled] = useState(false);
  const [customClientId, setCustomClientId] = useState("");
  const [pppoeUsername, setPppoeUsername] = useState("");
  const [pppoePassword, setPppoePassword] = useState("");
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [packageId, setPackageId] = useState("");
  const [expireDate, setExpireDate] = useState("");
  const [connectionType, setConnectionType] = useState<"pppoe" | "mac">("pppoe");
  const [macAddress, setMacAddress] = useState("");
  const [routerId, setRouterId] = useState("");
  const [checkingUser, setCheckingUser] = useState(false);
  const [dupOwner, setDupOwner] = useState<string | null>(null);

  // Step 2
  const [popId, setPopId] = useState("");
  const [zoneId, setZoneId] = useState("");
  const [areaId, setAreaId] = useState("");
  const [subArea, setSubArea] = useState("");
  const [address, setAddress] = useState("");
  const [nidNumber, setNidNumber] = useState("");
  const [photoDataUrl, setPhotoDataUrl] = useState("");
  const [nidDocBase64, setNidDocBase64] = useState("");
  const [email, setEmail] = useState("");
  const [altPhone, setAltPhone] = useState("");
  const [googleMapsLink, setGoogleMapsLink] = useState("");
  const [wizLat, setWizLat] = useState("");
  const [wizLng, setWizLng] = useState("");

  // Step 3
  const [billDay, setBillDay] = useState("");
  const [permanentDiscountTaka, setPermanentDiscountTaka] = useState("0");
  const [vipFlag, setVipFlag] = useState(false);
  const [freeFlag, setFreeFlag] = useState(false);
  const [resellerId, setResellerId] = useState("");
  const [onuVendor, setOnuVendor] = useState("");
  const [onuMac, setOnuMac] = useState("");
  const [fiberMetersUsed, setFiberMetersUsed] = useState("");
  const [notes, setNotes] = useState("");

  const reloadClients = useCallback(() => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (status) params.set("status", status);
    if (popFilter) params.set("popId", popFilter);
    if (zoneFilter) params.set("zoneId", zoneFilter);
    if (areaFilter) params.set("areaId", areaFilter);
    if (pkgFilter) params.set("packageId", pkgFilter);
    if (resellerFilter) params.set("resellerId", resellerFilter);
    if (billDayFilter) params.set("billDay", billDayFilter);
    if (onlineFilter) params.set("online", onlineFilter);
    if (routerFilter) params.set("routerId", routerFilter);
    if (oltFilter) params.set("oltId", oltFilter);
    params.set("page", String(page));
    params.set("pageSize", "25");
    api<ClientsSummaryResp>(`/v1/merchant/clients?${params}`)
      .then((r) => {
        setRows(r.items);
        setTotalPages(Math.max(1, r.totalPages ?? 1));
        if (r.totals) setTotals(r.totals);
        if (r.counts) setCounts({ ...r.counts, others: r.counts.others ?? 0 });
        setErr(null);
      })
      .catch((e: Error) => setErr(e.message === "query_too_short" ? t(lang, "searchMin3Err") : e.message));
  }, [q, status, popFilter, zoneFilter, areaFilter, pkgFilter, resellerFilter, billDayFilter, onlineFilter, routerFilter, oltFilter, page, lang]);

  const reloadRef = useRef(() => {});
  reloadRef.current = reloadClients;

  useEffect(() => {
    const timer = setTimeout(() => {
      reloadClients();
    }, 250);
    return () => clearTimeout(timer);
  }, [reloadClients]);

  useEffect(() => {
    if (!me) return;
    const isRes = me.role === "reseller" || me.role === "sub_reseller" || me.role === "retailer";
    const hasP = (p: string) => me.role === "merchant" || me.permissions.includes(p);
    if (hasP("packages.view")) {
      api<{ items: typeof packages }>("/v1/merchant/packages").then((r) => setPackages(r.items)).catch(() => {});
    }
    api<{ pops: typeof pops; zones: typeof zones; areas: typeof areas; boxes?: typeof boxes }>("/v1/merchant/hierarchy/options")
      .then((r) => { setPops(r.pops); setZones(r.zones); setAreas(r.areas); setBoxes(r.boxes ?? []); })
      .catch(() => {});
    if (!isRes && hasP("resellers.view")) {
      api<{ items: typeof resellers }>("/v1/merchant/resellers").then((r) => setResellers(r.items ?? [])).catch(() => {});
    }
    if (!isRes && hasP("mikrotik.view")) {
      api<{ items: typeof routers }>("/v1/merchant/routers").then((r) => setRouters(r.items)).catch(() => {});
    }
    if (!isRes && hasP("olt.view")) {
      api<{ items: typeof olts }>("/v1/merchant/olts").then((r) => setOlts(r.items ?? [])).catch(() => {});
    }

    if (hasP("mikrotik.view") || hasP("clients.view")) {
      // Live poll only when user has mikrotik permission
      const pollLive = () => {
        if (!hasP("mikrotik.view")) return;
        api("/v1/merchant/online/poll", { method: "POST" })
          .then(() => reloadRef.current())
          .catch(() => {});
      };
      if (hasP("mikrotik.view")) {
        pollLive();
        const timer = setInterval(pollLive, 25_000);
        return () => clearInterval(timer);
      }
    }
  }, [me]);

  useEffect(() => {
    if (!openMenuId) return;
    const onDown = (e: MouseEvent) => {
      if (openMenuRef.current && openMenuRef.current.contains(e.target as Node)) return;
      const tgt = e.target as HTMLElement | null;
      if (tgt?.closest?.("[data-action-menu-trigger]")) return;
      setOpenMenuId(null);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [openMenuId]);

  const triggerDownloadCsv = (filename: string, content: string) => {
    const blob = new Blob([content], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const downloadExportCsv = async () => {
    try {
      const qStatus = status && ["active", "expired", "due", "inactive", "blocked", "disabled", "left"].includes(status)
        ? `?status=${encodeURIComponent(status)}`
        : "";
      const csv = await apiText(`/v1/merchant/clients/bulk-csv/export${qStatus}`);
      triggerDownloadCsv(`clients-bulk-26col-${new Date().toISOString().slice(0, 10)}.csv`, csv);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const downloadTemplateCsv = async () => {
    try {
      const csv = await apiText("/v1/merchant/clients/bulk-csv/template");
      triggerDownloadCsv("clients_26col_template.csv", csv);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const downloadBtrcCsv = async () => {
    try {
      const csv = await apiText("/v1/merchant/clients/btrc-export");
      triggerDownloadCsv(`btrc-subscribers-${new Date().toISOString().slice(0, 10)}.csv`, csv);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  useEffect(() => {
    if (!wizardOpen) return;
    const uname = pppoeUsername.trim();
    if (uname.length < 2) {
      setDupOwner(null);
      return;
    }
    setCheckingUser(true);
    const timer = setTimeout(() => {
      api<{ exists: boolean; existingClient?: { name: string; code: string } }>(
        `/v1/merchant/clients/check-username?username=${encodeURIComponent(uname)}`,
      )
        .then((res) => {
          setDupOwner(res.exists && res.existingClient ? `${res.existingClient.name} (${res.existingClient.code})` : null);
        })
        .catch(() => setDupOwner(null))
        .finally(() => setCheckingUser(false));
    }, 250);
    return () => clearTimeout(timer);
  }, [pppoeUsername, wizardOpen]);

  const openLessModal = () => {
    setLessErr(null);
    setLessOpen(true);
    if (packages.length === 0) {
      api<{ items: typeof packages }>("/v1/merchant/packages")
        .then((r) => {
          setPackages(r.items);
          if (r.items[0] && !lessPkg) setLessPkg(r.items[0].id);
        })
        .catch(() => {});
    } else if (packages[0] && !lessPkg) {
      setLessPkg(packages[0].id);
    }
  };

  const isValidBdPhoneInput = (raw: string) => {
    const d = raw.replace(/[^\d]/g, "");
    return /^01\d{9}$/.test(d) || /^8801\d{9}$/.test(d);
  };

  const submitLessInfo = async (e: FormEvent) => {
    e.preventDefault();
    if (!isValidBdPhoneInput(lessPhone)) {
      setLessErr(t(lang, "invalidPhoneErr"));
      return;
    }
    setLessSaving(true);
    setLessErr(null);
    try {
      const res = await api<{ id: string }>("/v1/merchant/clients/less-info", {
        method: "POST",
        json: {
          pppoeUsername: lessUser.trim(),
          pppoePassword: lessPass,
          name: lessName.trim(),
          phone: lessPhone.trim(),
          packageId: lessPkg,
          expireDate: lessExpire,
          ...(lessCustomIdEnabled && lessCustomId.trim() ? { customClientId: lessCustomId.trim() } : {}),
        },
      });
      setLessOpen(false);
      router.push(`/clients/profile/?id=${res.id}`);
    } catch (ex) {
      setLessErr(ex instanceof Error ? ex.message : "Failed");
    } finally {
      setLessSaving(false);
    }
  };

  const openWizard = useCallback(() => {
    setStep(1);
    setWizErr(null);
    setWizLat("");
    setWizLng("");
    setWizardOpen(true);
    if (packages.length === 0) {
      api<{ items: typeof packages }>("/v1/merchant/packages").then((r) => {
        setPackages(r.items);
        if (r.items[0] && !packageId) setPackageId(r.items[0].id);
      }).catch(() => {});
      api<{ items: typeof routers }>("/v1/merchant/routers").then((r) => setRouters(r.items)).catch(() => {});
      api<{ pops: typeof pops; zones: typeof zones; areas: typeof areas }>("/v1/merchant/hierarchy/options")
        .then((r) => { setPops(r.pops); setZones(r.zones); setAreas(r.areas); })
        .catch(() => {});
      api<{ items: typeof resellers }>("/v1/merchant/resellers").then((r) => setResellers(r.items ?? [])).catch(() => {});
    }
  }, [packages.length, packageId]);

  useEffect(() => {
    if (searchParams.get("add") === "1" && !openedAddRef.current) {
      openedAddRef.current = true;
      openWizard();
    }
  }, [searchParams, openWizard]);

  const hasDirtyData = Boolean(
    pppoeUsername || pppoePassword || fullName || phone || address || email || nidNumber || notes,
  );

  const closeWizard = () => {
    if (hasDirtyData && !window.confirm(t(lang, "discardConfirm"))) return;
    setWizardOpen(false);
  };

  const nextFromStep1 = async () => {
    setWizErr(null);
    if (!pppoeUsername.trim() || pppoePassword.length < 4 || !fullName.trim() || phone.trim().length < 10 || !packageId || !expireDate) {
      setWizErr(t(lang, "requiredFieldsErr"));
      return;
    }
    if (!isValidBdPhoneInput(phone)) {
      setWizErr(t(lang, "invalidPhoneErr"));
      return;
    }
    if (connectionType === "pppoe" && routers.length > 0 && !routerId) {
      setWizErr(t(lang, "mikrotikRequiredErr"));
      return;
    }
    try {
      const check = await api<{ exists: boolean; existingClient?: { name: string; code: string } }>(
        `/v1/merchant/clients/check-username?username=${encodeURIComponent(pppoeUsername.trim())}`,
      );
      if (check.exists && check.existingClient) {
        setWizErr(`${t(lang, "dupUsernameErr")} ${check.existingClient.name} (${check.existingClient.code})`);
        return;
      }
      setStep(2);
    } catch (ex) {
      setWizErr(ex instanceof Error ? ex.message : "Validation failed");
    }
  };

  const finishWizard = async () => {
    setSubmitting(true);
    setWizErr(null);
    if (freeFlag && vipFlag) {
      setWizErr(t(lang, "vipAndFreeConflictErr"));
      setSubmitting(false);
      return;
    }
    try {
      const clientType = freeFlag ? "free" : vipFlag ? "vip" : "regular";
      const res = await api<{ id: string; livePushed?: boolean }>("/v1/merchant/clients/full", {
        method: "POST",
        json: {
          pppoeUsername: pppoeUsername.trim(),
          pppoePassword,
          name: fullName.trim(),
          phone: phone.trim(),
          packageId,
          expireDate,
          connectionType,
          macAddress: macAddress || null,
          routerId: routerId || null,
          ...(customIdEnabled && customClientId.trim() ? { customClientId: customClientId.trim() } : {}),
          popId: popId || null,
          zoneId: zoneId || null,
          areaId: areaId || null,
          subArea: subArea || null,
          address: address || null,
          nidNumber: nidNumber || null,
          photoDataUrl: photoDataUrl || null,
          nidDocBase64: nidDocBase64 || null,
          email: email || null,
          altPhone: altPhone || null,
          googleMapsLink: googleMapsLink || null,
          ...(wizLat.trim() ? { latitude: Number(wizLat) } : {}),
          ...(wizLng.trim() ? { longitude: Number(wizLng) } : {}),
          ...(billDay ? { billDay: Number(billDay) } : {}),
          permanentDiscountTaka: Number(permanentDiscountTaka || 0),
          clientType,
          resellerId: resellerId || null,
          onuVendor: onuVendor || null,
          onuMac: onuMac || null,
          ...(fiberMetersUsed ? { fiberMetersUsed: Number(fiberMetersUsed) } : {}),
          notes: notes || null,
        },
      });
      setWizardOpen(false);
      const warn = routerId && !res.livePushed ? "&routerWarn=1" : "";
      router.push(`/clients/profile/?id=${res.id}${warn}`);
    } catch (ex) {
      setWizErr(ex instanceof Error ? ex.message : "Failed to create client");
    } finally {
      setSubmitting(false);
    }
  };

  const step1Valid =
    pppoeUsername.trim().length >= 2 &&
    pppoePassword.length >= 4 &&
    fullName.trim().length >= 1 &&
    phone.trim().length >= 10 &&
    Boolean(packageId) &&
    Boolean(expireDate) &&
    (connectionType === "mac" || routers.length === 0 || Boolean(routerId)) &&
    !checkingUser &&
    !dupOwner;

  const isMerchant = me?.role === "merchant";
  const isResellerUser = me?.role === "reseller" || me?.role === "sub_reseller" || me?.role === "retailer";
  const canExportCsv = isMerchant || isResellerUser;
  const canCreate = !me || isMerchant || me.permissions.includes("clients.create");
  const filteredZones = popId ? zones.filter((z) => z.popId === popId) : [];
  const filteredAreas = zoneId ? areas.filter((a) => a.zoneId === zoneId) : [];
  const filterBarZones = popFilter ? zones.filter((z) => z.popId === popFilter) : zones;
  const filterBarAreas = zoneFilter ? areas.filter((a) => a.zoneId === zoneFilter) : popFilter ? areas.filter((a) => a.popId === popFilter) : areas;
  const editModalZones = editPopId ? zones.filter((z) => z.popId === editPopId) : [];
  const editModalAreas = editZoneId ? areas.filter((a) => a.zoneId === editZoneId) : [];

  const BULK_ACTIONS = [
    { key: "expire_update", label: t(lang, "bulkExpireUpdate") },
    { key: "bill_date_change", label: t(lang, "bulkBillDateChange") },
    { key: "bulk_recharge", label: t(lang, "bulkRecharge") },
    { key: "package_change", label: t(lang, "bulkPkgChange") },
    { key: "zone_transfer", label: t(lang, "bulkZoneTransfer") },
    { key: "pop_transfer", label: t(lang, "bulkPopTransfer") },
    { key: "area_transfer", label: t(lang, "bulkAreaTransfer") },
    { key: "box_assign", label: t(lang, "bulkBoxAssign") },
    ...(isMerchant ? [{ key: "reseller_assign", label: t(lang, "bulkResellerAssign") }] : []),
    { key: "line_enable", label: t(lang, "bulkLineEnable") },
    { key: "line_disable", label: t(lang, "bulkLineDisable") },
    { key: "make_inactive", label: t(lang, "bulkMakeInactive") },
    { key: "mikrotik_resync", label: t(lang, "bulkResync") },
    { key: "sms", label: t(lang, "bulkSms") },
    ...(canExportCsv ? [{ key: "export_csv", label: t(lang, "bulkExportCsv") }] : []),
    { key: "trash", label: t(lang, "bulkTrash") },
  ];

  const allSelected = rows.length > 0 && rows.every((r) => selectedIds.includes(r.id));
  const toggleSelectAll = () => {
    setSelectedIds(allSelected ? [] : rows.map((r) => r.id));
  };
  const toggleRow = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const runBulkPreview = async () => {
    if (!bulkAction || selectedIds.length === 0) return;
    if (bulkAction === "export_csv") {
      const chosen = rows.filter((r) => selectedIds.includes(r.id));
      const header = "Code,Name,PPPoE,Phone,Zone,Package,Bill,Advance,Due,Expire,DayLeft,Status";
      const lines = chosen.map((r) =>
        [
          r.code,
          `"${(r.name ?? "").replace(/"/g, '""')}"`,
          r.pppoeUsername,
          r.phone,
          `"${(r.zoneName ?? "").replace(/"/g, '""')}"`,
          `"${(r.packageName ?? "").replace(/"/g, '""')}"`,
          Number(r.billPaisa ?? 0) / 100,
          Number(r.advancePaisa ?? 0) / 100,
          Number(r.duePaisa ?? 0) / 100,
          r.expiresOn ?? "",
          r.dayLeft ?? "",
          r.status,
        ].join(","),
      );
      const blob = new Blob([[header, ...lines].join("\n")], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `clients-export-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      return;
    }
    try {
      setBulkValue("");
      setBulkResult(null);
      const [prev, pkgResp] = await Promise.all([
        api<BulkPreviewResp>("/v1/merchant/clients/bulk/preview", {
          method: "POST",
          json: { action: bulkAction, clientIds: selectedIds },
        }),
        bulkAction === "package_change"
          ? api<{ items: typeof bulkPackages }>(`/v1/merchant/packages?clientIds=${encodeURIComponent(selectedIds.join(","))}`)
          : Promise.resolve({ items: [] as typeof bulkPackages }),
      ]);
      if (bulkAction === "package_change") {
        setBulkPackages(pkgResp.items ?? []);
      }
      setBulkPreview(prev);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const executeBulkRun = async () => {
    if (!bulkPreview) return;
    setBulkRunning(true);
    try {
      const payload: Record<string, unknown> = { action: bulkPreview.action, clientIds: selectedIds };
      if (bulkPreview.action === "expire_update") payload.expireDate = bulkValue;
      else if (bulkPreview.action === "bill_date_change") payload.billDay = Number(bulkValue);
      else if (bulkPreview.action === "package_change") payload.packageId = bulkValue;
      else if (bulkPreview.action === "zone_transfer") payload.zoneId = bulkValue;
      else if (bulkPreview.action === "pop_transfer") payload.popId = bulkValue;
      else if (bulkPreview.action === "area_transfer") payload.areaId = bulkValue;
      else if (bulkPreview.action === "box_assign") payload.boxId = bulkValue;
      else if (bulkPreview.action === "reseller_assign") payload.resellerId = bulkValue;
      else if (bulkPreview.action === "sms") payload.templateCode = bulkValue || "payment_reminder";
      const res = await api<BulkRunResp>("/v1/merchant/clients/bulk/run", { method: "POST", json: payload });
      setBulkResult(res);
      setSelectedIds([]);
      reloadClients();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    } finally {
      setBulkRunning(false);
    }
  };

  const runRowPost = async (url: string, label: string, body?: unknown, method: "POST" | "DELETE" = "POST") => {
    try {
      await api(url, { method, ...(body !== undefined ? { json: body } : {}) });
      setActionNotice(`${label} ✓`);
      setOpenMenuId(null);
      reloadClients();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const revealInlinePassword = async (id: string) => {
    if (revealedMap[id]) {
      setRevealedMap((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      return;
    }
    try {
      const res = await api<{ password: string; hideAfterSeconds?: number }>(`/v1/merchant/clients/${id}/password:reveal`, { method: "POST" });
      setRevealedMap((prev) => ({ ...prev, [id]: res.password }));
      setTimeout(() => {
        setRevealedMap((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }, (res.hideAfterSeconds ?? 10) * 1000);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const canEditZone = me?.role === "merchant" || (me?.permissions ?? []).includes("clients.edit.zone");

  const statusTabs: { key: string; label: string; count: number }[] = [
    { key: "", label: t(lang, "allClientsTab"), count: counts.all },
    { key: "paid", label: t(lang, "paidTab"), count: counts.paid },
    { key: "unpaid", label: t(lang, "unpaidTab"), count: counts.unpaid },
    { key: "due", label: t(lang, "dueTab"), count: counts.due },
    { key: "expired", label: t(lang, "expiredTab"), count: counts.expired },
    { key: "blocked", label: t(lang, "lockedTab"), count: counts.blocked },
    { key: "inactive", label: t(lang, "inactiveTab"), count: counts.inactive },
    { key: "free", label: t(lang, "freeTab"), count: counts.free },
    { key: "others", label: t(lang, "othersStatus"), count: counts.others ?? 0 },
  ];

  return (
    <Shell>
      {/* Header + Totals + Role Audit Banner */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10, marginBottom: 6 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <h2 style={{ margin: 0 }}>{t(lang, "pppoeClientsTitle")}</h2>
          <span className="pill green">{formatNum(counts.all, lang)}</span>
        </div>
        {me?.role === "merchant" && (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="sc-btn" onClick={() => { setCsvResult(null); setCsvOpen(true); }}>{t(lang, "bulkDataImportBtn")}</button>
          </div>
        )}
      </div>

      <div style={{ display: "flex", gap: 18, flexWrap: "wrap", fontSize: 13.5, marginBottom: 12 }}>
        <span>{t(lang, "totalBillLabel")}: <strong>{formatMoney(totals.billPaisa, lang)}</strong></span>
        <span>{t(lang, "totalAdvanceLabel")}: <strong style={{ color: "var(--green-600)" }}>{formatMoney(totals.advancePaisa, lang)}</strong></span>
        <span>{t(lang, "totalDueLabel")}: <strong style={{ color: "var(--red)" }}>{formatMoney(totals.duePaisa, lang)}</strong></span>
      </div>

      {me && (
        <div className="banner" style={{ marginBottom: 12, borderColor: "var(--green-600)", display: "flex", gap: 14, flexWrap: "wrap", alignItems: "center", fontSize: 13 }}>
          <span style={{ color: "var(--green-600)", fontWeight: 600 }}>{t(lang, "loggedInAsLabel")}:</span>
          <span className="pill green">{me.name} · {me.role}</span>
          <span style={{ color: "var(--muted)" }}>{t(lang, "receivedByLabel")}: <strong>{me.name} · {me.role}</strong></span>
        </div>
      )}

      {/* Search + Filter Toggle + + Add Client */}
      <div className="toolbar" style={{ marginBottom: 10 }}>
        <input
          style={{ flex: 1, minWidth: 220 }}
          placeholder={t(lang, "globalSearchPlaceholder")}
          value={q}
          onChange={(e) => { setQ(e.target.value); setPage(1); }}
        />
        <button type="button" className="sc-btn" onClick={() => setFilterOpen((v) => !v)}>
          {t(lang, "filterBtn")}
        </button>
        {canCreate && (
          <button type="button" className="sc-btn primary" onClick={openWizard}>
            {t(lang, "addClientPlusBtn")}
          </button>
        )}
      </div>

      {filterOpen && (
        <div className="toolbar" style={{ marginBottom: 10 }}>
          <select value={popFilter} onChange={(e) => { setPopFilter(e.target.value); setZoneFilter(""); setAreaFilter(""); setPage(1); }}>
            <option value="">{t(lang, "hierAllPopOpt")}</option>
            {pops.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <select value={zoneFilter} onChange={(e) => { setZoneFilter(e.target.value); setAreaFilter(""); setPage(1); }}>
            <option value="">{t(lang, "allZoneOpt")}</option>
            {filterBarZones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
          </select>
          <select value={areaFilter} onChange={(e) => { setAreaFilter(e.target.value); setPage(1); }}>
            <option value="">{t(lang, "hierAllAreaOpt")}</option>
            {filterBarAreas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          <select value={pkgFilter} onChange={(e) => { setPkgFilter(e.target.value); setPage(1); }}>
            <option value="">{t(lang, "allPkgOpt")}</option>
            {packages.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          {isMerchant && resellers.length > 0 && (
            <select value={resellerFilter} onChange={(e) => { setResellerFilter(e.target.value); setPage(1); }}>
              <option value="">{t(lang, "allResellerOpt")}</option>
              {resellers.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
          )}
          <select value={billDayFilter} onChange={(e) => { setBillDayFilter(e.target.value); setPage(1); }}>
            <option value="">{t(lang, "billDayLabel")}: {t(lang, "allStatus")}</option>
            {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
              <option key={d} value={String(d)}>{formatNum(d, lang)}</option>
            ))}
          </select>
          <select value={onlineFilter} onChange={(e) => { setOnlineFilter(e.target.value as "" | "online" | "offline"); setPage(1); }}>
            <option value="">{t(lang, "onlineOfflineCol")}: {t(lang, "allStatus")}</option>
            <option value="online">{formatStatusLabel("online", lang)}</option>
            <option value="offline">{formatStatusLabel("offline", lang)}</option>
          </select>
          <select value={routerFilter} onChange={(e) => { setRouterFilter(e.target.value); setOltFilter(""); setPage(1); }}>
            <option value="">MikroTik: {t(lang, "allStatus")}</option>
            {routers.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
          {olts.length > 0 && (
            <select value={oltFilter} onChange={(e) => {
              const oid = e.target.value;
              setOltFilter(oid);
              const matchedOlt = olts.find((o) => o.id === oid);
              if (matchedOlt?.routerId) setRouterFilter(matchedOlt.routerId);
              setPage(1);
            }}>
              <option value="">OLT: {t(lang, "allStatus")}</option>
              {olts.filter((o) => !routerFilter || !o.routerId || o.routerId === routerFilter).map((o) => (
                <option key={o.id} value={o.id}>{o.name}</option>
              ))}
            </select>
          )}
        </div>
      )}

      {/* Status Filter Pills + Part 1 CSV Download & Upload buttons */}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 12 }}>
        {statusTabs.map((tab) => {
          const active = status === tab.key;
          return (
            <button
              key={tab.key || "all"}
              type="button"
              className={`sc-btn${active ? " primary" : ""}`}
              style={{ borderRadius: 999, padding: "5px 12px", fontSize: 12.5 }}
              onClick={() => { setStatus(tab.key); setPage(1); }}
            >
              {tab.label} ({formatNum(tab.count, lang)})
            </button>
          );
        })}
        <div style={{ display: "flex", gap: 6, marginLeft: "auto", flexWrap: "wrap" }}>
          {isMerchant && (
            <button type="button" className="sc-btn" onClick={() => router.push("/due/?tab=reports")}>
              📊 {t(lang, "clientReportFilterTab")}
            </button>
          )}
          {isMerchant && (
            <button type="button" className="sc-btn" onClick={downloadBtrcCsv}>
              ⬇ {t(lang, "btrcExportBtn")}
            </button>
          )}
          {canExportCsv && (
            <button type="button" className="sc-btn" onClick={downloadExportCsv}>
              ⬇ {t(lang, "bulkCsvDownloadBtn")}
            </button>
          )}
          {canCreate && (
            <button type="button" className="sc-btn" onClick={() => { setCsvResult(null); setCsvOpen(true); }}>
              ⬆ {t(lang, "bulkCsvUploadBtn")}
            </button>
          )}
        </div>
      </div>

      {selectedIds.length > 0 && (
        <div className="banner" style={{ marginBottom: 12, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <strong>{formatNum(selectedIds.length, lang)} {t(lang, "selectedCountLabel")}</strong>
          <select value={bulkAction} onChange={(e) => setBulkAction(e.target.value)}>
            <option value="">{t(lang, "chooseActionOpt")}</option>
            {BULK_ACTIONS.map((a) => <option key={a.key} value={a.key}>{a.label}</option>)}
          </select>
          <button type="button" className="sc-btn primary" disabled={!bulkAction} onClick={runBulkPreview}>
            {t(lang, "bulkPreviewBtn")}
          </button>
          <button type="button" className="sc-btn" onClick={() => setSelectedIds([])}>{t(lang, "cancel")}</button>
        </div>
      )}

      {actionNotice && <div className="notice" style={{ marginBottom: 12 }}>{actionNotice}</div>}
      {err && <div className="notice">{err}</div>}
      {!err && (
        <>
          <div className="table-wrap" style={{ overflow: "visible" }}>
            <table>
              <thead>
                <tr>
                  <th><input type="checkbox" checked={allSelected} onChange={toggleSelectAll} aria-label="Select all" /></th>
                  <th>{t(lang, "clients")}</th>
                  <th>PPPoE</th>
                  <th>{t(lang, "zoneCol")}</th>
                  <th>{t(lang, "clientPkgCol")}</th>
                  <th>{t(lang, "billBucketLabel")}</th>
                  <th>{t(lang, "expireDate")}</th>
                  <th>{t(lang, "dayLeftCol")}</th>
                  <th>{t(lang, "statusCol")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => {
                  const profUrl = (act: string) => `/clients/profile/?id=${c.id}&action=${act}`;
                  const dueNum = Number(c.duePaisa ?? 0);
                  const isPaid = dueNum <= 0 && c.status === "active" && c.clientType !== "free";
                  const dayColor = (c.dayLeft ?? 0) <= 0 ? "var(--red)" : (c.dayLeft ?? 0) < 10 ? "var(--amber, #d97706)" : "var(--green-600)";
                  return (
                    <tr key={c.id} style={{ cursor: "pointer" }} onClick={() => router.push(`/clients/profile/?id=${c.id}`)}>
                      <td onClick={(e) => e.stopPropagation()}>
                        <input type="checkbox" checked={selectedIds.includes(c.id)} onChange={() => toggleRow(c.id)} />
                      </td>
                      <td>
                        <div style={{ fontSize: 12, fontWeight: 700, color: "var(--red)" }}>{c.code}</div>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <ClientStatusDot online={c.isOnline} lang={lang} />
                          <strong>{c.name}</strong>
                        </div>
                        <div style={{ fontSize: 12, color: "var(--muted)" }}>{c.phone}</div>
                      </td>
                      <td onClick={(e) => e.stopPropagation()}>
                        {c.popName && <div style={{ fontSize: 11, color: "var(--muted)", marginBottom: 2 }}>{c.popName}</div>}
                        <div style={{ color: "var(--green-600)", fontWeight: 600, display: "flex", alignItems: "center", gap: 5 }} onClick={() => router.push(`/clients/profile/?id=${c.id}`)}>
                          {c.pppoeUsername}
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--muted)" }}>
                          <code>{revealedMap[c.id] ?? "••••••"}</code>
                          <button
                            type="button"
                            title={t(lang, "revealPassBtn")}
                            style={{ background: "none", border: 0, cursor: "pointer", padding: 0, fontSize: 13 }}
                            onClick={() => revealInlinePassword(c.id)}
                          >
                            👁
                          </button>
                        </div>
                        <div style={{ marginTop: 3 }}>
                          {!c.routerId && !c.isMacUser ? (
                            <span className="pill amber" style={{ fontSize: 10.5 }}>{t(lang, "noMikrotikBadge")}</span>
                          ) : c.isMacUser && !c.routerId ? (
                            <span className="pill blue" style={{ fontSize: 10.5 }}>MAC</span>
                          ) : c.routerName ? (
                            <span style={{ fontSize: 11, color: "var(--muted)" }}>{c.routerName}</span>
                          ) : null}
                        </div>
                      </td>
                      <td>
                        <div>{c.zoneName ?? "—"}</div>
                        {c.areaName && <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{c.areaName}</div>}
                      </td>
                      <td style={{ whiteSpace: "nowrap" }}>
                        <div><strong>{c.packageName ?? "—"}</strong></div>
                        {c.displaySpeedMbps ? (
                          <div style={{ fontSize: 12, color: "var(--muted)" }}>
                            {formatNum(c.displaySpeedMbps, lang)} Mbps
                          </div>
                        ) : null}
                      </td>
                      <td style={{ fontSize: 12.5, whiteSpace: "nowrap" }}>
                        <div>{t(lang, "billBucketLabel")}: <strong>{formatMoney(Number(c.billPaisa ?? 0), lang)}</strong></div>
                        <div style={{ color: Number(c.advancePaisa ?? 0) > 0 ? "var(--green-600)" : "var(--muted)" }}>
                          {t(lang, "advanceBucketLabel")}: {formatMoney(Number(c.advancePaisa ?? 0), lang)}
                        </div>
                        <div style={{ color: dueNum > 0 ? "var(--red)" : "var(--muted)" }}>
                          {t(lang, "dueCard")}: {formatMoney(dueNum, lang)}
                        </div>
                      </td>
                      <td style={{ whiteSpace: "nowrap" }}>{c.clientType === "vip" || c.clientType === "free" ? "—" : formatDisplayDate(c.expiresOn, lang)}</td>
                      <td style={{ color: dayColor, fontWeight: 700, fontSize: 15 }}>
                        {c.clientType === "vip" || c.clientType === "free" || c.dayLeft == null ? "—" : formatNum(c.dayLeft, lang)}
                      </td>
                      <td>
                        <div style={{ display: "grid", gap: 3 }}>
                          <span className={`pill ${c.clientType === "free" ? "gray" : isPaid ? "green" : c.status === "expired" ? "red" : "amber"}`}>
                            {c.clientType === "free" ? t(lang, "freeTab") : isPaid ? t(lang, "paidTab") : c.status === "expired" ? t(lang, "expiredTab") : t(lang, "dueTab")}
                          </span>
                          <span className={`pill ${PILL[c.status] ?? "gray"}`}>{formatStatusLabel(c.status, lang)}</span>
                          {c.disabledOnOlt && (
                            <span className="pill red" style={{ fontSize: 10.5 }}>
                              {t(lang, "disabledOnOltBadge")}
                            </span>
                          )}
                          <span className="pill gray" style={{ fontSize: 10.5 }}>
                            {c.billingSystem === "date_to_date" ? t(lang, "dateToDatePill") : t(lang, "monthlyFixedPill")}
                          </span>
                        </div>
                      </td>
                      <td onClick={(e) => e.stopPropagation()} style={{ position: "relative" }}>
                        <div style={{ display: "flex", gap: 4, flexWrap: "nowrap", alignItems: "center" }}>
                          {c.clientType !== "vip" && c.clientType !== "free" && (
                            <button
                              type="button"
                              className="sc-btn"
                              disabled={c.status === "blocked"}
                              title={c.status === "blocked" ? t(lang, "blockedClientNoRechargeTitle") : t(lang, "rechargeBtn")}
                              onClick={() => {
                                setRechargeClient(c);
                                setRechargeAmt(String(Math.max(0, Number(c.billPaisa ?? 0)) / 100));
                              }}
                            >💳</button>
                          )}
                          <button type="button" className="sc-btn" title={t(lang, "editBtn")} onClick={() => {
                            setEditClient(c);
                            setEditName(c.name);
                            setEditPhone(c.phone);
                            setEditPopId(c.popId ?? "");
                            setEditZoneId(c.zoneId ?? "");
                            setEditAreaId(c.areaId ?? "");
                          }}>✎</button>
                          <button type="button" className="sc-btn" title={c.status === "blocked" ? t(lang, "unlockBtn") : t(lang, "lockBtn")} onClick={() =>
                            runRowPost(`/v1/merchant/clients/${c.id}/${c.status === "blocked" ? "unlock" : "lock"}`, c.status === "blocked" ? t(lang, "unlockBtn") : t(lang, "lockBtn"))
                          }>{c.status === "blocked" ? "🔓" : "🔒"}</button>
                          <button type="button" className="sc-btn" title={c.status === "inactive" ? t(lang, "reactivateBtn") : t(lang, "inactiveBtn")} onClick={() =>
                            runRowPost(`/v1/merchant/clients/${c.id}/${c.status === "inactive" ? "reactivate" : "inactive"}`, c.status === "inactive" ? t(lang, "reactivateBtn") : t(lang, "inactiveBtn"))
                          }>{c.status === "inactive" ? "▶" : "⏸"}</button>
                          <button type="button" className="sc-btn" title={t(lang, "ticketBtn")} onClick={() => router.push(`/tickets/?clientId=${c.id}&clientName=${encodeURIComponent(c.name)}&pppoe=${encodeURIComponent(c.pppoeUsername)}`)}>🎫</button>
                          <button
                            type="button"
                            className="sc-btn"
                            data-action-menu-trigger="true"
                            onClick={(e) => {
                              if (openMenuId === c.id) {
                                setOpenMenuId(null);
                              } else {
                                const rect = e.currentTarget.getBoundingClientRect();
                                setMenuOpenUp(rect.bottom > window.innerHeight - 360);
                                setOpenMenuId(c.id);
                              }
                            }}
                          >
                            ⋮
                          </button>
                        </div>
                        {openMenuId === c.id && (
                          <div
                            ref={openMenuRef}
                            className={`action-menu-dropdown ${menuOpenUp ? "open-up" : "open-down"}`}
                            style={{ display: "grid", gap: 4, padding: 10 }}
                          >
                            <div style={{ fontSize: 11, fontWeight: 700, color: "var(--muted)", marginTop: 2 }}>{t(lang, "groupMoney")}</div>
                            {c.clientType !== "vip" && c.clientType !== "free" && (
                              <button
                                type="button"
                                className="sc-btn"
                                disabled={c.status === "blocked"}
                                title={c.status === "blocked" ? t(lang, "blockedClientNoRechargeTitle") : undefined}
                                onClick={() => { setOpenMenuId(null); setRechargeClient(c); setRechargeAmt(String(Math.max(0, Number(c.billPaisa ?? 0)) / 100)); }}
                              >{t(lang, "rechargeBtn")}</button>
                            )}
                            <button type="button" className="sc-btn" onClick={() => router.push(profUrl("due"))}>{t(lang, "duePromiseTitle")}</button>
                            <button type="button" className="sc-btn" onClick={() => router.push(profUrl("advance"))}>{t(lang, "advanceApplyTitle")}</button>
                            <button type="button" className="sc-btn" onClick={() => router.push(profUrl("discount"))}>{t(lang, "discountTitle")}</button>
                            <button type="button" className="sc-btn" onClick={() => router.push(profUrl("payments"))}>{t(lang, "paymentHistoryTitle")}</button>

                            <div style={{ fontSize: 11, fontWeight: 700, color: "var(--muted)", marginTop: 6 }}>{t(lang, "groupLine")}</div>
                            <button type="button" className="sc-btn" onClick={() => runRowPost(`/v1/merchant/clients/${c.id}/line`, t(lang, "lineOnBtn"), { enabled: true })}>{t(lang, "lineOnBtn")}</button>
                            <button type="button" className="sc-btn" onClick={() => runRowPost(`/v1/merchant/clients/${c.id}/line`, t(lang, "lineOffBtn"), { enabled: false })}>{t(lang, "lineOffBtn")}</button>
                            <button type="button" className="sc-btn" onClick={() => runRowPost(`/v1/merchant/clients/${c.id}/${c.status === "blocked" ? "unlock" : "lock"}`, c.status === "blocked" ? t(lang, "unlockBtn") : t(lang, "lockBtn"))}>{c.status === "blocked" ? t(lang, "unlockBtn") : t(lang, "lockBtn")}</button>
                            <button type="button" className="sc-btn" onClick={() => runRowPost(`/v1/merchant/clients/${c.id}/${c.status === "inactive" ? "reactivate" : "inactive"}`, c.status === "inactive" ? t(lang, "reactivateBtn") : t(lang, "inactiveBtn"))}>{c.status === "inactive" ? t(lang, "reactivateBtn") : t(lang, "inactiveBtn")}</button>
                            <button type="button" className="sc-btn" onClick={() => router.push(profUrl("extend"))}>{t(lang, "extendExpireBtn")}</button>
                            <button type="button" className="sc-btn" onClick={() => router.push(profUrl("package"))}>{t(lang, "packageChangeBtn")}</button>
                            <button type="button" className="sc-btn" onClick={() => runRowPost("/v1/merchant/online/session-clear", t(lang, "sessionClearBtn"), { clientId: c.id })}>{t(lang, "sessionClearBtn")}</button>
                            <button type="button" className="sc-btn" onClick={() => runRowPost(`/v1/merchant/clients/${c.id}/push-secret`, t(lang, "mikrotikResyncBtn"))}>{t(lang, "mikrotikResyncBtn")}</button>

                            <div style={{ fontSize: 11, fontWeight: 700, color: "var(--muted)", marginTop: 6 }}>{t(lang, "groupProfile")}</div>
                            <button type="button" className="sc-btn" onClick={() => router.push(`/clients/profile/?id=${c.id}`)}>{t(lang, "viewProfileBtn")}</button>
                            <button type="button" className="sc-btn" onClick={() => {
                              setOpenMenuId(null);
                              setEditClient(c);
                              setEditName(c.name);
                              setEditPhone(c.phone);
                              setEditPopId(c.popId ?? "");
                              setEditZoneId(c.zoneId ?? "");
                              setEditAreaId(c.areaId ?? "");
                            }}>{t(lang, "editBtn")}</button>
                            <button type="button" className="sc-btn" onClick={() => router.push(profUrl("password"))}>{t(lang, "pppoePassBtn")}</button>
                            <button type="button" className="sc-btn" onClick={() => router.push(profUrl("cycle"))}>{t(lang, "billCycleBtn")}</button>
                            <button type="button" className="sc-btn" onClick={() => router.push(profUrl("transfer"))}>{t(lang, "transferTitle")}</button>
                            <button type="button" className="sc-btn" onClick={() => router.push(profUrl("location"))}>{t(lang, "editLocationBtn")}</button>
                            <button type="button" className="sc-btn" style={{ color: "var(--red)" }} onClick={() => {
                              if (window.confirm(t(lang, "confirmTrashMsg"))) runRowPost(`/v1/merchant/clients/${c.id}`, t(lang, "trashBtn"), undefined, "DELETE");
                            }}>{t(lang, "trashBtn")}</button>

                            <div style={{ fontSize: 11, fontWeight: 700, color: "var(--muted)", marginTop: 6 }}>{t(lang, "groupOther")}</div>
                            <button type="button" className="sc-btn" onClick={() => router.push(`/tickets/?clientId=${c.id}&clientName=${encodeURIComponent(c.name)}&pppoe=${encodeURIComponent(c.pppoeUsername)}`)}>{t(lang, "ticketBtn")}</button>
                            <button type="button" className="sc-btn" onClick={() => router.push(profUrl("sms"))}>{t(lang, "sendSmsTitle")}</button>
                            <button type="button" className="sc-btn" onClick={() => router.push(profUrl("ip"))}>{t(lang, "ipLogBtn")}</button>
                            <button type="button" className="sc-btn" onClick={() => router.push(profUrl("activity"))}>{t(lang, "activityLogBtn")}</button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {rows.length === 0 && <tr><td colSpan={10} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </div>
          {totalPages > 1 && (
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", alignItems: "center", marginTop: 12 }}>
              <button type="button" className="sc-btn" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>{t(lang, "prevPage")}</button>
              <span style={{ fontSize: 13 }}>{t(lang, "pageLabel")} {formatNum(page, lang)} / {formatNum(totalPages, lang)}</span>
              <button type="button" className="sc-btn" disabled={page >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>{t(lang, "nextPage")}</button>
            </div>
          )}
        </>
      )}

      {bulkPreview && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{bulkResult ? t(lang, "bulkSummaryTitle") : t(lang, "bulkPreviewBtn")}</h3>
              <button type="button" className="sc-btn" onClick={() => { setBulkPreview(null); setBulkResult(null); }} aria-label={t(lang, "cancel")}>×</button>
            </div>
            {!bulkResult ? (
              <div className="form" style={{ marginTop: 10 }}>
                <p><strong>{formatNum(bulkPreview.totalSelected, lang)}</strong> {t(lang, "selectedCountLabel")}</p>
                {bulkPreview.action === "bulk_recharge" && (
                  <p>{t(lang, "bulkGrandTotalLabel")}: <strong>{formatMoney(bulkPreview.grandTotalPaisa, lang)}</strong></p>
                )}
                {bulkPreview.action === "sms" && (
                  <p>{t(lang, "smsEstCostLabel")}: <strong>{formatMoney(bulkPreview.estimatedSmsCostPaisa, lang)}</strong> · {t(lang, "smsWalletLabel")}: <strong>{formatMoney(bulkPreview.smsWalletBalancePaisa, lang)}</strong></p>
                )}
                {bulkPreview.action === "expire_update" && (
                  <label>{t(lang, "expireDate")}<DateInput value={bulkValue} onChange={setBulkValue} /></label>
                )}
                {bulkPreview.action === "bill_date_change" && (
                  <label>{t(lang, "dayOfMonthLabel")}<input type="number" min={1} max={28} value={bulkValue} onChange={(e) => setBulkValue(e.target.value)} /></label>
                )}
                {bulkPreview.action === "package_change" && (
                  <>
                    <label>{t(lang, "packageLabel")}
                      <select value={bulkValue} onChange={(e) => setBulkValue(e.target.value)}>
                        <option value="">{t(lang, "selectShort")}</option>
                        {bulkPackages.map((p) => <option key={p.id} value={p.id}>{p.name}{p.pricePaisa != null ? ` (${formatMoney(p.pricePaisa, lang)})` : ""}</option>)}
                      </select>
                    </label>
                    {bulkPackages.length === 0 && (
                      <div style={{ fontSize: 12.5, color: "var(--amber)" }}>{t(lang, "bulkNoCommonPackagesMsg")}</div>
                    )}
                  </>
                )}
                {bulkPreview.action === "zone_transfer" && (
                  <label>{t(lang, "zoneLabel")}
                    <select value={bulkValue} onChange={(e) => setBulkValue(e.target.value)}>
                      <option value="">{t(lang, "selectShort")}</option>
                      {zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
                    </select>
                  </label>
                )}
                {bulkPreview.action === "pop_transfer" && (
                  <label>{t(lang, "popLabel")}
                    <select value={bulkValue} onChange={(e) => setBulkValue(e.target.value)}>
                      <option value="">{t(lang, "selectShort")}</option>
                      {pops.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                  </label>
                )}
                {bulkPreview.action === "area_transfer" && (
                  <label>{t(lang, "areaLabel")}
                    <select value={bulkValue} onChange={(e) => setBulkValue(e.target.value)}>
                      <option value="">{t(lang, "selectShort")}</option>
                      {areas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select>
                  </label>
                )}
                {bulkPreview.action === "box_assign" && (
                  <label>{t(lang, "bulkBoxAssign")}
                    <select value={bulkValue} onChange={(e) => setBulkValue(e.target.value)}>
                      <option value="">{t(lang, "selectBoxOpt")}</option>
                      {boxes.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                    </select>
                  </label>
                )}
                {bulkPreview.action === "reseller_assign" && (
                  <label>{t(lang, "resellerLabel")}
                    <select value={bulkValue} onChange={(e) => setBulkValue(e.target.value)}>
                      <option value="">{t(lang, "selectShort")}</option>
                      {resellers.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                    </select>
                  </label>
                )}
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 12 }}>
                  <button type="button" className="sc-btn" onClick={() => setBulkPreview(null)}>{t(lang, "cancel")}</button>
                  <button type="button" className="sc-btn primary" disabled={bulkRunning} onClick={executeBulkRun}>
                    {bulkRunning ? t(lang, "saving") : t(lang, "confirmActionBtn")}
                  </button>
                </div>
              </div>
            ) : (
              <div style={{ marginTop: 10 }}>
                <p>{t(lang, "succeededLabel")}: <strong>{formatNum(bulkResult.succeededCount, lang)}</strong> · {t(lang, "failedCountLabel")}: <strong>{formatNum(bulkResult.failedCount, lang)}</strong></p>
                {bulkResult.failures.length > 0 && (
                  <div style={{ maxHeight: 160, overflow: "auto", marginTop: 8, fontSize: 12.5 }}>
                    {bulkResult.failures.map((f, idx) => (
                      <div key={idx} style={{ color: "var(--red)" }}>{f.code ?? f.clientId}: {f.reason}</div>
                    ))}
                  </div>
                )}
                <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 12 }}>
                  <button type="button" className="sc-btn primary" onClick={() => { setBulkPreview(null); setBulkResult(null); }}>{t(lang, "closeBtn")}</button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {rechargeClient && (
        <RechargeModal
          client={{
            id: rechargeClient.id,
            name: rechargeClient.name,
            pppoeUsername: rechargeClient.pppoeUsername,
            isOnline: rechargeClient.isOnline,
            monthlyBillPaisa: Number(rechargeClient.billPaisa ?? 0),
            duePaisa: Number(rechargeClient.duePaisa ?? 0),
            advancePaisa: Number(rechargeClient.advancePaisa ?? 0),
            expiresOn: rechargeClient.expiresOn,
          }}
          lang={lang}
          receivedByName={me?.name ?? "Staff"}
          partialDueCapPaisa={me?.partialDueCapPaisa ?? 20000}
          onClose={() => setRechargeClient(null)}
          onSuccess={() => {
            setActionNotice(`${rechargeClient.name}: ${t(lang, "rechargeBtn")} ✓`);
            reloadClients();
          }}
        />
      )}

      {editClient && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "editClientTitle")}: {editClient.code}</h3>
              <button type="button" className="sc-btn" onClick={() => setEditClient(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              try {
                await api(`/v1/merchant/clients/${editClient.id}`, {
                  method: "PATCH",
                  json: {
                    name: editName,
                    phone: editPhone,
                    ...(canEditZone ? {
                      popId: editPopId || null,
                      zoneId: editZoneId || null,
                      areaId: editAreaId || null,
                    } : {}),
                  },
                });
                setActionNotice(`${editName}: ✓`);
                setEditClient(null);
                reloadClients();
              } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
            }}>
              <label>{t(lang, "fullName")}<input required value={editName} onChange={(e) => setEditName(e.target.value)} /></label>
              <label>{t(lang, "phone")}<input required value={editPhone} onChange={(e) => setEditPhone(e.target.value)} /></label>
              <label>{t(lang, "popLabel")}
                <select value={editPopId} disabled={!canEditZone} onChange={(e) => { setEditPopId(e.target.value); setEditZoneId(""); setEditAreaId(""); }}>
                  <option value="">—</option>
                  {pops.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
              <label>{t(lang, "zoneLabel")}
                <select value={editZoneId} disabled={!canEditZone || !editPopId} onChange={(e) => { setEditZoneId(e.target.value); setEditAreaId(""); }}>
                  <option value="">—</option>
                  {editModalZones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
                </select>
              </label>
              <label>{t(lang, "areaLabel")}
                <select value={editAreaId} disabled={!canEditZone || !editZoneId} onChange={(e) => setEditAreaId(e.target.value)}>
                  <option value="">—</option>
                  {editModalAreas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </label>
              {!canEditZone && <div style={{ fontSize: 12, color: "var(--muted)" }}>{t(lang, "noPermDisabledMsg")}</div>}
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setEditClient(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Part 1: 26-Column Bulk CSV Upload & Results Modal */}
      {csvOpen && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(760px, 96vw)", maxHeight: "90vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "bulkCsvUploadBtn")} (26-Column CSV)</h3>
              <button type="button" className="sc-btn" onClick={() => setCsvOpen(false)} aria-label={t(lang, "cancel")}>×</button>
            </div>

            <div className="toolbar" style={{ marginBottom: 10, flexWrap: "wrap", gap: 8 }}>
              <button type="button" className={`sc-btn ${csvMode === "new" ? "primary" : ""}`} onClick={() => setCsvMode("new")}>
                {t(lang, "csvModeNew")}
              </button>
              <button type="button" className={`sc-btn ${csvMode === "edit" ? "primary" : ""}`} onClick={() => setCsvMode("edit")}>
                {t(lang, "csvModeEdit")}
              </button>
              <button type="button" className="sc-btn" style={{ marginLeft: "auto" }} onClick={downloadTemplateCsv}>
                ⬇ {t(lang, "downloadTemplateCsvBtn")}
              </button>
              <button type="button" className="sc-btn" onClick={downloadExportCsv}>
                ⬇ {t(lang, "bulkCsvDownloadBtn")}
              </button>
            </div>

            <label style={{ display: "grid", gap: 6, marginBottom: 8 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>Upload .csv file (26 columns, DB IDs)</span>
              <input
                type="file"
                accept=".csv,text/csv"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  const reader = new FileReader();
                  reader.onload = () => setCsvText(String(reader.result ?? ""));
                  reader.readAsText(file, "utf-8");
                }}
              />
            </label>

            <textarea
              rows={6}
              style={{ width: "100%", fontFamily: "monospace", fontSize: 12 }}
              value={csvText}
              onChange={(e) => setCsvText(e.target.value)}
              placeholder="Client ID,PPPoE Username*,PPPoE Password*,Package ID*,Expire Date*,Billing Cycle Date*,POP ID*,..."
            />

            {csvResult && (
              <div style={{ marginTop: 12, display: "grid", gap: 10 }}>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  <span className="pill green">{t(lang, "approvedDataTitle")}: {formatNum(csvResult.approvedCount, lang)}</span>
                  <span className="pill red">{t(lang, "rejectedDataTitle")}: {formatNum(csvResult.rejectedCount, lang)}</span>
                  {csvResult.approvedCount > 0 && (
                    <button type="button" className="sc-btn" onClick={() => triggerDownloadCsv("clients_approved.csv", csvResult.approvedCsv)}>
                      ⬇ {t(lang, "downloadApprovedCsvBtn")}
                    </button>
                  )}
                  {csvResult.rejectedCount > 0 && (
                    <button type="button" className="sc-btn danger" onClick={() => triggerDownloadCsv("clients_rejected.csv", csvResult.rejectedCsv)}>
                      ⬇ {t(lang, "downloadRejectedCsvBtn")}
                    </button>
                  )}
                </div>

                {csvResult.rejectedRows.length > 0 && (
                  <div className="table-wrap" style={{ maxHeight: 180, overflow: "auto" }}>
                    <table>
                      <thead>
                        <tr><th>#</th><th>PPPoE</th><th>{t(lang, "rejectedDataTitle")}</th></tr>
                      </thead>
                      <tbody>
                        {csvResult.rejectedRows.slice(0, 50).map((r) => (
                          <tr key={`${r.rowNumber}-${r.pppoeUsername}`}>
                            <td>{formatNum(r.rowNumber, lang)}</td>
                            <td><code>{r.pppoeUsername || "—"}</code></td>
                            <td style={{ color: "var(--red)" }}>{r.reason}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 12 }}>
              <button type="button" className="sc-btn" onClick={() => setCsvOpen(false)}>{t(lang, "cancel")}</button>
              <button
                type="button"
                className="sc-btn primary"
                disabled={csvUploading || !csvText.trim()}
                onClick={async () => {
                  setCsvUploading(true);
                  setErr(null);
                  try {
                    const res = await api<NonNullable<typeof csvResult>>("/v1/merchant/clients/bulk-csv/upload", {
                      method: "POST",
                      json: { mode: csvMode, csvText },
                    });
                    setCsvResult(res);
                    reloadClients();
                  } catch (ex) {
                    setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
                  } finally {
                    setCsvUploading(false);
                  }
                }}
              >
                {csvUploading ? t(lang, "saving") : t(lang, "bulkCsvUploadBtn")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Less Info Quick-Add Modal */}
      {lessOpen && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "lessInfoTitle")}</h3>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <button type="button" className="sc-btn" onClick={() => { setLessOpen(false); openWizard(); }}>{t(lang, "wizardTitle")}</button>
                <button type="button" className="sc-btn" onClick={() => setLessOpen(false)} aria-label={t(lang, "cancel")}>×</button>
              </div>
            </div>
            {lessErr && <div className="error" style={{ marginBottom: 10 }}>{lessErr}</div>}
            <form className="form" onSubmit={submitLessInfo}>
              <label style={{ display: "flex", alignItems: "center", gap: 8, flexDirection: "row" }}>
                <input type="checkbox" checked={lessCustomIdEnabled} onChange={(e) => setLessCustomIdEnabled(e.target.checked)} style={{ width: "auto" }} />
                <span>{t(lang, "customClientIdLabel")}</span>
              </label>
              {lessCustomIdEnabled && (
                <label>{t(lang, "customClientIdLabel")} *<input required value={lessCustomId} onChange={(e) => setLessCustomId(e.target.value)} /></label>
              )}
              <label>{t(lang, "pppoeUsername")} ★<input required autoComplete="off" value={lessUser} onChange={(e) => setLessUser(e.target.value)} /></label>
              <label>{t(lang, "pppoePassword")} ★
                <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                  <input required type={showLessPass ? "text" : "password"} autoComplete="new-password" value={lessPass} onChange={(e) => setLessPass(e.target.value)} style={{ width: "100%", paddingRight: 36 }} />
                  <button type="button" aria-label={showLessPass ? "Hide" : "Show"} onClick={() => setShowLessPass((v) => !v)} style={{ position: "absolute", right: 8, background: "transparent", border: 0, cursor: "pointer", padding: 2, fontSize: 15, color: "var(--muted)" }}>{showLessPass ? "🙈" : "👁"}</button>
                </div>
              </label>
              <label>{t(lang, "fullName")} ★<input required value={lessName} onChange={(e) => setLessName(e.target.value)} /></label>
              <label>{t(lang, "phone")} ★<input required value={lessPhone} onChange={(e) => setLessPhone(e.target.value)} placeholder="+88017..." /></label>
              <label>{t(lang, "packageLabel")} ★
                <select required value={lessPkg} onChange={(e) => setLessPkg(e.target.value)}>
                  {packages.map((p) => <option key={p.id} value={p.id}>{p.name} ({formatMoney(p.pricePaisa, lang)})</option>)}
                </select>
              </label>
              <label>{t(lang, "expireDate")} ★<DateInput required value={lessExpire} onChange={setLessExpire} /></label>
              <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 6 }}>
                <button type="button" className="sc-btn" onClick={() => setLessOpen(false)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary" disabled={lessSaving}>{lessSaving ? t(lang, "saving") : t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 3-Step Client Add Wizard */}
      {wizardOpen && (
        <div className="modal-backdrop">
          <div
            className="modal-card"
            style={{ width: "min(640px, 96vw)", maxHeight: "90vh", overflowY: "auto" }}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.target as HTMLElement)?.tagName !== "TEXTAREA") {
                e.preventDefault();
              }
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <h3 style={{ fontSize: 19 }}>{t(lang, "wizardTitle")}</h3>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <button type="button" className="sc-btn" style={{ fontSize: 12 }} onClick={() => { setWizardOpen(false); openLessModal(); }}>{t(lang, "addLessInfoBtn")}</button>
                <button type="button" onClick={closeWizard} title={t(lang, "cancel")} style={{ background: "none", border: 0, fontSize: 22, cursor: "pointer", color: "var(--muted)", lineHeight: 1 }}>
                  &times;
                </button>
              </div>
            </div>

            {/* Step Indicator */}
            <div className="wiz-steps">
              {[
                { n: 1 as const, label: t(lang, "step1Title") },
                { n: 2 as const, label: t(lang, "step2Title") },
                { n: 3 as const, label: t(lang, "step3Title") },
              ].map((s) => (
                <div
                  key={s.n}
                  className={`wiz-step-tab ${step === s.n ? "on" : step > s.n ? "done" : ""}`}
                >
                  {s.label}
                </div>
              ))}
            </div>

            {wizErr && <div className="error" style={{ marginBottom: 12 }}>{wizErr}</div>}

            {step === 1 && (
              <div className="wiz-grid" style={{ paddingTop: 6 }}>
                <label className="wiz-field">
                  <span>{t(lang, "pppoeUsername")} <span className="wiz-star">*</span></span>
                  <input value={pppoeUsername} autoComplete="off" onChange={(e) => setPppoeUsername(e.target.value)} />
                  {dupOwner && (
                    <span style={{ color: "var(--red)", fontSize: 12, fontWeight: 500 }}>
                      {t(lang, "dupUsernameErr")} <b>{dupOwner}</b>
                    </span>
                  )}
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "pppoePassword")} <span className="wiz-star">*</span></span>
                  <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                    <input type={showWizPass ? "text" : "password"} value={pppoePassword} autoComplete="new-password" onChange={(e) => setPppoePassword(e.target.value)} style={{ width: "100%", paddingRight: 36 }} />
                    <button type="button" aria-label={showWizPass ? "Hide" : "Show"} onClick={() => setShowWizPass((v) => !v)} style={{ position: "absolute", right: 8, background: "transparent", border: 0, cursor: "pointer", padding: 2, fontSize: 15, color: "var(--muted)" }}>{showWizPass ? "🙈" : "👁"}</button>
                  </div>
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "fullName")} <span className="wiz-star">*</span></span>
                  <input value={fullName} onChange={(e) => setFullName(e.target.value)} />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "phone")} <span className="wiz-star">*</span></span>
                  <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="01XXXXXXXXX" />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "packageLabel")} <span className="wiz-star">*</span></span>
                  <select value={packageId} onChange={(e) => setPackageId(e.target.value)}>
                    <option value="">—</option>
                    {packages.map((p) => <option key={p.id} value={p.id}>{p.name} — {formatMoney(p.pricePaisa, lang)}</option>)}
                  </select>
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "expireDate")} <span className="wiz-star">*</span></span>
                  <DateInput value={expireDate} onChange={setExpireDate} />
                </label>
                <div className="wiz-field">
                  <span>{t(lang, "connType")}</span>
                  <div className="wiz-radio-row">
                    <label>
                      <input type="radio" name="wiz_conntype" checked={connectionType === "pppoe"} onChange={() => setConnectionType("pppoe")} />
                      PPPoE
                    </label>
                    <label>
                      <input type="radio" name="wiz_conntype" checked={connectionType === "mac"} onChange={() => { setConnectionType("mac"); setRouterId(""); setMacAddress(""); }} />
                      MAC
                    </label>
                  </div>
                </div>
                {connectionType === "pppoe" && (
                  <label className="wiz-field">
                    <span>{t(lang, "mikrotikRouter")} <span className="wiz-star">*</span></span>
                    <select value={routerId} onChange={(e) => setRouterId(e.target.value)}>
                      <option value="">{t(lang, "selectShort")}</option>
                      {routers.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                    </select>
                  </label>
                )}
                <div className="wiz-field">
                  <label style={{ display: "flex", alignItems: "center", gap: 8, flexDirection: "row" }}>
                    <input type="checkbox" checked={customIdEnabled} onChange={(e) => setCustomIdEnabled(e.target.checked)} style={{ width: "auto" }} />
                    <span>{t(lang, "customClientIdLabel")}</span>
                  </label>
                  {customIdEnabled && (
                    <input value={customClientId} onChange={(e) => setCustomClientId(e.target.value)} placeholder="e.g. VIP-101" />
                  )}
                </div>
              </div>
            )}

            {step === 2 && (
              <div className="wiz-grid" style={{ paddingTop: 6 }}>
                <label className="wiz-field">
                  <span>{t(lang, "popLabel")}</span>
                  <select value={popId} onChange={(e) => { setPopId(e.target.value); setZoneId(""); setAreaId(""); }}>
                    <option value="">—</option>
                    {pops.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "zoneLabel")}</span>
                  <select value={zoneId} onChange={(e) => { setZoneId(e.target.value); setAreaId(""); }}>
                    <option value="">—</option>
                    {filteredZones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
                  </select>
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "areaLabel")}</span>
                  <select value={areaId} onChange={(e) => setAreaId(e.target.value)}>
                    <option value="">—</option>
                    {filteredAreas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "subAreaLabel")}</span>
                  <input value={subArea} onChange={(e) => setSubArea(e.target.value)} />
                </label>
                <label className="wiz-field full">
                  <span>{t(lang, "addressLabel")}</span>
                  <input value={address} onChange={(e) => setAddress(e.target.value)} />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "nidNumberLabel")}</span>
                  <input value={nidNumber} onChange={(e) => setNidNumber(e.target.value)} />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "emailLabel")}</span>
                  <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "photoUploadLabel")}</span>
                  <input type="file" accept="image/*" onChange={(e) => {
                    const f = e.target.files?.[0]; if (!f) return;
                    const r = new FileReader(); r.onload = () => setPhotoDataUrl(String(r.result ?? "")); r.readAsDataURL(f);
                  }} />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "nidDocLabel")}</span>
                  <input type="file" accept="image/*,.pdf" onChange={(e) => {
                    const f = e.target.files?.[0]; if (!f) return;
                    const r = new FileReader(); r.onload = () => setNidDocBase64(String(r.result ?? "")); r.readAsDataURL(f);
                  }} />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "altPhoneLabel")}</span>
                  <input value={altPhone} onChange={(e) => setAltPhone(e.target.value)} />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "mapsLinkLabel")}</span>
                  <input value={googleMapsLink} onChange={(e) => setGoogleMapsLink(e.target.value)} placeholder="https://www.google.com/maps?q=24.37,88.60" />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "latitudeLabel")}</span>
                  <input type="number" step="0.000001" value={wizLat} onChange={(e) => setWizLat(e.target.value)} placeholder="e.g. 24.3745" />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "longitudeLabel")}</span>
                  <input type="number" step="0.000001" value={wizLng} onChange={(e) => setWizLng(e.target.value)} placeholder="e.g. 88.6042" />
                </label>
              </div>
            )}

            {step === 3 && (
              <div className="wiz-grid" style={{ paddingTop: 6 }}>
                <label className="wiz-field">
                  <span>{t(lang, "billDayLabel")}</span>
                  <input type="number" min={1} max={31} placeholder="1–31" value={billDay} onChange={(e) => setBillDay(e.target.value)} />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "permDiscountLabel")}</span>
                  <input type="number" min={0} value={permanentDiscountTaka} onChange={(e) => setPermanentDiscountTaka(e.target.value)} />
                </label>
                <div className="wiz-field">
                  <span>{t(lang, "vipSwitch")}</span>
                  <div className="wiz-radio-row">
                    <label>
                      <input type="radio" name="wiz_vip" checked={!vipFlag} onChange={() => setVipFlag(false)} />
                      {t(lang, "noLabel")}
                    </label>
                    <label>
                      <input type="radio" name="wiz_vip" checked={vipFlag} onChange={() => setVipFlag(true)} />
                      {t(lang, "yesLabel")}
                    </label>
                  </div>
                </div>
                <div className="wiz-field">
                  <span>{t(lang, "freeSwitch")}</span>
                  <div className="wiz-radio-row">
                    <label>
                      <input type="radio" name="wiz_free" checked={!freeFlag} onChange={() => setFreeFlag(false)} />
                      {t(lang, "noLabel")}
                    </label>
                    <label>
                      <input type="radio" name="wiz_free" checked={freeFlag} onChange={() => setFreeFlag(true)} />
                      {t(lang, "yesLabel")}
                    </label>
                  </div>
                </div>
                {isMerchant && (
                  <label className="wiz-field">
                    <span>{t(lang, "resellerLabel")}</span>
                    <select value={resellerId} onChange={(e) => setResellerId(e.target.value)}>
                      <option value="">—</option>
                      {resellers.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                    </select>
                  </label>
                )}
                <label className="wiz-field">
                  <span>{t(lang, "onuVendorLabel")}</span>
                  <input value={onuVendor} onChange={(e) => setOnuVendor(e.target.value)} />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "onuMacLabel")}</span>
                  <input value={onuMac} onChange={(e) => setOnuMac(e.target.value)} placeholder="AA:BB:CC:DD:EE:FF" />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "fiberMetersLabel")}</span>
                  <input type="number" min={0} value={fiberMetersUsed} onChange={(e) => setFiberMetersUsed(e.target.value)} />
                </label>
                <label className="wiz-field full">
                  <span>{t(lang, "notesLabel")}</span>
                  <textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
                </label>
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "space-between", marginTop: 22 }}>
              <button
                type="button"
                className="sc-btn"
                style={{ visibility: step === 1 ? "hidden" : "visible" }}
                onClick={() => setStep((step - 1) as 1 | 2)}
              >
                {t(lang, "backBtn")}
              </button>
              {step === 1 && (
                <button type="button" className="sc-btn primary" disabled={!step1Valid} onClick={nextFromStep1}>
                  {t(lang, "nextBtn")}
                </button>
              )}
              {step === 2 && (
                <button type="button" className="sc-btn primary" onClick={() => setStep(3)}>
                  {t(lang, "nextBtn")}
                </button>
              )}
              {step === 3 && (
                <button type="button" className="sc-btn primary" disabled={submitting} onClick={finishWizard}>
                  {submitting ? t(lang, "saving") : t(lang, "finishBtn")}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </Shell>
  );
}

export default function ClientsPage() {
  return (
    <Suspense fallback={<div style={{ padding: 24 }}>…</div>}>
      <ClientsPageInner />
    </Suspense>
  );
}
