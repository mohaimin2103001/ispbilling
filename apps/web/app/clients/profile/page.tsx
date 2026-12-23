"use client";
import { Icon } from "../../../components/Icon";
import { calculateAdvanceCoverage } from "@isp/domain";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ClientStatusDot } from "../../../components/ClientStatusDot";
import { DateInput } from "../../../components/DateInput";
import { LiveBandwidthChart } from "../../../components/LiveBandwidthChart";
import { RechargeModal } from "../../../components/RechargeModal";
import { Shell, useAppShell } from "../../../components/Shell";
import { BD_DIVISIONS, getDistrictsForDivision, getThanasForDistrict } from "../../../lib/bdGeo";
import { api, API_BASE } from "../../../lib/api";
import { formatBytes, formatDateTime, formatDisplayDate, formatLastOnline, formatMoney, formatNum, formatStatusLabel, isValidTimestamp } from "../../../lib/format";
import { t, type Lang } from "../../../lib/i18n";

interface ClientTicketItem {
  id: string;
  ticketNo: string;
  subject: string;
  status: string;
  topic: string;
  fiberMeters?: number | null;
  installMapLink?: string | null;
  onuMac?: string | null;
  homeRouterVendor?: string | null;
  resolutionNote?: string | null;
  createdAt: string;
}

interface PaymentItem {
  id: string;
  amountPaisa: string | number;
  method: string;
  channel: string;
  trxId: string | null;
  discountPaisa: string | number;
  vatPercent?: number | null;
  vatPaisa?: string | number | null;
  refundedPaisa?: string | number | null;
  receivedAt: string;
  receivedBy: { name: string; role: string; panel: string } | null;
}

interface NoteItem {
  id: string;
  noteType: string;
  body: string;
  createdByName: string | null;
  createdAt: string;
}

interface ActivityItem {
  id: string;
  seq: number;
  action: string;
  diff?: Record<string, unknown> | null;
  createdAt: string;
}

interface IpLogItem {
  id: string;
  assignedIp: string | null;
  macAddress: string | null;
  startedAt: string;
  endedAt: string | null;
  terminateCause: string | null;
}

interface ProfileResponse {
  client: Record<string, any>;
  completeness: { missingFields: string[]; completenessPercent: number };
  documents: { photo: boolean; nid: boolean; tradeLicense: boolean };
  connectionPath: {
    routerName: string | null;
    oltName: string | null;
    ponPort: string | null;
    onuSerial: string | null;
    rxPowerDbm: number | null;
    signalStatus: "weak" | "ok" | "unknown";
  };
  usage: {
    thisMonthBytes: number;
    lastMonthBytes: number;
    lifetimeBytes: number;
    thisMonthUploadBytes: number;
    thisMonthDownloadBytes: number;
    lastMonthUploadBytes: number;
    lastMonthDownloadBytes: number;
    lifetimeUploadBytes: number;
    lifetimeDownloadBytes: number;
    thisMonthSessions?: number;
    lastMonthSessions?: number;
    lifetimeSessions?: number;
    liveRxBps?: number | null;
    liveTxBps?: number | null;
    dailyUsage?: { day: string; uploadBytes: number; downloadBytes: number }[];
  };
  clientNotes: NoteItem[];
  eligiblePackages?: { id: string; name: string; pricePaisa: string | number; realSpeedMbps?: number; displaySpeedMbps?: number }[];
  activities?: ActivityItem[];
  opticalHistory?: { granularity: string; rxPowerDbm: number | null; txPowerDbm: number | null; recordedAt: string }[];
  money: { billPaisa: number; duePaisa: number; advancePaisa: number };
  googleMapsUrl: string | null;
  sessionState: { state: string; lastLogoutAt?: string | null; terminateCause?: string | null; probableReasonKey?: string; assignedIp?: string | null };
  onu?: {
    disabledOnOlt?: boolean;
    oltName?: string | null;
    ponPort?: string | null;
    onuIndex?: number | null;
    macAddress?: string | null;
    serialNumber?: string | null;
    status?: string;
    rxPowerDbm?: number | null;
    txPowerDbm?: number | null;
  } | null;
  payments: PaymentItem[];
  ledger?: { id: string; kind: string; title: string; amountPaisa: number; direction: string; methodOrRef: string | null; ts: string }[];
  rechargedMonths?: string[];
  tickets?: ClientTicketItem[];
  navigation: { prevId: string | null; nextId: string | null };
}

function fmtBytes(b: number): string {
  if (!b || b <= 0) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let v = b;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}

function fmtLogoutReason(key: string | null | undefined, lang: Lang): string {
  if (!key) return t(lang, "logout_unknown");
  const k = `logout_${key}` as
    | "logout_disconnected_by_staff"
    | "logout_session_cleared_by_staff"
    | "logout_line_off"
    | "logout_user_side"
    | "logout_unknown";
  const out = t(lang, k);
  return out === k ? t(lang, "logout_unknown") : out;
}

function parseLatLngPair(raw: string): { lat: string; lng: string } | null {
  const m = raw.match(/(-?\d{1,2}\.\d+)\s*[,;\s]\s*(-?\d{1,3}\.\d+)/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return null;
  }
  return { lat: m[1]!, lng: m[2]! };
}

export default function ClientProfilePage() {
  const router = useRouter();
  const { lang, me } = useAppShell();
  const [clientId, setClientId] = useState<string | null>(null);
  const [data, setData] = useState<ProfileResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [routerWarn, setRouterWarn] = useState(false);

  // Modals / Forms
  const [activeModal, setActiveModal] = useState<
    null | "recharge" | "due" | "advance" | "discount" | "transfer" | "replace" | "receipt"
    | "refund" | "extend" | "package" | "password" | "cycle" | "location" | "sms" | "hardware" | "edit" | "adjustMoney" | "remoteTunnel"
  >(null);
  const [tunnelData, setTunnelData] = useState<{
    activeSession: {
      id: string;
      requestedByName: string;
      requestedByRole: string;
      status: string;
      sessionToken: string;
      gatewayIp: string | null;
      routerBrand: string | null;
      wifiSsid: string | null;
      reason: string | null;
      ttlMinutes: number;
      expiresAt: string;
      agentConnected: boolean;
      createdAt: string;
    } | null;
    history: {
      id: string;
      requestedByName: string;
      status: string;
      gatewayIp: string | null;
      routerBrand: string | null;
      endedBy: string | null;
      createdAt: string;
      endedAt: string | null;
    }[];
  } | null>(null);
  const [tunnelReason, setTunnelReason] = useState("");
  const [tunnelTtl, setTunnelTtl] = useState("15");
  const [tunnelBusy, setTunnelBusy] = useState(false);
  const [liveBwActive, setLiveBwActive] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [adjustKind, setAdjustKind] = useState<"due" | "advance">("due");
  const [adjustAmt, setAdjustAmt] = useState("");
  const [adjustReason, setAdjustReason] = useState("");
  const [receiptPay, setReceiptPay] = useState<PaymentItem | null>(null);
  const [replacePay, setReplacePay] = useState<PaymentItem | null>(null);
  const [refundPay, setRefundPay] = useState<PaymentItem | null>(null);
  const [refundAmt, setRefundAmt] = useState("");
  const [refundMethod, setRefundMethod] = useState<"cash" | "bkash" | "nagad" | "bank" | "gateway">("cash");
  const [refundReason, setRefundReason] = useState("");
  const [rechargeVoucher, setRechargeVoucher] = useState("");
  const [macBindModeDraft, setMacBindModeDraft] = useState<"warn" | "block">("warn");
  const canPerm = (perm: string) => me?.role === "merchant" || Boolean((me as { permissions?: string[] } | null)?.permissions?.includes(perm));
  const [profMenuOpen, setProfMenuOpen] = useState(false);
  const [profMenuUp, setProfMenuUp] = useState(false);
  const profMenuRef = useRef<HTMLDivElement | null>(null);
  const [callingNow, setCallingNow] = useState(false);
  const [confirmAction, setConfirmAction] = useState<{
    title: string;
    detail: string;
    url: string;
    label: string;
    body?: unknown;
    method?: "POST" | "DELETE";
  } | null>(null);
  const [subForm, setSubForm] = useState<{
    code: string; name: string; phone: string; altPhone?: string | null; email?: string | null;
    address: string | null; division?: string | null; district?: string | null; thana?: string | null;
    pppoeUsername: string; isMacUser?: boolean; macAddress?: string | null; staticIp?: string | null;
    nidLast4?: string | null; connectionDate?: string | null; popName?: string | null;
    zoneName?: string | null; areaName?: string | null; ispName?: string | null;
    packageName: string; displaySpeedMbps: number | null; pricePaisa: string;
  } | null>(null);
  const [formKind, setFormKind] = useState<"subscriber" | "btrc">("subscriber");

  // Hardware / Fiber / Identity Edit Modal (Part 8, 12, 14)
  const [hwFiber, setHwFiber] = useState("");
  const [hwOnuVendor, setHwOnuVendor] = useState("");
  const [hwOnuMac, setHwOnuMac] = useState("");
  const [hwRouterVendor, setHwRouterVendor] = useState("");
  const [hwRouterRemoteIp, setHwRouterRemoteIp] = useState("");
  const [hwDivision, setHwDivision] = useState("");
  const [hwDistrict, setHwDistrict] = useState("");
  const [hwThana, setHwThana] = useState("");

  // Extended states for remaining 23 actions & logs
  const [ipLogs, setIpLogs] = useState<IpLogItem[]>([]);
  const [extendDays, setExtendDays] = useState("3");
  const [newPkgId, setNewPkgId] = useState("");
  const [waiveDiff, setWaiveDiff] = useState(false);
  const [revealedPass, setRevealedPass] = useState<string | null>(null);
  const [newPppoePass, setNewPppoePass] = useState("");
  const [showNewPppoePass, setShowNewPppoePass] = useState(false);
  const [cycleDay, setCycleDay] = useState("1");
  const [editAddr, setEditAddr] = useState("");
  const [editLat, setEditLat] = useState("");
  const [editLng, setEditLng] = useState("");
  const [editMapsLink, setEditMapsLink] = useState("");
  const [editFullName, setEditFullName] = useState("");
  const [editPhone, setEditPhone] = useState("");
  const [editAltPhone, setEditAltPhone] = useState("");
  const [editEmail, setEditEmail] = useState("");
  const [editPppoeOrMac, setEditPppoeOrMac] = useState("");
  const [editNotes, setEditNotes] = useState("");
  const [smsBody, setSmsBody] = useState("");

  // Recharge / Due / Advance / Discount states
  const [amt, setAmt] = useState("");
  const [method, setMethod] = useState<"cash" | "bkash" | "nagad">("cash");
  const [promiseDate, setPromiseDate] = useState("");
  const [advMode, setAdvMode] = useState<"deposit" | "apply">("deposit");
  const [advAutoRecharge, setAdvAutoRecharge] = useState(true);
  const [advTarget, setAdvTarget] = useState<"bill" | "due">("bill");
  const [discType, setDiscType] = useState<"this_month" | "permanent">("this_month");

  // Transfer & Location hierarchy options
  const [resellers, setResellers] = useState<{ id: string; name: string }[]>([]);
  const [pops, setPops] = useState<{ id: string; name: string }[]>([]);
  const [zones, setZones] = useState<{ id: string; popId: string; name: string }[]>([]);
  const [areas, setAreas] = useState<{ id: string; popId: string; zoneId: string | null; name: string }[]>([]);
  const [targetResellerId, setTargetResellerId] = useState("");
  const [targetPopId, setTargetPopId] = useState("");
  const [targetZoneId, setTargetZoneId] = useState("");
  const [targetAreaId, setTargetAreaId] = useState("");
  const [locPopId, setLocPopId] = useState("");
  const [locZoneId, setLocZoneId] = useState("");
  const [locAreaId, setLocAreaId] = useState("");
  const [transferReason, setTransferReason] = useState("");

  // Replace state
  const [clientSearch, setClientSearch] = useState("");
  const [targetClients, setTargetClients] = useState<{ id: string; code: string; name: string; pppoeUsername: string }[]>([]);
  const [replaceTargetId, setReplaceTargetId] = useState("");
  const [replaceReason, setReplaceReason] = useState("");

  // Notes state
  const [noteType, setNoteType] = useState<"payment_date" | "onu_recovery" | "complain" | "feedback" | "information" | "others">("information");
  const [noteBody, setNoteBody] = useState("");

  const load = useCallback((id: string) => {
    setRefreshing(true);
    api<ProfileResponse>(`/v1/merchant/clients/${id}/profile`)
      .then((res) => {
        setData(res);
        setErr(null);
        const elig = res.eligiblePackages ?? [];
        const curId = String(res.client?.packageId ?? "");
        setNewPkgId((prev) => (prev && elig.some((p) => p.id === prev) ? prev : elig.some((p) => p.id === curId) ? curId : ""));
      })
      .catch((e: Error) => setErr(e.message))
      .finally(() => setRefreshing(false));
    api<{ items: IpLogItem[] }>(`/v1/merchant/ip-logs/client/${id}`)
      .then((r) => setIpLogs(r.items))
      .catch(() => {});
  }, []);

  const loadTunnel = useCallback(async (id: string) => {
    try {
      const r = await api<NonNullable<typeof tunnelData>>(`/v1/merchant/remote-tunnel/clients/${id}/sessions`);
      setTunnelData(r);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    if (activeModal !== "remoteTunnel" || !clientId) return;
    void loadTunnel(clientId);
    const iv = setInterval(() => void loadTunnel(clientId), 3000);
    return () => clearInterval(iv);
  }, [activeModal, clientId, loadTunnel]);

  useEffect(() => {
    const params = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
    const id = params?.get("id") ?? null;
    const act = params?.get("action");
    if (params?.get("routerWarn") === "1") setRouterWarn(true);
    if (!id) {
      setErr(t(lang, "missingClientIdErr"));
      return;
    }
    setClientId(id);
    load(id);
    api<{ items: typeof resellers }>("/v1/merchant/resellers").then((r) => setResellers(r.items)).catch(() => {});
    api<{ pops: typeof pops; zones: typeof zones; areas: typeof areas }>("/v1/merchant/hierarchy/options")
      .then((r) => { setPops(r.pops); setZones(r.zones); setAreas(r.areas); })
      .catch(() => {});
    if (act === "due" || act === "advance" || act === "discount" || act === "transfer" || act === "extend" || act === "package" || act === "password" || act === "cycle" || act === "location" || act === "sms") {
      setActiveModal(act);
    } else if (act === "ip" || act === "activity" || act === "payments") {
      setTimeout(() => document.getElementById(`section-${act}`)?.scrollIntoView({ behavior: "smooth" }), 300);
    }
  }, [load, lang]);

  useEffect(() => {
    if (activeModal !== "replace" || clientSearch.trim().length < 2) return;
    const timer = setTimeout(() => {
      api<{ items: typeof targetClients }>(`/v1/merchant/clients?q=${encodeURIComponent(clientSearch.trim())}`)
        .then((r) => setTargetClients(r.items.filter((x) => x.id !== clientId)))
        .catch(() => {});
    }, 200);
    return () => clearTimeout(timer);
  }, [activeModal, clientSearch, clientId]);

  const uploadDoc = async (docType: "photo" | "nid" | "nid_front" | "nid_back", file?: File) => {
    if (!file || !clientId) return;
    const r = new FileReader();
    r.onload = async () => {
      try {
        await api(`/v1/merchant/clients/${clientId}/documents`, {
          method: "POST",
          json: { docType, dataUrl: String(r.result ?? "") },
        });
        setNotice(`${docType}: ${t(lang, "uploadedBadge")}`);
        load(clientId);
      } catch (ex) {
        setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
      }
    };
    r.readAsDataURL(file);
  };

  const addNote = async (e: FormEvent) => {
    e.preventDefault();
    if (!clientId || !noteBody.trim()) return;
    try {
      await api(`/v1/merchant/clients/${clientId}/notes`, {
        method: "POST",
        json: { noteType, body: noteBody.trim() },
      });
      setNoteBody("");
      load(clientId);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  useEffect(() => {
    if (!profMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (profMenuRef.current && profMenuRef.current.contains(e.target as Node)) return;
      const tgt = e.target as HTMLElement | null;
      if (tgt?.closest?.("[data-profile-menu-trigger]")) return;
      setProfMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [profMenuOpen]);

  const maxDiscCap = me?.role === "merchant"
    ? Number(data?.client?.packagePricePaisa ?? 0)
    : Number((me as { maxDiscountPaisa?: number } | null)?.maxDiscountPaisa ?? 0);
  const totalUsage = data ? data.usage.lifetimeBytes : 0;
  const dhakaToday = new Date(Date.now() + 6 * 3600 * 1000).toISOString().slice(0, 10);
  const dayLeft = data?.client?.expiresOn
    ? Math.floor((new Date(`${String(data.client.expiresOn).slice(0, 10)}T00:00:00Z`).getTime() - new Date(`${dhakaToday}T00:00:00Z`).getTime()) / 86400000)
    : null;

  const triggerClickToCall = async () => {
    if (!data?.client?.phone || callingNow) return;
    setCallingNow(true);
    setErr(null);
    try {
      const res = await api<{ status: string; message?: string }>("/v1/merchant/cti/click-to-call", {
        method: "POST",
        json: { clientId, phone: data.client.phone },
      });
      setNotice(`${t(lang, "clickToCallBtn")}: ${res.message ?? res.status}`);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    } finally {
      setCallingNow(false);
    }
  };
  const openSubscriberForm = async (kind: "subscriber" | "btrc" = "subscriber") => {
    if (!clientId) return;
    setErr(null);
    try {
      const r = await api<{ formType: string; subscriber: NonNullable<typeof subForm> }>(`/v1/merchant/clients/${clientId}/subscriber-form`);
      setFormKind(kind);
      setSubForm(r.subscriber);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const quickPost = async (url: string, label: string, body?: unknown, method: "POST" | "DELETE" = "POST") => {
    try {
      const res = await api<{ pushStatus?: string; reasonKey?: string }>(url, {
        method,
        ...(body !== undefined ? { json: body } : {}),
      });
      if (res?.pushStatus === "queued_unreachable") {
        setNotice(`${label}: ${lang === "bn" ? "MikroTik সংযোগ নেই — কিউতে রাখা হয়েছে (Unknown)" : "MikroTik unreachable — queued (Unknown)"}`);
      } else if (res?.pushStatus === "no_router") {
        setNotice(`${label}: ${lang === "bn" ? "সংরক্ষিত (কোনো MikroTik নেই)" : "Saved (No MikroTik assigned)"}`);
      } else {
        setNotice(`${label} ✓`);
      }
      if (method === "DELETE") { router.push("/clients/"); return; }
      if (clientId) load(clientId);
    } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
  };

  const formatMissingFieldLabel = (key: string) => {
    if (key === "address") return t(lang, "addressLabel");
    if (key === "popId") return t(lang, "popLabel");
    if (key === "areaId") return t(lang, "areaLabel");
    if (key === "location") return t(lang, "locationTitle");
    return key;
  };

  const [backUrl, setBackUrl] = useState("/clients/");

  useEffect(() => {
    if (typeof window === "undefined") return;
    const fromParam = new URLSearchParams(window.location.search).get("from");
    if (fromParam && fromParam.startsWith("/") && !fromParam.startsWith("//") && !fromParam.startsWith("/clients/profile")) {
      sessionStorage.setItem("isp_profile_return_to", fromParam);
      setBackUrl(fromParam);
      return;
    }
    const saved = sessionStorage.getItem("isp_profile_return_to");
    if (saved && saved.startsWith("/") && !saved.startsWith("//") && !saved.startsWith("/clients/profile")) {
      setBackUrl(saved);
    } else {
      setBackUrl("/clients/");
    }
  }, []);

  const backLabel =
    backUrl === "/dashboard/"
      ? `← ${t(lang, "dashboard")}`
      : backUrl.startsWith("/clients")
        ? t(lang, "backToClients")
        : `← ${lang === "bn" ? "ফিরে যান" : "Back"}`;

  return (
    <Shell>
      <div className="dash-bar">
        <Link className="sc-btn" href={backUrl}>{backLabel}</Link>
        {data?.navigation?.prevId && (
          <button type="button" className="sc-btn" onClick={() => router.push(`/clients/profile/?id=${data.navigation.prevId}`)}>←</button>
        )}
        {data?.navigation?.nextId && (
          <button type="button" className="sc-btn" onClick={() => router.push(`/clients/profile/?id=${data.navigation.nextId}`)}>→</button>
        )}
        {clientId && (
          <button
            type="button"
            className="sc-btn"
            disabled={refreshing}
            onClick={() => load(clientId)}
            title={lang === "bn" ? "এই পেজ রিফ্রেশ করুন" : "Refresh this page"}
          >
            {refreshing ? "..." : (lang === "bn" ? "রিফ্রেশ" : "Refresh")}
          </button>
        )}
      </div>

      {routerWarn && <div className="notice" style={{ marginBottom: 12 }}>{t(lang, "routerWarnMsg")}</div>}
      {notice && <div className="notice" style={{ marginBottom: 12 }}>{notice}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      {data && (
        <>
          {/* Photo + Name + Client ID + Owner + Click-to-Call Header (Part 12) */}
          <div className="banner" style={{ marginBottom: 16, display: "flex", gap: 14, alignItems: "center", flexWrap: "wrap" }}>
            {data.client.photoDataUrl ? (
              <img
                src={String(data.client.photoDataUrl)}
                alt={data.client.name}
                style={{ width: 58, height: 58, borderRadius: 12, objectFit: "cover", border: "1px solid var(--line)" }}
              />
            ) : (
              <div style={{ width: 58, height: 58, borderRadius: 12, background: "var(--surface2)", display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 800, fontSize: 22 }}>
                {String(data.client.name ?? "C").slice(0, 1).toUpperCase()}
              </div>
            )}
            <div style={{ flex: 1, minWidth: 240 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <ClientStatusDot online={Boolean(data.client.isOnline)} lang={lang} />
                <strong style={{ fontSize: 17 }}>{data.client.name}</strong>
                <span className="pill gray" style={{ fontFamily: "monospace" }}>{data.client.code}</span>
                <span className="pill green">{formatStatusLabel(data.client.status, lang)}</span>
                {data.onu?.disabledOnOlt && <span className="pill red">{t(lang, "disabledOnOltBadge")}</span>}
                <span className="pill blue">{t(lang, "ownerLabel")}: {data.client.ownerName ?? "Merchant"}</span>
              </div>
              <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginTop: 6, fontSize: 13 }}>
                <span>
                  {data.client.isMacUser
                    ? <>MAC: <code>{data.client.macAddress || "—"}</code></>
                    : (
                      <>
                        PPPoE: <code>{data.client.pppoeUsername}</code>{" · "}
                        Pass: <code>{revealedPass ?? "••••••"}</code>{" "}
                        <button
                          type="button"
                          style={{ background: "none", border: 0, cursor: "pointer", padding: 0 }}
                          title={t(lang, "revealPassBtn")}
                          onClick={async () => {
                            if (revealedPass) { setRevealedPass(null); return; }
                            try {
                              const res = await api<{ password: string }>(`/v1/merchant/clients/${clientId}/password:reveal`, { method: "POST" });
                              setRevealedPass(res.password);
                            } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
                          }}
                        >
                          <Icon name="eye" size={15} />
                        </button>{" "}
                        <button
                          type="button"
                          style={{ background: "none", border: 0, cursor: "pointer", padding: 0 }}
                          title={lang === "bn" ? "কপি" : "Copy"}
                          onClick={async () => {
                            try {
                              const pw = revealedPass ?? (await api<{ password: string }>(`/v1/merchant/clients/${clientId}/password:reveal`, { method: "POST" })).password;
                              await navigator.clipboard.writeText(pw);
                              setNotice(`${t(lang, "pppoePassword")}: ${lang === "bn" ? "কপি হয়েছে" : "Copied"}`);
                            } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
                          }}
                        >
                          <Icon name="copy" size={15} />
                        </button>
                      </>
                    )}
                </span>
                <span>· {t(lang, "phone")}: <strong>{data.client.phone}</strong></span>
                {(() => {
                  const lo = formatLastOnline(
                    {
                      isOnline: Boolean(data.client.isOnline),
                      lastSeenAt: data.client.lastSeenAt ?? null,
                      lastLogoutAt: data.sessionState?.lastLogoutAt ?? null,
                      createdAt: data.client.createdAt ?? null,
                    },
                    lang,
                  );
                  return (
                    <span className="pill gray" title={lo.secondary ?? ""}>
                      {lo.primary}{lo.secondary ? ` (${lo.secondary})` : ""}
                    </span>
                  );
                })()}
                <button type="button" className="sc-btn" style={{ padding: "3px 10px", minHeight: 28, fontSize: 12 }} disabled={callingNow} onClick={triggerClickToCall}>
                  {callingNow ? "..." : t(lang, "clickToCallBtn")}
                </button>
                {(() => {
                  const rawDigits = String(data.client.phone ?? "").replace(/\D/g, "");
                  if (!rawDigits) return null;
                  const waNum = rawDigits.startsWith("880") ? rawDigits : rawDigits.startsWith("0") ? `88${rawDigits}` : `880${rawDigits}`;
                  return (
                    <a
                      className="sc-btn"
                      style={{ padding: "3px 10px", minHeight: 28, fontSize: 12, textDecoration: "none", background: "var(--ok)", color: "var(--surface)", borderColor: "var(--ok)" }}
                      href={`https://wa.me/${waNum}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      WhatsApp
                    </a>
                  );
                })()}
                {(data.client.latitude != null && data.client.longitude != null) || data.client.googleMapsLink || data.googleMapsUrl ? (
                  <a
                    className="sc-btn"
                    style={{ padding: "3px 10px", minHeight: 28, fontSize: 12, textDecoration: "none" }}
                    href={
                      data.client.latitude != null && data.client.longitude != null
                        ? `https://www.google.com/maps?q=${data.client.latitude},${data.client.longitude}`
                        : String(data.client.googleMapsLink || data.googleMapsUrl)
                    }
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t(lang, "locationTitle")}
                  </a>
                ) : null}
              </div>
              <div style={{ fontSize: 12.5, color: "var(--muted)", marginTop: 4 }}>
                {t(lang, "completenessLabel")}: {formatNum(data.completeness.completenessPercent, lang)}%
                {data.completeness.missingFields.length > 0 && ` · ${t(lang, "missingLabel")}: ${data.completeness.missingFields.map(formatMissingFieldLabel).join(", ")}`}
              </div>
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
              {canPerm("clients.edit") && (
                <button
                  type="button"
                  className="sc-btn primary"
                  onClick={() => {
                    setEditFullName(String(data.client.name ?? ""));
                    setEditPhone(String(data.client.phone ?? ""));
                    setEditAltPhone(String(data.client.altPhone ?? ""));
                    setEditEmail(String(data.client.email ?? ""));
                    setEditPppoeOrMac(
                      data.client.isMacUser
                        ? String(data.client.macAddress ?? "")
                        : String(data.client.pppoeUsername ?? ""),
                    );
                    setNewPppoePass("");
                    setShowNewPppoePass(false);
                    setEditNotes(String(data.client.notes ?? ""));
                    setErr(null);
                    setActiveModal("edit");
                  }}
                >
                  {t(lang, "editBtn")}
                </button>
              )}
              <button
                type="button"
                className="sc-btn"
                onClick={() => {
                  setTargetResellerId(String(data.client.resellerId ?? "__merchant__"));
                  setTargetPopId(String(data.client.popId ?? ""));
                  setTargetZoneId(String(data.client.zoneId ?? ""));
                  setTargetAreaId(String(data.client.areaId ?? ""));
                  setTransferReason("");
                  setErr(null);
                  setActiveModal("transfer");
                }}
              >
                {t(lang, "transferOwnerBtn")}
              </button>
            </div>
          </div>

          {/* 3 Separate Money Buckets + Discount ONLY (ZERO "Balance" anywhere) */}
          <div className="stats" style={{ marginBottom: 16 }}>
            <div className="stat">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                <div className="k">{t(lang, "billBucketLabel")}</div>
                {canPerm("clients.edit.package_fee") && (
                  <button
                    type="button"
                    className="sc-btn"
                    style={{ fontSize: 11, padding: "2px 8px", minHeight: 24 }}
                    onClick={() => {
                      const curPkgId = String(data.client.packageId ?? "");
                      const elig = data.eligiblePackages ?? [];
                      setNewPkgId(elig.some((p) => p.id === curPkgId) ? curPkgId : "");
                      setWaiveDiff(false);
                      setErr(null);
                      setActiveModal("package");
                    }}
                  >
                    {t(lang, "editBtn")}
                  </button>
                )}
              </div>
              <div className="v">{formatMoney(data.money.billPaisa, lang)}</div>
              <div className="sub">
                {data.client.packageName} · {t(lang, "expireDate")}:{" "}
                {data.client.clientType === "vip" || data.client.clientType === "free"
                  ? "—"
                  : `${formatDisplayDate(data.client.expiresOn, lang)} (11:59 AM)`}
                {data.client.clientType !== "vip" && data.client.clientType !== "free" && dayLeft !== null && (
                  <span style={{ marginLeft: 8, color: dayLeft < 0 ? "var(--red)" : "var(--muted)", fontWeight: 600 }}>
                    ({t(lang, "dayLeftCol")}: {formatNum(dayLeft, lang)})
                  </span>
                )}
              </div>
            </div>
            <div className="stat">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                <div className="k">{t(lang, "advanceBucketLabel")}</div>
                {canPerm("clients.edit") && (
                  <button
                    type="button"
                    className="sc-btn"
                    style={{ fontSize: 11, padding: "2px 8px", minHeight: 24 }}
                    onClick={() => {
                      setAdjustKind("advance");
                      setAdjustAmt(String(Math.round(Number(data.money.advancePaisa ?? 0) / 100)));
                      setAdjustReason("");
                      setErr(null);
                      setActiveModal("adjustMoney");
                    }}
                  >
                    {t(lang, "editBtn")}
                  </button>
                )}
              </div>
              <div className="v" style={{ color: "var(--green-600)" }}>{formatMoney(data.money.advancePaisa, lang)}</div>
            </div>
            <div className="stat">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                <div className="k">{t(lang, "dueBucketLabel")}</div>
                {canPerm("clients.edit") && (
                  <button
                    type="button"
                    className="sc-btn"
                    style={{ fontSize: 11, padding: "2px 8px", minHeight: 24 }}
                    onClick={() => {
                      setAdjustKind("due");
                      setAdjustAmt(String(Math.round(Number(data.money.duePaisa ?? 0) / 100)));
                      setAdjustReason("");
                      setErr(null);
                      setActiveModal("adjustMoney");
                    }}
                  >
                    {t(lang, "editBtn")}
                  </button>
                )}
              </div>
              <div className="v" style={{ color: "var(--red)" }}>{formatMoney(data.money.duePaisa, lang)}</div>
            </div>
            <div className="stat">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                <div className="k">{t(lang, "discountTitle")}</div>
                {canPerm("clients.edit") && (
                  <button
                    type="button"
                    className="sc-btn"
                    style={{ fontSize: 11, padding: "2px 8px", minHeight: 24 }}
                    onClick={() => {
                      setAmt(String(Math.round(Number(data.client.discountPaisa ?? 0) / 100)));
                      setDiscType("permanent");
                      setErr(null);
                      setActiveModal("discount");
                    }}
                  >
                    {t(lang, "editBtn")}
                  </button>
                )}
              </div>
              <div className="v">{formatMoney(Number(data.client.discountPaisa ?? 0), lang)}</div>
              <div className="sub">{t(lang, "promiseDaysLabel")}: {formatNum(Number(data.client.graceDays ?? 0), lang)}</div>
            </div>
          </div>

          {/* Tidy Primary Action Bar + Scrollable ⋮ Action Menu (Part 5.2 & Part 12) */}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 16, position: "relative" }}>
            {data.client.clientType !== "free" && (
              <button
                type="button"
                className="sc-btn primary"
                disabled={data.client.status === "blocked"}
                title={data.client.status === "blocked" ? t(lang, "blockedClientNoRechargeTitle") : undefined}
                onClick={() => {
                  const pay = Math.max(0, Number(data.client.packagePricePaisa) - Number(data.client.discountPaisa)) / 100;
                  setAmt(String(pay)); setErr(null); setActiveModal("recharge");
                }}
              >{t(lang, "rechargeBtn")}</button>
            )}
            <button type="button" className="sc-btn" onClick={() => { setAmt(String(data.money.duePaisa / 100)); setPromiseDate(""); setErr(null); setActiveModal("due"); }}>{t(lang, "duePromiseTitle")}</button>
            <button type="button" className="sc-btn" onClick={() => {
              setAdvMode(data.money.advancePaisa > 0 ? "apply" : "deposit");
              setAmt(data.money.advancePaisa > 0 ? String(data.money.advancePaisa / 100) : "500");
              setAdvAutoRecharge(true);
              setErr(null);
              setActiveModal("advance");
            }}>{t(lang, "advanceBucketLabel")}</button>
            <button type="button" className="sc-btn" onClick={() => { setAmt(""); setErr(null); setActiveModal("discount"); }}>{t(lang, "discountTitle")}</button>
            <button type="button" className="sc-btn" onClick={() => quickPost(`/v1/merchant/clients/${clientId}/line`, t(lang, "lineOnBtn"), { enabled: true })}>{t(lang, "lineOnBtn")}</button>
            <button type="button" className="sc-btn" onClick={() => setConfirmAction({
              title: t(lang, "lineOffBtn"),
              detail: `${data.client.name} (${data.client.isMacUser ? data.client.macAddress : data.client.pppoeUsername}) — ${lang === "bn" ? "লাইনটি বন্ধ করা হবে এবং সক্রিয় সেশন ডিসকানেক্ট হবে।" : "This will turn the line OFF and disconnect active sessions."}`,
              url: `/v1/merchant/clients/${clientId}/line`,
              label: t(lang, "lineOffBtn"),
              body: { enabled: false },
            })}>{t(lang, "lineOffBtn")}</button>
            <button type="button" className="sc-btn" onClick={() => router.push(`/tickets/?clientId=${clientId}&clientName=${encodeURIComponent(data.client.name)}&pppoe=${encodeURIComponent(data.client.pppoeUsername)}`)}>{t(lang, "createTicketBtn")}</button>
            <button type="button" className="sc-btn" onClick={() => openSubscriberForm("subscriber")}>{t(lang, "subscriberFormPrintBtn")}</button>
            <button type="button" className="sc-btn" onClick={() => openSubscriberForm("btrc")}>
              {lang === "bn" ? "BTRC ফর্ম (প্রিন্ট PDF)" : "BTRC Form (Print PDF)"}
            </button>
            <button
              type="button"
              className={`sc-btn ${liveBwActive ? "primary" : ""}`}
              onClick={() => {
                const next = !liveBwActive;
                setLiveBwActive(next);
                if (next) {
                  setTimeout(() => document.getElementById("section-bandwidth")?.scrollIntoView({ behavior: "smooth" }), 50);
                }
              }}
            >
              {liveBwActive
                ? (lang === "bn" ? "লাইভ ব্যান্ডউইথ বন্ধ" : "Stop Live Bandwidth")
                : (lang === "bn" ? "লাইভ ব্যান্ডউইথ" : "Live Bandwidth")}
            </button>
            <button type="button" className="sc-btn" onClick={() => document.getElementById("section-ledger")?.scrollIntoView({ behavior: "smooth" })}>
              {lang === "bn" ? "লেজার" : "Ledger"}
            </button>
            {canPerm("clients.remote_router") && (
              <button
                type="button"
                className="sc-btn"
                onClick={() => {
                  setTunnelReason("");
                  setTunnelTtl("15");
                  setErr(null);
                  setActiveModal("remoteTunnel");
                }}
              >
                {lang === "bn" ? "রিমোট রাউটার সেশন" : "Remote Router Session"}
              </button>
            )}

            <div style={{ position: "relative", marginLeft: "auto" }}>
              <button
                type="button"
                className="sc-btn"
                data-profile-menu-trigger="true"
                onClick={(e) => {
                  if (profMenuOpen) {
                    setProfMenuOpen(false);
                  } else {
                    const rect = e.currentTarget.getBoundingClientRect();
                    setProfMenuUp(rect.bottom > window.innerHeight - 360);
                    setProfMenuOpen(true);
                  }
                }}
              >
                ⋮ {t(lang, "actionsCol")}
              </button>
              {profMenuOpen && (
                <div
                  ref={profMenuRef}
                  className={`action-menu-dropdown ${profMenuUp ? "open-up" : "open-down"}`}
                  style={{ display: "grid", gap: 4, padding: 10 }}
                >
                  <button type="button" className="sc-btn" onClick={() => {
                    setProfMenuOpen(false);
                    const isBlocked = data.client.status === "blocked";
                    if (isBlocked) {
                      quickPost(`/v1/merchant/clients/${clientId}/unlock`, t(lang, "unlockBtn"));
                    } else {
                      setConfirmAction({
                        title: t(lang, "lockBtn"),
                        detail: `${data.client.name} (${data.client.isMacUser ? data.client.macAddress : data.client.pppoeUsername}) — ${lang === "bn" ? "ক্লায়েন্ট লক হবে (রিচার্জ ও ইন্টারনেট বন্ধ)।" : "Client will be Locked (recharge & internet blocked until unlocked)."}`,
                        url: `/v1/merchant/clients/${clientId}/lock`,
                        label: t(lang, "lockBtn"),
                      });
                    }
                  }}>
                    {data.client.status === "blocked" ? t(lang, "unlockBtn") : t(lang, "lockBtn")}
                  </button>
                  <button type="button" className="sc-btn" onClick={() => {
                    setProfMenuOpen(false);
                    const isInactive = data.client.status === "inactive";
                    if (isInactive) {
                      quickPost(`/v1/merchant/clients/${clientId}/reactivate`, t(lang, "reactivateBtn"));
                    } else {
                      setConfirmAction({
                        title: t(lang, "inactiveBtn"),
                        detail: `${data.client.name} (${data.client.isMacUser ? data.client.macAddress : data.client.pppoeUsername}) — ${lang === "bn" ? "ক্লায়েন্ট নিষ্ক্রিয় হবে এবং অটো-বিলিং বন্ধ থাকবে।" : "Client will be set Inactive and disabled on MikroTik."}`,
                        url: `/v1/merchant/clients/${clientId}/inactive`,
                        label: t(lang, "inactiveBtn"),
                      });
                    }
                  }}>
                    {data.client.status === "inactive" ? t(lang, "reactivateBtn") : t(lang, "inactiveBtn")}
                  </button>
                  <button type="button" className="sc-btn" onClick={() => { setProfMenuOpen(false); setErr(null); setActiveModal("extend"); }}>{t(lang, "extendExpireBtn")}</button>
                  {canPerm("clients.edit.package_fee") && (
                    <button type="button" className="sc-btn" onClick={() => {
                      setProfMenuOpen(false);
                      const curPkgId = String(data.client.packageId ?? "");
                      const elig = data.eligiblePackages ?? [];
                      setNewPkgId(elig.some((p) => p.id === curPkgId) ? curPkgId : "");
                      setWaiveDiff(false);
                      setErr(null);
                      setActiveModal("package");
                    }}>{t(lang, "packageChangeBtn")}</button>
                  )}
                  <button type="button" className="sc-btn" onClick={() => {
                    setProfMenuOpen(false);
                    setConfirmAction({
                      title: t(lang, "sessionClearBtn"),
                      detail: `${data.client.name} (${data.client.isMacUser ? data.client.macAddress : data.client.pppoeUsername}) — ${lang === "bn" ? "বর্তমান সেশন রিসেট/ডিসকানেক্ট করা হবে।" : "This will clear the active PPPoE session and reconnect the client."}`,
                      url: "/v1/merchant/online/session-clear",
                      label: t(lang, "sessionClearBtn"),
                      body: { clientId },
                    });
                  }}>{t(lang, "sessionClearBtn")}</button>
                  <button type="button" className="sc-btn" onClick={() => { setProfMenuOpen(false); quickPost(`/v1/merchant/clients/${clientId}/push-secret`, t(lang, "mikrotikResyncBtn")); }}>{t(lang, "mikrotikResyncBtn")}</button>
                  {canPerm("clients.edit.password") && (
                    <button type="button" className="sc-btn" onClick={() => { setProfMenuOpen(false); setRevealedPass(null); setNewPppoePass(""); setErr(null); setActiveModal("password"); }}>{t(lang, "pppoePassBtn")}</button>
                  )}
                  <button type="button" className="sc-btn" onClick={() => { setProfMenuOpen(false); setCycleDay(String(data.client.billDay ?? 1)); setWaiveDiff(false); setErr(null); setActiveModal("cycle"); }}>{t(lang, "billCycleBtn")}</button>
                  {canPerm("clients.edit.zone") && (
                    <button type="button" className="sc-btn" onClick={() => {
                      setProfMenuOpen(false);
                      setEditAddr(String(data.client.address ?? ""));
                      const existingCoords =
                        data.client.latitude != null && data.client.longitude != null
                          ? `${data.client.latitude}, ${data.client.longitude}`
                          : String(data.client.googleMapsLink ?? "");
                      setEditLat(data.client.latitude != null ? String(data.client.latitude) : "");
                      setEditLng(data.client.longitude != null ? String(data.client.longitude) : "");
                      setEditMapsLink(existingCoords);
                      setLocPopId(String(data.client.popId ?? ""));
                      setLocZoneId(String(data.client.zoneId ?? ""));
                      setLocAreaId(String(data.client.areaId ?? ""));
                      setHwDivision(String(data.client.division ?? ""));
                      setHwDistrict(String(data.client.district ?? ""));
                      setHwThana(String(data.client.thana ?? ""));
                      setErr(null);
                      setActiveModal("location");
                    }}>{t(lang, "editLocationBtn")}</button>
                  )}
                  <button type="button" className="sc-btn" onClick={() => {
                    setProfMenuOpen(false);
                    setHwFiber(data.client.fiberMetersUsed != null ? String(data.client.fiberMetersUsed) : "");
                    setHwOnuVendor(String(data.client.onuVendor ?? ""));
                    setHwOnuMac(String(data.client.onuMac ?? ""));
                    setHwRouterVendor(String(data.client.homeRouterVendor ?? ""));
                    setHwRouterRemoteIp(String(data.client.homeRouterRemoteIp ?? ""));
                    setHwDivision(String(data.client.division ?? ""));
                    setHwDistrict(String(data.client.district ?? ""));
                    setHwThana(String(data.client.thana ?? ""));
                    setErr(null);
                    setActiveModal("hardware");
                  }}>{t(lang, "hardwareFiberBtnLabel")}</button>
                  <button type="button" className="sc-btn" onClick={() => { setProfMenuOpen(false); setSmsBody(""); setErr(null); setActiveModal("sms"); }}>{t(lang, "sendSmsTitle")}</button>
                  <button type="button" className="sc-btn" style={{ color: "var(--red)" }} onClick={() => {
                    setProfMenuOpen(false);
                    setConfirmAction({
                      title: t(lang, "trashBtn"),
                      detail: `${data.client.name} (${data.client.isMacUser ? data.client.macAddress : data.client.pppoeUsername}) — ${t(lang, "confirmTrashMsg")}`,
                      url: `/v1/merchant/clients/${clientId}`,
                      label: t(lang, "trashBtn"),
                      method: "DELETE",
                    });
                  }}>{t(lang, "trashBtn")}</button>
                </div>
              )}
            </div>
          </div>

          <div className="grid-2">
            {/* Connection Card (PPPoE, Masked Password Eye, MikroTik / MAC / No MikroTik, Cycle, Logout Reason, Optical) */}
            <div className="card">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <h3 style={{ margin: 0 }}>{t(lang, "connectionPathTitle")}</h3>
                <button
                  type="button"
                  className="sc-btn"
                  style={{ fontSize: 12 }}
                  onClick={() => {
                    setEditPppoeOrMac(
                      data.client.isMacUser
                        ? String(data.client.macAddress ?? "")
                        : String(data.client.pppoeUsername ?? ""),
                    );
                    setNewPppoePass("");
                    setShowNewPppoePass(false);
                    setHwFiber(data.client.fiberMetersUsed != null ? String(data.client.fiberMetersUsed) : "");
                    setHwOnuVendor(String(data.client.onuVendor ?? ""));
                    setHwOnuMac(String(data.client.onuMac ?? ""));
                    setHwRouterVendor(String(data.client.homeRouterVendor ?? ""));
                    setHwRouterRemoteIp(String(data.client.homeRouterRemoteIp ?? ""));
                    setHwDivision(String(data.client.division ?? ""));
                    setHwDistrict(String(data.client.district ?? ""));
                    setHwThana(String(data.client.thana ?? ""));
                    setErr(null);
                    setActiveModal("hardware");
                  }}
                >
                  {t(lang, "editBtn")}
                </button>
              </div>
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap", fontSize: 13, marginTop: 8, marginBottom: 6 }}>
                <span>MikroTik: <strong>{data.client.isMacNoRouter ? "MAC" : (data.connectionPath.routerName ?? t(lang, "noMikrotikBadge"))}</strong></span>
                <span>OLT: <strong>{data.connectionPath.oltName ?? (lang === "bn" ? "সেট করা নেই" : "Not set")}</strong></span>
                <span>PON: <strong>{data.connectionPath.ponPort ?? (lang === "bn" ? "সেট করা নেই" : "Not set")}</strong></span>
                <span>ONU: <strong>{data.connectionPath.onuSerial ?? (lang === "bn" ? "সেট করা নেই" : "Not set")}</strong></span>
              </div>
              <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", fontSize: 13, marginBottom: 6 }}>
                {data.client.isMacUser ? (
                  <span>MAC: <code>{data.client.macAddress || "—"}</code></span>
                ) : (
                  <>
                    <span>PPPoE: <code>{data.client.pppoeUsername}</code></span>
                    <span>
                      Pass: <code>{revealedPass ?? "••••••"}</code>{" "}
                      <button
                        type="button"
                        style={{ background: "none", border: 0, cursor: "pointer", padding: 0 }}
                        title={t(lang, "revealPassBtn")}
                        onClick={async () => {
                          if (revealedPass) { setRevealedPass(null); return; }
                          try {
                            const res = await api<{ password: string }>(`/v1/merchant/clients/${clientId}/password:reveal`, { method: "POST" });
                            setRevealedPass(res.password);
                          } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
                        }}
                      >
                        <Icon name="eye" size={15} />
                      </button>
                    </span>
                  </>
                )}
                <span>{t(lang, "billDayLabel")}: <strong>{formatNum(Number(data.client.billDay ?? 1), lang)}</strong></span>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 6, fontSize: 13, marginBottom: 8 }}>
                <div>{t(lang, "onuVendorLabel")}: <strong>{data.client.onuVendor || "—"}</strong></div>
                <div>{t(lang, "onuMacLabel")}: <code>{data.client.onuMac || "—"}</code></div>
                <div>{t(lang, "homeRouterVendorLabel")}: <strong>{data.client.routerMacVendor || data.client.homeRouterVendor || "—"}</strong></div>
                <div>{t(lang, "routerMacCol")}: <code>{data.client.lastCallerIdMac || "—"}</code></div>
                <div>{t(lang, "homeRouterRemoteIpLabel")}: <code>{data.client.homeRouterRemoteIp || "—"}</code></div>
                {data.sessionState?.assignedIp && (
                  <div>{lang === "bn" ? "সক্রিয় IP" : "Session IP"}: <code>{data.sessionState.assignedIp}</code></div>
                )}
                <div>{t(lang, "fiberMetersLabel")}: <strong>{data.client.fiberMetersUsed != null ? `${formatNum(Number(data.client.fiberMetersUsed), lang)} m` : "—"}</strong></div>
                <div>{lang === "bn" ? "TX পাওয়ার (dBm)" : "Tx Power (dBm)"}: <strong>{data.onu?.txPowerDbm != null ? `${formatNum(data.onu.txPowerDbm, lang)} dBm` : "—"}</strong></div>
              </div>
              {/* EPON / OLT Hardware Details */}
              <div style={{ marginTop: 8, marginBottom: 10, padding: "8px 10px", borderRadius: 8, background: "var(--bg)", border: "1px solid var(--line)", fontSize: 12.5 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 4 }}>
                  <strong>{lang === "bn" ? "EPON / OLT তথ্য" : "EPON / OLT Info"}</strong>
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    {data.onu?.disabledOnOlt && <span className="pill red">{t(lang, "disabledOnOltBadge")}</span>}
                    <Link href="/olt/" style={{ fontSize: 12 }}>{lang === "bn" ? "OLT পেজে যান →" : "Open OLT →"}</Link>
                  </div>
                </div>
                <div style={{ display: "flex", gap: 12, flexWrap: "wrap", color: "var(--muted)" }}>
                  <span>OLT: <strong style={{ color: "var(--fg)" }}>{data.onu?.oltName ?? data.connectionPath.oltName ?? "—"}</strong></span>
                  <span>PON: <strong style={{ color: "var(--fg)" }}>{data.onu?.ponPort ?? data.connectionPath.ponPort ?? "—"}</strong></span>
                  <span>ONU: <strong style={{ color: "var(--fg)" }}>{data.onu?.onuIndex != null ? `#${data.onu.onuIndex}` : "—"}</strong></span>
                  <span>Serial/MAC: <code style={{ color: "var(--fg)" }}>{data.onu?.serialNumber || data.onu?.macAddress || data.client.onuMac || "—"}</code></span>
                  {data.onu?.status && <span>Status: <strong style={{ color: "var(--fg)" }}>{data.onu.status}</strong></span>}
                </div>
              </div>
              {/* One-Click Client Router Login */}
              {(() => {
                const targetIp = data.client.homeRouterRemoteIp || data.sessionState?.assignedIp;
                return (
                  <div style={{ marginBottom: 10, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    {targetIp ? (
                      <a
                        className="sc-btn primary"
                        style={{ fontSize: 12, textDecoration: "none" }}
                        href={String(targetIp).startsWith("http") ? String(targetIp) : `http://${targetIp}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {lang === "bn" ? `রাউটার লগইন (${targetIp})` : `Router Login (${targetIp})`}
                      </a>
                    ) : (
                      <span style={{ fontSize: 12, color: "var(--muted)" }}>
                        {lang === "bn" ? "রাউটার লগইন: রিমোট বা সেশন IP পাওয়া যায়নি" : "Router Login: No remote or active session IP"}
                      </span>
                    )}
                  </div>
                );
              })()}
              {(() => {
                const rawRx = data.connectionPath.rxPowerDbm;
                const validRx = rawRx != null && Number.isFinite(rawRx) && rawRx <= 0 && rawRx >= -50;
                const rxGrade = !validRx
                  ? null
                  : rawRx > -12
                  ? { cls: "amber", label: t(lang, "rxTooStrongLabel") }
                  : rawRx >= -24
                  ? { cls: "green", label: t(lang, "rxGoodLabel") }
                  : rawRx >= -27
                  ? { cls: "amber", label: t(lang, "rxWeakLabel") }
                  : { cls: "red", label: t(lang, "rxBadLabel") };
                return (
                  <p>
                    {t(lang, "rxPowerCol")}:{" "}
                    <strong>{validRx ? `${formatNum(rawRx, lang)} dBm` : "—"}</strong>
                    {rxGrade && (
                      <span className={`pill ${rxGrade.cls}`} style={{ marginLeft: 8 }}>{rxGrade.label}</span>
                    )}
                  </p>
                );
              })()}
              {canPerm("clients.mac_bind") && (
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", margin: "8px 0", padding: "8px 10px", background: "var(--surface2)", borderRadius: 8, fontSize: 13 }}>
                  <strong>{t(lang, "macBindTitle")}:</strong>
                  {data.client.macBound ? (
                    <>
                      <span className="pill green">{data.client.macBindMode === "block" ? t(lang, "macBlockModeLabel") : t(lang, "macWarnModeLabel")}</span>
                      <button
                        type="button"
                        className="sc-btn"
                        onClick={() => quickPost(`/v1/merchant/clients/${clientId}/mac-bind`, t(lang, "unbindMacBtn"), { bind: false })}
                      >
                        {t(lang, "unbindMacBtn")}
                      </button>
                    </>
                  ) : (
                    <>
                      <select value={macBindModeDraft} onChange={(e) => setMacBindModeDraft(e.target.value as "warn" | "block")} style={{ minHeight: 30, fontSize: 12.5 }}>
                        <option value="warn">{t(lang, "macWarnModeLabel")}</option>
                        <option value="block">{t(lang, "macBlockModeLabel")}</option>
                      </select>
                      <button
                        type="button"
                        className="sc-btn primary"
                        onClick={() => quickPost(`/v1/merchant/clients/${clientId}/mac-bind`, t(lang, "bindMacBtn"), { bind: true, mode: macBindModeDraft })}
                      >
                        {t(lang, "bindMacBtn")}
                      </button>
                    </>
                  )}
                </div>
              )}
              <p>
                {t(lang, "sessionLabel")}: <strong>{formatStatusLabel(data.sessionState.state, lang)}</strong> ·{" "}
                {t(lang, "lastLogoutReasonLabel")}: <strong>{fmtLogoutReason(data.sessionState.terminateCause, lang)}</strong>
              </p>
              {data.opticalHistory && data.opticalHistory.length > 0 && (
                <div style={{ marginTop: 10 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>{t(lang, "opticalHistoryTitle")}</div>
                  <div className="bars" style={{ marginTop: 6, height: 64 }}>
                    {data.opticalHistory.slice(-24).map((pt, idx) => {
                      const rx = pt.rxPowerDbm ?? -40;
                      const h = Math.max(8, Math.min(58, Math.round((45 + rx) * 2)));
                      return (
                        <div key={idx} style={{ flex: 1 }} title={`${formatDateTime(pt.recordedAt, lang)} · Rx: ${formatNum(rx, lang)} dBm`}>
                          <div className="bar" style={{ height: `${h}px`, background: rx < -27 ? "var(--red)" : undefined }} />
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Identity & Documents Card (NID Preview + Photo + Docs) */}
            <div className="card">
              <h3>{t(lang, "documentsChecklistTitle")}</h3>
              {data.client.nidNumber && (
                <div style={{ fontSize: 13, marginTop: 4 }}>{t(lang, "nidNumberLabel")}: <strong>{data.client.nidNumber}</strong></div>
              )}
              {((data.client.nidDocDataUrl && String(data.client.nidDocDataUrl).startsWith("data:image/")) ||
                (data.client.tradeLicenseDocBase64 && String(data.client.tradeLicenseDocBase64).startsWith("data:image/"))) && (
                <div style={{ marginTop: 8, display: "flex", gap: 10, flexWrap: "wrap" }}>
                  {data.client.nidDocDataUrl && String(data.client.nidDocDataUrl).startsWith("data:image/") && (
                    <img
                      src={String(data.client.nidDocDataUrl)}
                      alt="NID Front"
                      style={{ maxHeight: 110, borderRadius: 8, border: "1px solid var(--line)" }}
                    />
                  )}
                  {data.client.tradeLicenseDocBase64 && String(data.client.tradeLicenseDocBase64).startsWith("data:image/") && (
                    <img
                      src={String(data.client.tradeLicenseDocBase64)}
                      alt="NID Back"
                      style={{ maxHeight: 110, borderRadius: 8, border: "1px solid var(--line)" }}
                    />
                  )}
                </div>
              )}
              <div style={{ display: "grid", gap: 10, marginTop: 10 }}>
                {([
                  ["photo", t(lang, "photoDocLabel"), data.documents.photo, "image/*"],
                  ["nid_front", lang === "bn" ? "NID সামনের অংশ" : "NID Front", data.documents.nid, "image/*,.pdf"],
                  ["nid_back", lang === "bn" ? "NID পেছনের অংশ" : "NID Back", data.documents.tradeLicense, "image/*,.pdf"],
                ] as const).map(([key, label, ok, accept]) => (
                  <div key={key} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <span>
                      {label}:{" "}
                      <span className={`pill ${ok ? "green" : "amber"}`}>
                        {ok ? t(lang, "uploadedBadge") : t(lang, "notUploadedBadge")}
                      </span>
                    </span>
                    <label className="sc-btn" style={{ cursor: "pointer" }}>
                      {t(lang, "uploadBtn")}
                      <input type="file" accept={accept} style={{ display: "none" }} onChange={(e) => uploadDoc(key, e.target.files?.[0])} />
                    </label>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div className="grid-2" style={{ marginTop: 16 }}>
            {/* Bandwidth Usage (On-Demand Real-Time SSE + 14-Day SVG Graph + Monthly Totals) */}
            <div className="card" id="section-bandwidth">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <h3 style={{ margin: 0 }}>{t(lang, "bandwidthUsageTitle")}</h3>
                {clientId && (
                  <button
                    type="button"
                    className={`sc-btn ${liveBwActive ? "primary" : ""}`}
                    style={{ fontSize: 12 }}
                    onClick={() => setLiveBwActive((v) => !v)}
                  >
                    {liveBwActive
                      ? (lang === "bn" ? "লাইভ বন্ধ করুন" : "Stop Live")
                      : (lang === "bn" ? "লাইভ ব্যান্ডউইথ দেখুন" : "Start Live Bandwidth")}
                  </button>
                )}
              </div>
              {clientId && liveBwActive ? (
                <div style={{ marginTop: 8 }}><LiveBandwidthChart clientId={clientId} lang={lang} /></div>
              ) : (
                <div style={{ marginTop: 8, padding: "10px 12px", borderRadius: 8, background: "var(--bg)", border: "1px dashed var(--line)", fontSize: 12.5, color: "var(--muted)" }}>
                  {lang === "bn"
                    ? "রিয়েল-টাইম লাইভ ব্যান্ডউইথ দেখতে \"লাইভ ব্যান্ডউইথ\" বাটনে ক্লিক করুন।"
                    : "Click \"Live Bandwidth\" to start the real-time traffic stream."}
                </div>
              )}
              {/* 14-Day Daily Usage Bar Chart */}
              {(() => {
                const days = data.usage.dailyUsage ?? [];
                const maxDayBytes = Math.max(1, ...days.map((d) => (d.downloadBytes || 0) + (d.uploadBytes || 0)));
                if (days.length === 0) return null;
                return (
                  <div style={{ marginTop: 12, padding: "10px 12px", borderRadius: 8, background: "var(--bg)", border: "1px solid var(--line)" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12, marginBottom: 6 }}>
                      <strong>{lang === "bn" ? "দৈনিক ব্যবহার (শেষ ১৪ দিন)" : "Daily Usage (Last 14 Days)"}</strong>
                      <span style={{ color: "var(--muted)" }}>
                        <span style={{ color: "var(--chart-2)" }}>■</span> {lang === "bn" ? "ডাউনলোড" : "Down"}{" "}
                        <span style={{ color: "var(--ok)" }}>■</span> {lang === "bn" ? "আপলোড" : "Up"}
                      </span>
                    </div>
                    <div style={{ display: "flex", alignItems: "flex-end", gap: 4, height: 84, paddingTop: 6 }}>
                      {days.map((d) => {
                        const dlH = Math.round(((d.downloadBytes || 0) / maxDayBytes) * 62);
                        const ulH = Math.round(((d.uploadBytes || 0) / maxDayBytes) * 62);
                        return (
                          <div
                            key={d.day}
                            style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", gap: 2 }}
                            title={`${d.day} · ↓ ${formatBytes(d.downloadBytes, lang)} · ↑ ${formatBytes(d.uploadBytes, lang)}`}
                          >
                            <div style={{ display: "flex", alignItems: "flex-end", gap: 1, height: 64, width: "100%", justifyContent: "center" }}>
                              <div style={{ width: "42%", minHeight: 2, height: `${Math.max(2, dlH)}px`, background: "var(--chart-2)", borderRadius: "2px 2px 0 0" }} />
                              <div style={{ width: "42%", minHeight: 2, height: `${Math.max(2, ulH)}px`, background: "var(--ok)", borderRadius: "2px 2px 0 0" }} />
                            </div>
                            <span style={{ fontSize: 9, color: "var(--muted)" }}>{d.day.slice(8, 10)}</span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}
              <div style={{ display: "grid", gap: 6, marginTop: 10, fontSize: 13.5 }}>
                {(data.usage.liveRxBps != null || data.usage.liveTxBps != null) && (
                  <div>
                    <strong>{t(lang, "bwLiveTrafficTitle")}:</strong>{" "}
                    Download {data.usage.liveRxBps != null ? `${formatNum(Math.round(data.usage.liveRxBps / 1000), lang)} Kbps` : "—"} ·{" "}
                    Upload {data.usage.liveTxBps != null ? `${formatNum(Math.round(data.usage.liveTxBps / 1000), lang)} Kbps` : "—"}
                  </div>
                )}
                <div><strong>{t(lang, "thisMonthLabel")}:</strong> Upload {formatBytes(data.usage.thisMonthUploadBytes, lang)} · Download {formatBytes(data.usage.thisMonthDownloadBytes, lang)}</div>
                <div><strong>{t(lang, "lastMonthLabel")}:</strong> Upload {formatBytes(data.usage.lastMonthUploadBytes, lang)} · Download {formatBytes(data.usage.lastMonthDownloadBytes, lang)}</div>
                <div><strong>{t(lang, "lifetimeLabel")}:</strong> Upload {formatBytes(data.usage.lifetimeUploadBytes, lang)} · Download {formatBytes(data.usage.lifetimeDownloadBytes, lang)}</div>
              </div>
              {totalUsage > 0 && (
                <div className="bars" style={{ marginTop: 12, height: 80 }}>
                  {[
                    { lbl: t(lang, "thisMonthLabel"), v: data.usage.thisMonthBytes },
                    { lbl: t(lang, "lastMonthLabel"), v: data.usage.lastMonthBytes },
                    { lbl: t(lang, "lifetimeLabel"), v: data.usage.lifetimeBytes },
                  ].map((b) => (
                    <div key={b.lbl} style={{ flex: 1 }}>
                      <div className="bar" style={{ height: `${Math.max(8, (b.v / totalUsage) * 70)}px` }} />
                      <div className="bar-label">{b.lbl}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Location (Hierarchy + Splitter Box + Division/District/Thana + Maps) */}
            <div className="card">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <h3 style={{ margin: 0 }}>{t(lang, "locationTitle")}</h3>
                {canPerm("clients.edit") && (
                  <button
                    type="button"
                    className="sc-btn"
                    style={{ fontSize: 12 }}
                    onClick={() => {
                      setEditAddr(String(data.client.address ?? ""));
                      const existingCoords =
                        data.client.latitude != null && data.client.longitude != null
                          ? `${data.client.latitude}, ${data.client.longitude}`
                          : String(data.client.googleMapsLink ?? "");
                      setEditLat(data.client.latitude != null ? String(data.client.latitude) : "");
                      setEditLng(data.client.longitude != null ? String(data.client.longitude) : "");
                      setEditMapsLink(existingCoords);
                      setLocPopId(String(data.client.popId ?? ""));
                      setLocZoneId(String(data.client.zoneId ?? ""));
                      setLocAreaId(String(data.client.areaId ?? ""));
                      setHwDivision(String(data.client.division ?? ""));
                      setHwDistrict(String(data.client.district ?? ""));
                      setHwThana(String(data.client.thana ?? ""));
                      setErr(null);
                      setActiveModal("location");
                    }}
                  >
                    {t(lang, "editLocationBtn")}
                  </button>
                )}
              </div>
              <p style={{ marginTop: 8 }}>
                {t(lang, "hierPathLabel")}:{" "}
                <strong>
                  {[data.client.branchName, data.client.popName, data.client.zoneName, data.client.areaName, data.client.splitterBoxName]
                    .filter(Boolean)
                    .join(" → ") || "—"}
                </strong>
              </p>
              {(data.client.division || data.client.district || data.client.thana) && (
                <p style={{ fontSize: 13 }}>{[data.client.division, data.client.district, data.client.thana].filter(Boolean).join(" / ")}</p>
              )}
              <p>{t(lang, "addressLabel")}: {data.client.address || "—"}</p>
              <p>{t(lang, "latitudeLabel")}: {data.client.latitude ?? "—"} · {t(lang, "longitudeLabel")}: {data.client.longitude ?? "—"}</p>
              {((data.client.latitude != null && data.client.longitude != null) || data.client.googleMapsLink || data.googleMapsUrl) && (
                <a
                  className="sc-btn"
                  href={
                    data.client.latitude != null && data.client.longitude != null
                      ? `https://www.google.com/maps?q=${data.client.latitude},${data.client.longitude}`
                      : String(data.client.googleMapsLink || data.googleMapsUrl)
                  }
                  target="_blank"
                  rel="noreferrer"
                >
                  {t(lang, "locationTitle")}
                </a>
              )}
            </div>
          </div>

          {/* Client Tickets History (Part 8 & Part 12) */}
          <div className="card" style={{ marginTop: 16 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "tickets")} ({formatNum(data.tickets?.length ?? 0, lang)})</h3>
              <button type="button" className="sc-btn" onClick={() => router.push(`/tickets/?clientId=${clientId}&clientName=${encodeURIComponent(data.client.name)}&pppoe=${encodeURIComponent(data.client.pppoeUsername)}`)}>
                {t(lang, "createTicketBtn")}
              </button>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{t(lang, "noCol")}</th>
                    <th>{t(lang, "topicLabel")}</th>
                    <th>{t(lang, "subjectLabel")}</th>
                    <th>{t(lang, "fiberMetersLabel")}</th>
                    <th>{t(lang, "statusCol")}</th>
                  </tr>
                </thead>
                <tbody>
                  {(data.tickets ?? []).map((tk) => (
                    <tr key={tk.id}>
                      <td><code>{tk.ticketNo}</code></td>
                      <td>{tk.topic}</td>
                      <td>
                        <div>{tk.subject}</div>
                        {tk.resolutionNote && <div style={{ fontSize: 11.5, color: "var(--green-600)" }}>✓ {tk.resolutionNote}</div>}
                      </td>
                      <td>{tk.fiberMeters != null ? `${formatNum(tk.fiberMeters, lang)} m` : "—"}</td>
                      <td><span className="pill gray">{formatStatusLabel(tk.status, lang)}</span></td>
                    </tr>
                  ))}
                  {(data.tickets?.length ?? 0) === 0 && (
                    <tr><td colSpan={5} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Payment History with Received By, Receipt & Replace */}
          <div id="section-payments" className="card" style={{ marginTop: 16 }}>
            <h3>{t(lang, "paymentHistoryTitle")}</h3>
            <div className="table-wrap" style={{ marginTop: 10 }}>
              <table>
                <thead>
                  <tr>
                    <th>{t(lang, "dateCol")}</th>
                    <th>{t(lang, "amountTakaLabel")}</th>
                    <th>{t(lang, "methodCol")}</th>
                    <th>{t(lang, "receivedByCol")}</th>
                    <th>{t(lang, "actionsCol")}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.payments.map((p) => {
                    const maxRefundablePaisa = Math.max(0, Number(p.amountPaisa) - Number(p.refundedPaisa ?? 0));
                    return (
                      <tr key={p.id}>
                        <td>{formatDateTime(p.receivedAt, lang)}</td>
                        <td>
                          <div>{formatMoney(Number(p.amountPaisa), lang)}</div>
                          {Number(p.vatPaisa ?? 0) > 0 && (
                            <div style={{ fontSize: 11.5, color: "var(--muted)" }}>
                              {t(lang, "vatLineLabel")} ({formatNum(Number(p.vatPercent ?? 0), lang)}%): {formatMoney(Number(p.vatPaisa), lang)}
                            </div>
                          )}
                          {Number(p.refundedPaisa ?? 0) > 0 && (
                            <span className="pill amber" style={{ marginTop: 2 }}>
                              {t(lang, "refundBtn")}: {formatMoney(Number(p.refundedPaisa), lang)}
                            </span>
                          )}
                        </td>
                        <td>{p.method}</td>
                        <td>{p.receivedBy ? `${p.receivedBy.name} (${p.receivedBy.role} · ${p.receivedBy.panel})` : "—"}</td>
                        <td style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                          <button type="button" className="sc-btn" onClick={() => { setReceiptPay(p); setActiveModal("receipt"); }}>{t(lang, "receiptBtn")}</button>
                          <button type="button" className="sc-btn" onClick={() => { setReplacePay(p); setReplaceTargetId(""); setReplaceReason(""); setClientSearch(""); setErr(null); setActiveModal("replace"); }}>{t(lang, "replaceBtn")}</button>
                          {canPerm("payment.refund") && maxRefundablePaisa > 0 && (
                            <button
                              type="button"
                              className="sc-btn"
                              onClick={() => {
                                setRefundPay(p);
                                setRefundAmt(String(Math.round(maxRefundablePaisa / 100)));
                                setRefundMethod("cash");
                                setRefundReason("");
                                setErr(null);
                                setActiveModal("refund");
                              }}
                            >
                              {t(lang, "refundBtn")}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {data.payments.length === 0 && <tr><td colSpan={5} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
                </tbody>
              </table>
            </div>
          </div>

          {/* Client Financial Ledger (Bill / Due / Advance only — no Balance column) */}
          <div className="card" id="section-ledger" style={{ marginTop: 16 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <h3 style={{ margin: 0 }}>{lang === "bn" ? "ক্লায়েন্ট লেজার (সম্পূর্ণ হিসাব)" : "Client Ledger"}</h3>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", fontSize: 12.5 }}>
                <span className="pill gray">{t(lang, "billBucketLabel")}: <strong>{formatMoney(data.money.billPaisa, lang)}</strong></span>
                <span className="pill red">{t(lang, "dueBucketLabel")}: <strong>{formatMoney(data.money.duePaisa, lang)}</strong></span>
                <span className="pill green">{t(lang, "advanceBucketLabel")}: <strong>{formatMoney(data.money.advancePaisa, lang)}</strong></span>
              </div>
            </div>
            <div className="table-wrap" style={{ marginTop: 10 }}>
              <table className="tbl">
                <thead>
                  <tr>
                    <th>{t(lang, "dateCol")}</th>
                    <th>{lang === "bn" ? "ধরন" : "Type"}</th>
                    <th>{lang === "bn" ? "বিবরণ" : "Description"}</th>
                    <th>{lang === "bn" ? "মাধ্যম / রেফারেন্স" : "Method / Ref"}</th>
                    <th>{lang === "bn" ? "বিল / ডেবিট" : "Charge (Debit)"}</th>
                    <th>{lang === "bn" ? "জমা / ক্রেডিট" : "Paid / Discount (Credit)"}</th>
                  </tr>
                </thead>
                <tbody>
                  {(data.ledger ?? []).length === 0 ? (
                    <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>
                  ) : (data.ledger ?? []).map((entry) => (
                    <tr key={`${entry.kind}-${entry.id}`}>
                      <td>{formatDateTime(entry.ts, lang)}</td>
                      <td>
                        <span className={`pill ${entry.kind === "invoice" ? "amber" : entry.kind === "discount" ? "blue" : "green"}`}>
                          {entry.kind === "invoice"
                            ? (lang === "bn" ? "ইনভয়েস" : "Invoice")
                            : entry.kind === "discount"
                              ? (lang === "bn" ? "ডিসকাউন্ট" : "Discount")
                              : (lang === "bn" ? "পেমেন্ট" : "Payment")}
                        </span>
                      </td>
                      <td>{entry.title}</td>
                      <td>{entry.methodOrRef || "—"}</td>
                      <td style={{ color: entry.direction === "debit" ? "var(--red)" : undefined }}>
                        {entry.direction === "debit" ? formatMoney(entry.amountPaisa, lang) : "—"}
                      </td>
                      <td style={{ color: entry.direction === "credit" ? "var(--green-600)" : undefined }}>
                        {entry.direction === "credit" ? formatMoney(entry.amountPaisa, lang) : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Client Notes */}
          <div className="card" style={{ marginTop: 16 }}>
            <h3>{t(lang, "clientNotesTitle")}</h3>
            <form onSubmit={addNote} className="toolbar" style={{ marginTop: 10 }}>
              <select value={noteType} onChange={(e) => setNoteType(e.target.value as typeof noteType)}>
                <option value="payment_date">{t(lang, "note_payment_date")}</option>
                <option value="onu_recovery">{t(lang, "note_onu_recovery")}</option>
                <option value="complain">{t(lang, "note_complain")}</option>
                <option value="feedback">{t(lang, "note_feedback")}</option>
                <option value="information">{t(lang, "note_information")}</option>
                <option value="others">{t(lang, "note_others")}</option>
              </select>
              <input required placeholder={t(lang, "noteLabel")} value={noteBody} onChange={(e) => setNoteBody(e.target.value)} />
              <button type="submit" className="sc-btn primary">{t(lang, "addNoteBtn")}</button>
            </form>
            <div style={{ display: "grid", gap: 6, marginTop: 8 }}>
              {data.clientNotes.map((n) => (
                <div key={n.id} style={{ padding: "8px 10px", border: "1px solid var(--line)", borderRadius: 8, fontSize: 13.5 }}>
                  <span className="pill gray" style={{ marginRight: 8 }}>{t(lang, `note_${n.noteType}` as "note_others")}</span>
                  <span>{n.body}</span>
                  <span style={{ color: "var(--muted)", marginLeft: 8, fontSize: 12 }}>
                    {n.createdByName ?? ""} · {formatDateTime(n.createdAt, lang)}
                  </span>
                </div>
              ))}
              {data.clientNotes.length === 0 && <div style={{ color: "var(--muted)", fontSize: 13 }}>{t(lang, "noData")}</div>}
            </div>
          </div>

          {/* Session / IP Log & Client Activity History */}
          <div className="grid-2" style={{ marginTop: 16 }}>
            <div id="section-ip" className="card">
              <h3>{t(lang, "ipLogBtn")}</h3>
              <div className="table-wrap" style={{ marginTop: 10 }}>
                <table>
                  <thead>
                    <tr><th>IP</th><th>MAC</th><th>{t(lang, "dateCol")}</th><th>{t(lang, "lastLogoutReasonLabel")}</th></tr>
                  </thead>
                  <tbody>
                    {ipLogs.map((s) => (
                      <tr key={s.id}>
                        <td><code>{s.assignedIp ?? "—"}</code></td>
                        <td><code>{s.macAddress ?? "—"}</code></td>
                        <td style={{ fontSize: 12 }}>{formatDateTime(s.startedAt, lang)}</td>
                        <td>{fmtLogoutReason(s.terminateCause, lang)}</td>
                      </tr>
                    ))}
                    {ipLogs.length === 0 && <tr><td colSpan={4} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
                  </tbody>
                </table>
              </div>
            </div>

            <div id="section-activity" className="card">
              <h3>{t(lang, "activityHistoryTitle")}</h3>
              <div className="table-wrap" style={{ marginTop: 10 }}>
                <table>
                  <thead>
                    <tr><th>{t(lang, "dateCol")}</th><th>{t(lang, "actionsCol")}</th></tr>
                  </thead>
                  <tbody>
                    {(data.activities ?? []).map((a) => (
                      <tr key={a.id}>
                        <td style={{ fontSize: 12 }}>{formatDateTime(a.createdAt, lang)}</td>
                        <td><code>{a.action}</code></td>
                      </tr>
                    ))}
                    {(data.activities ?? []).length === 0 && <tr><td colSpan={2} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </>
      )}

      {/* Recharge Modal (shared full variant engine: Partial, Overpay, Voucher+VAT, Same-Month Advance) */}
      {activeModal === "recharge" && data && clientId && (
        <RechargeModal
          client={{
            id: clientId,
            code: data.client.code ? String(data.client.code) : undefined,
            name: String(data.client.name),
            phone: data.client.phone ? String(data.client.phone) : undefined,
            packageName: data.client.packageName ? String(data.client.packageName) : undefined,
            pppoeUsername: data.client.pppoeUsername ? String(data.client.pppoeUsername) : null,
            isMacUser: Boolean(data.client.isMacUser),
            macAddress: data.client.macAddress ? String(data.client.macAddress) : null,
            isOnline: Boolean(data.client.isOnline),
            status: data.client.status ? String(data.client.status) : undefined,
            billDay: data.client.billDay ? Number(data.client.billDay) : undefined,
            monthlyBillPaisa: Math.max(0, Number(data.client.packagePricePaisa) - Number(data.client.discountPaisa ?? 0)),
            duePaisa: data.money.duePaisa,
            advancePaisa: data.money.advancePaisa,
            expiresOn: data.client.expiresOn ? String(data.client.expiresOn) : null,
            rechargedMonths: data.rechargedMonths ?? [],
          }}
          lang={lang}
          receivedByName={me?.name ?? "Staff"}
          partialDueCapPaisa={Number((me as { partialDueCapPaisa?: number } | null)?.partialDueCapPaisa ?? 20000)}
          onClose={() => setActiveModal(null)}
          onSuccess={(res) => {
            setNotice(
              res
                ? `${formatMoney(res.totalCollectedPaisa, lang)} · ${res.billingMonth} · ${res.method} · ${res.receivedByName ?? (me?.name ?? "")} · ${t(lang, "expireDate")}: ${formatDisplayDate(res.newExpiresOn, lang)}`
                : `${t(lang, "rechargeBtn")} ✓`,
            );
            load(clientId);
          }}
        />
      )}

      {/* Due / Promise Date Modal */}
      {activeModal === "due" && data && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "duePromiseTitle")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setActiveModal(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              try {
                if (Number(amt) > 0) {
                  await api("/v1/merchant/billing/collect-v2", {
                    method: "POST",
                    headers: { "idempotency-key": `prof-due-${clientId}-${Date.now()}` },
                    json: { clientId, amountTaka: Number(amt), method, mode: "due", ...(promiseDate ? { promiseDate } : {}) },
                  });
                } else if (promiseDate) {
                  await api(`/v1/merchant/clients/${clientId}/promise`, { method: "POST", json: { date: promiseDate } });
                }
                setActiveModal(null);
                setNotice(`${t(lang, "dueBucketLabel")} ✓`);
                load(clientId!);
              } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
            }}>
              <label>{t(lang, "amountTakaLabel")}<input type="number" min="0" value={amt} onChange={(e) => setAmt(e.target.value)} /></label>
              <label>{t(lang, "promiseDateCol")}<DateInput value={promiseDate} onChange={setPromiseDate} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setActiveModal(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "collectDueOnlyBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Advance Modal (Deposit Advance with Auto Months/Days + Apply Advance) */}
      {activeModal === "advance" && data && (() => {
        const monthlyBillPaisa = Math.max(0, Number(data.client.packagePricePaisa) - Number(data.client.discountPaisa ?? 0));
        const draftAmtPaisa = Math.max(0, Math.round((Number(amt) || 0) * 100));
        const previewPool = advMode === "deposit" ? data.money.advancePaisa + draftAmtPaisa : draftAmtPaisa;
        const cov = calculateAdvanceCoverage(previewPool, monthlyBillPaisa);
        return (
          <div className="modal-backdrop">
            <div className="modal-card" onClick={(e) => e.stopPropagation()}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                <h3 style={{ margin: 0 }}>{advMode === "deposit" ? t(lang, "depositAdvanceMode") : t(lang, "applyAdvanceMode")}</h3>
                <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setActiveModal(null)} aria-label={t(lang, "cancel")}>×</button>
              </div>
              <div style={{ display: "flex", gap: 6, marginBottom: 12 }}>
                <button type="button" className={`sc-btn ${advMode === "deposit" ? "primary" : ""}`} onClick={() => { setAdvMode("deposit"); if (!amt || Number(amt) <= 0) setAmt("500"); }}>
                  {t(lang, "depositAdvanceMode")}
                </button>
                <button type="button" className={`sc-btn ${advMode === "apply" ? "primary" : ""}`} disabled={data.money.advancePaisa <= 0} onClick={() => { setAdvMode("apply"); setAmt(String(data.money.advancePaisa / 100)); }}>
                  {t(lang, "applyAdvanceMode")}
                </button>
              </div>
              {advMode === "deposit" ? (
                <form className="form" onSubmit={async (e) => {
                  e.preventDefault();
                  try {
                    const res = await api<{ monthsExtended: number; coverage: { months: number; days: number } }>("/v1/merchant/billing/advance-deposit", {
                      method: "POST",
                      json: { clientId, amountTaka: Number(amt), method, autoRechargeWhenFull: advAutoRecharge },
                    });
                    setActiveModal(null);
                    setNotice(`${t(lang, "depositAdvanceMode")} ✓ (${formatNum(res.coverage.months, lang)} ${t(lang, "monthsUnitWord")} ${formatNum(res.coverage.days, lang)} ${t(lang, "daysUnitWord")})`);
                    load(clientId!);
                  } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
                }}>
                  <label>{t(lang, "amountTakaLabel")}<input type="number" min="1" required value={amt} onChange={(e) => setAmt(e.target.value)} /></label>
                  <div className="notice" style={{ fontSize: 12.5 }}>
                    <div><strong>{t(lang, "autoCalcPreviewLabel")}:</strong> {formatNum(cov.months, lang)} {t(lang, "monthsUnitWord")} {formatNum(cov.days, lang)} {t(lang, "daysUnitWord")}</div>
                    {!cov.fullBillAccumulated && <div style={{ color: "var(--muted)", marginTop: 4 }}>{t(lang, "holdsUntilFullBillNote")}</div>}
                  </div>
                  <label style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <input type="checkbox" style={{ width: "auto" }} checked={advAutoRecharge} onChange={(e) => setAdvAutoRecharge(e.target.checked)} />
                    <span>{t(lang, "autoRechargeFullCheck")}</span>
                  </label>
                  <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                    <button type="button" className="sc-btn" onClick={() => setActiveModal(null)}>{t(lang, "cancel")}</button>
                    <button type="submit" className="sc-btn primary">{t(lang, "depositAdvanceMode")}</button>
                  </div>
                </form>
              ) : (
                <form className="form" onSubmit={async (e) => {
                  e.preventDefault();
                  try {
                    await api("/v1/merchant/billing/advance-apply", {
                      method: "POST",
                      json: { clientId, target: advTarget, amountTaka: Number(amt) },
                    });
                    setActiveModal(null);
                    setNotice(`${t(lang, "advanceApplyTitle")} ✓`);
                    load(clientId!);
                  } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
                }}>
                  <label>{t(lang, "applyTargetLabel")}
                    <select value={advTarget} onChange={(e) => setAdvTarget(e.target.value as "bill" | "due")}>
                      <option value="bill">{t(lang, "applyToBillOption")}</option>
                      <option value="due">{t(lang, "applyToDueOption")}</option>
                    </select>
                  </label>
                  <label>{t(lang, "amountTakaLabel")}<input type="number" min="1" max={data.money.advancePaisa / 100} required value={amt} onChange={(e) => setAmt(e.target.value)} /></label>
                  <div className="notice" style={{ fontSize: 12.5 }}>
                    <strong>{t(lang, "autoCalcPreviewLabel")}:</strong> {formatNum(cov.months, lang)} {t(lang, "monthsUnitWord")} {formatNum(cov.days, lang)} {t(lang, "daysUnitWord")}
                  </div>
                  <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                    <button type="button" className="sc-btn" onClick={() => setActiveModal(null)}>{t(lang, "cancel")}</button>
                    <button type="submit" className="sc-btn primary">{t(lang, "applyAdvanceBtn")}</button>
                  </div>
                </form>
              )}
            </div>
          </div>
        );
      })()}

      {/* Discount Modal */}
      {activeModal === "discount" && data && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "discountTitle")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setActiveModal(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <p style={{ fontSize: 13, color: "var(--muted)" }}>{t(lang, "yourDiscountCapLabel")}: {formatMoney(maxDiscCap, lang)}</p>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              try {
                await api("/v1/merchant/billing/discount", {
                  method: "POST",
                  json: { clientId, discountType: discType, amountTaka: Number(amt) },
                });
                setActiveModal(null);
                setNotice(`${t(lang, "discountTitle")} ✓`);
                load(clientId!);
              } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
            }}>
              <label>{t(lang, "typeCol")}
                <select value={discType} onChange={(e) => setDiscType(e.target.value as "this_month" | "permanent")}>
                  <option value="this_month">{t(lang, "thisMonthType")}</option>
                  <option value="permanent">{t(lang, "permanentType")}</option>
                </select>
              </label>
              <label>{t(lang, "amountTakaLabel")}<input type="number" min="1" required value={amt} onChange={(e) => setAmt(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setActiveModal(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "applyDiscountBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Transfer Modal */}
      {activeModal === "transfer" && data && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "transferTitle")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setActiveModal(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              try {
                await api(`/v1/merchant/clients/${clientId}/transfer`, {
                  method: "POST",
                  json: {
                    ...(targetResellerId ? { resellerId: targetResellerId === "__merchant__" ? null : targetResellerId } : {}),
                    ...(targetPopId || targetZoneId || targetAreaId ? {
                      popId: targetPopId || null,
                      zoneId: targetZoneId || null,
                      areaId: targetAreaId || null,
                    } : {}),
                    ...(transferReason ? { reason: transferReason } : {}),
                  },
                });
                setActiveModal(null);
                setNotice(`${t(lang, "transferTitle")} ✓`);
                load(clientId!);
              } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
            }}>
              <div className="banner" style={{ marginBottom: 10, fontSize: 12.5 }}>
                <div>{t(lang, "transferCarryNote")}</div>
                <div style={{ marginTop: 4 }}>
                  {t(lang, "dueCard")}: <strong>{formatMoney(data.money.duePaisa, lang)}</strong> ·{" "}
                  {t(lang, "advanceBucketLabel")}: <strong>{formatMoney(data.money.advancePaisa, lang)}</strong>
                </div>
              </div>
              <label>{t(lang, "targetResellerLabel")}
                <select value={targetResellerId} onChange={(e) => setTargetResellerId(e.target.value)}>
                  <option value="">—</option>
                  <option value="__merchant__">Merchant (Direct)</option>
                  {resellers.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                </select>
              </label>
              <label>{t(lang, "popLabel")}
                <select value={targetPopId} onChange={(e) => { setTargetPopId(e.target.value); setTargetZoneId(""); setTargetAreaId(""); }}>
                  <option value="">—</option>
                  {pops.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
              <label>{t(lang, "targetZoneLabel")}
                <select value={targetZoneId} disabled={!targetPopId} onChange={(e) => { setTargetZoneId(e.target.value); setTargetAreaId(""); }}>
                  <option value="">—</option>
                  {zones.filter((z) => z.popId === targetPopId).map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
                </select>
              </label>
              <label>{t(lang, "areaLabel")}
                <select value={targetAreaId} disabled={!targetZoneId} onChange={(e) => setTargetAreaId(e.target.value)}>
                  <option value="">—</option>
                  {areas.filter((a) => a.zoneId === targetZoneId).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </label>
              <label>{t(lang, "noteLabel")}<input value={transferReason} onChange={(e) => setTransferReason(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setActiveModal(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "transferBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Payment Replace Modal */}
      {activeModal === "replace" && replacePay && data && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(620px, 96vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "paymentReplaceTitle")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setActiveModal(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <div className="wiz-grid" style={{ marginTop: 10 }}>
              <div className="card">
                <div className="label">{t(lang, "wrongClientLabel")}</div>
                <strong>{data.client.name}</strong>
                <div>{formatMoney(Number(replacePay.amountPaisa), lang)} · {replacePay.method}</div>
              </div>
              <div className="card">
                <div className="label">{t(lang, "correctClientLabel")}</div>
                <input placeholder={t(lang, "searchShortPlaceholder")} value={clientSearch} onChange={(e) => setClientSearch(e.target.value)} />
                <select value={replaceTargetId} onChange={(e) => setReplaceTargetId(e.target.value)} style={{ marginTop: 6, width: "100%" }}>
                  <option value="">{t(lang, "selectShort")}</option>
                  {targetClients.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name} ({c.pppoeUsername})</option>)}
                </select>
              </div>
            </div>
            <p style={{ fontSize: 12.5, color: "var(--muted)", marginTop: 8 }}>{t(lang, "extraToAdvanceNote")}</p>
            <form className="form" style={{ marginTop: 8 }} onSubmit={async (e) => {
              e.preventDefault();
              try {
                await api(`/v1/merchant/payments/${replacePay.id}/replace`, {
                  method: "POST",
                  json: { targetClientId: replaceTargetId, reason: replaceReason },
                });
                setActiveModal(null);
                setNotice(`${t(lang, "paymentReplaceTitle")} ✓`);
                load(clientId!);
              } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
            }}>
              <label>{t(lang, "replaceReasonLabel")}<input required minLength={3} value={replaceReason} onChange={(e) => setReplaceReason(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setActiveModal(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary" disabled={!replaceTargetId || replaceReason.trim().length < 3}>{t(lang, "replaceBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Receipt Modal */}
      {activeModal === "receipt" && receiptPay && data && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "receiptBtn")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setActiveModal(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <p><strong>{data.client.name}</strong> ({data.client.code})</p>
            {Number(receiptPay.vatPaisa ?? 0) > 0 && (
              <>
                <p>{t(lang, "subtotalLineLabel")}: {formatMoney(Number(receiptPay.amountPaisa) - Number(receiptPay.vatPaisa ?? 0), lang)}</p>
                <p>{t(lang, "vatLineLabel")} ({formatNum(Number(receiptPay.vatPercent ?? 0), lang)}%): {formatMoney(Number(receiptPay.vatPaisa ?? 0), lang)}</p>
              </>
            )}
            <p>{t(lang, "amountTakaLabel")}: <strong>{formatMoney(Number(receiptPay.amountPaisa), lang)}</strong></p>
            {Number(receiptPay.refundedPaisa ?? 0) > 0 && (
              <p style={{ color: "var(--amber)" }}>{t(lang, "refundBtn")}: {formatMoney(Number(receiptPay.refundedPaisa), lang)}</p>
            )}
            <p>{t(lang, "methodCol")}: {receiptPay.method} {receiptPay.trxId ? `· ${receiptPay.trxId}` : ""}</p>
            <p>{t(lang, "receivedByCol")}: {receiptPay.receivedBy ? `${receiptPay.receivedBy.name} (${receiptPay.receivedBy.role} · ${receiptPay.receivedBy.panel})` : "—"}</p>
            <p>{t(lang, "dateCol")}: {formatDateTime(receiptPay.receivedAt, lang)}</p>
            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 10 }}>
              <button type="button" className="sc-btn primary" onClick={() => setActiveModal(null)}>{t(lang, "closeBtn")}</button>
            </div>
          </div>
        </div>
      )}

      {/* Payment Refund Modal */}
      {activeModal === "refund" && refundPay && data && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "refundModalTitle")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setActiveModal(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <p style={{ fontSize: 13, color: "var(--muted)" }}>
              <strong>{data.client.name}</strong> · {formatMoney(Number(refundPay.amountPaisa) - Number(refundPay.refundedPaisa ?? 0), lang)}
            </p>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              try {
                await api(`/v1/merchant/payments/${refundPay.id}/refund`, {
                  method: "POST",
                  json: {
                    amountTaka: Number(refundAmt),
                    method: refundMethod,
                    reason: refundReason.trim(),
                  },
                });
                setActiveModal(null);
                setNotice(`${t(lang, "refundModalTitle")} ✓`);
                load(clientId!);
              } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
            }}>
              <label>{t(lang, "amountTakaLabel")}
                <input
                  type="number"
                  min={1}
                  max={Math.max(1, Math.round((Number(refundPay.amountPaisa) - Number(refundPay.refundedPaisa ?? 0)) / 100))}
                  required
                  value={refundAmt}
                  onChange={(e) => setRefundAmt(e.target.value)}
                />
              </label>
              <label>{t(lang, "refundMethodLabel")}
                <select value={refundMethod} onChange={(e) => setRefundMethod(e.target.value as typeof refundMethod)}>
                  <option value="cash">{t(lang, "cashMethod")}</option>
                  <option value="bkash">{t(lang, "bkashMethod")}</option>
                  <option value="nagad">{t(lang, "nagadMethod")}</option>
                  <option value="bank">Bank</option>
                  <option value="gateway">Gateway</option>
                </select>
              </label>
              <label>{t(lang, "refundReasonLabel")}
                <input required minLength={3} value={refundReason} onChange={(e) => setRefundReason(e.target.value)} />
              </label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setActiveModal(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "refundBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Expire Extension Modal */}
      {activeModal === "extend" && data && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "extendExpireBtn")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setActiveModal(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              await quickPost("/v1/merchant/billing/extend-expire", t(lang, "extendExpireBtn"), { clientId, days: Number(extendDays) });
              setActiveModal(null);
            }}>
              <label>{t(lang, "daysLabel")} (1–3)<input type="number" min={1} max={3} required value={extendDays} onChange={(e) => setExtendDays(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setActiveModal(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "confirmActionBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Package Change Modal */}
      {activeModal === "package" && data && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "packageChangeBtn")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setActiveModal(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              await quickPost(`/v1/merchant/clients/${clientId}/package-change`, t(lang, "packageChangeBtn"), { packageId: newPkgId, waiveDifference: waiveDiff });
              setActiveModal(null);
            }}>
              <div style={{ fontSize: 12.5, color: "var(--muted)" }}>
                {data.client.routerId
                  ? `${t(lang, "mikrotikRouter")}: ${String(data.client.routerName ?? "—")}`
                  : `${t(lang, "ownerLabel")}: ${String(data.client.ownerName ?? "Merchant")}`}
              </div>
              <label>{t(lang, "packageLabel")}
                <select required value={newPkgId} onChange={(e) => setNewPkgId(e.target.value)}>
                  <option value="">{t(lang, "selectShort")}</option>
                  {(data.eligiblePackages ?? []).map((p) => (
                    <option key={p.id} value={p.id}>{p.name} ({formatMoney(p.pricePaisa, lang)})</option>
                  ))}
                </select>
              </label>
              {(data.eligiblePackages ?? []).length === 0 && (
                <div style={{ fontSize: 12.5, color: "var(--amber)" }}>
                  {data.client.routerId ? t(lang, "noRouterSyncedPackagesMsg") : t(lang, "noOwnerPermittedPackagesMsg")}
                </div>
              )}
              {me?.role === "merchant" && (
                <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <input type="checkbox" checked={waiveDiff} onChange={(e) => setWaiveDiff(e.target.checked)} />
                  <span>{t(lang, "waiveDiffLabel")}</span>
                </label>
              )}
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setActiveModal(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary" disabled={!newPkgId}>{t(lang, "confirmActionBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* PPPoE Password Reveal & Change Modal */}
      {activeModal === "password" && data && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "pppoePassBtn")}: {data.client.pppoeUsername}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setActiveModal(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 12 }}>
              <code>{revealedPass ?? "••••••"}</code>
              <button type="button" className="sc-btn" onClick={async () => {
                try {
                  const res = await api<{ password: string }>(`/v1/merchant/clients/${clientId}/password:reveal`, { method: "POST" });
                  setRevealedPass(res.password);
                } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
              }}>{t(lang, "revealPassBtn")}</button>
            </div>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              await quickPost(`/v1/merchant/clients/${clientId}/pppoe-password`, t(lang, "changePassBtn"), { newPassword: newPppoePass });
              setActiveModal(null);
            }}>
              <label>{t(lang, "newPasswordLabel")}
                <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                  <input required type={showNewPppoePass ? "text" : "password"} autoComplete="new-password" minLength={4} value={newPppoePass} onChange={(e) => setNewPppoePass(e.target.value)} style={{ width: "100%", paddingRight: 36 }} />
                  <button type="button" aria-label={showNewPppoePass ? "Hide" : "Show"} onClick={() => setShowNewPppoePass((v) => !v)} style={{ position: "absolute", right: 8, background: "transparent", border: 0, cursor: "pointer", padding: 2, fontSize: 15, color: "var(--muted)" }}><Icon name={showNewPppoePass ? "eyeOff" : "eye"} size={16} /></button>
                </div>
              </label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setActiveModal(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "changePassBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Bill Cycle / Date Change Modal */}
      {activeModal === "cycle" && data && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "billCycleBtn")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setActiveModal(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              await quickPost("/v1/merchant/billing/cycle-change", t(lang, "billCycleBtn"), { clientId, newBillDay: Number(cycleDay), waiveGapCharge: waiveDiff });
              setActiveModal(null);
            }}>
              <label>{t(lang, "dayOfMonthLabel")}<input type="number" min={1} max={31} required value={cycleDay} onChange={(e) => setCycleDay(e.target.value)} /></label>
              {me?.role === "merchant" && (
                <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <input type="checkbox" checked={waiveDiff} onChange={(e) => setWaiveDiff(e.target.checked)} />
                  <span>{t(lang, "waiveDiffLabel")}</span>
                </label>
              )}
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setActiveModal(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Basic Profile Edit Modal (Header Section Only) */}
      {activeModal === "edit" && data && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(540px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "editBtn")} — {data.client.code} · {data.client.name}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setActiveModal(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="wiz-grid" onSubmit={async (e) => {
              e.preventDefault();
              setErr(null);
              try {
                await api(`/v1/merchant/clients/${clientId}`, {
                  method: "PATCH",
                  json: {
                    name: editFullName.trim(),
                    ...(editPhone.trim() ? { phone: editPhone.trim() } : {}),
                    altPhone: editAltPhone.trim() || null,
                    email: editEmail.trim() || null,
                    ...(data.client.isMacUser
                      ? { macAddress: editPppoeOrMac.trim() || null }
                      : {
                          pppoeUsername: editPppoeOrMac.trim(),
                          ...(newPppoePass.trim() ? { pppoePassword: newPppoePass.trim() } : {}),
                        }),
                    notes: editNotes.trim() || null,
                  },
                });
                setActiveModal(null);
                setNotice(`${t(lang, "editBtn")} ✓`);
                load(clientId!);
              } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
            }}>
              <label className="wiz-field">
                <span>{t(lang, "fullName")} *</span>
                <input required value={editFullName} onChange={(e) => setEditFullName(e.target.value)} />
              </label>
              <label className="wiz-field">
                <span>{t(lang, "phone")}</span>
                <input value={editPhone} placeholder="01XXXXXXXXX" onChange={(e) => setEditPhone(e.target.value)} />
              </label>
              {data.client.isMacUser ? (
                <label className="wiz-field">
                  <span>{t(lang, "macAddress")} *</span>
                  <input required value={editPppoeOrMac} placeholder="AA:BB:CC:DD:EE:FF" onChange={(e) => setEditPppoeOrMac(e.target.value)} />
                </label>
              ) : (
                <>
                  <label className="wiz-field">
                    <span>{t(lang, "pppoeUsername")} *</span>
                    <input required value={editPppoeOrMac} onChange={(e) => setEditPppoeOrMac(e.target.value)} />
                  </label>
                  <label className="wiz-field">
                    <span>{t(lang, "pppoePassword")}</span>
                    <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                      <input
                        type={showNewPppoePass ? "text" : "password"}
                        minLength={1}
                        placeholder={t(lang, "optionalKeepPassPlaceholder")}
                        value={newPppoePass}
                        onChange={(e) => setNewPppoePass(e.target.value)}
                        style={{ width: "100%", paddingRight: 32 }}
                      />
                      <button
                        type="button"
                        onClick={() => setShowNewPppoePass((v) => !v)}
                        style={{ position: "absolute", right: 8, background: "none", border: 0, cursor: "pointer", padding: 0 }}
                      >
                        <Icon name={showNewPppoePass ? "eyeOff" : "eye"} size={16} />
                      </button>
                    </div>
                  </label>
                </>
              )}
              <label className="wiz-field">
                <span>{t(lang, "altPhoneLabel")}</span>
                <input value={editAltPhone} onChange={(e) => setEditAltPhone(e.target.value)} />
              </label>
              <label className="wiz-field">
                <span>{t(lang, "emailLabel")}</span>
                <input type="email" value={editEmail} onChange={(e) => setEditEmail(e.target.value)} />
              </label>
              <label className="wiz-field full">
                <span>{t(lang, "notesLabel")}</span>
                <input value={editNotes} onChange={(e) => setEditNotes(e.target.value)} />
              </label>
              <div className="wiz-field full" style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexDirection: "row" }}>
                <button type="button" className="sc-btn" onClick={() => setActiveModal(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Edit Location Modal */}
      {activeModal === "location" && data && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "editLocationBtn")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setActiveModal(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              try {
                const parsedFromLink = parseLatLngPair(editMapsLink);
                const finalLat = editLat.trim() ? Number(editLat.trim()) : parsedFromLink ? Number(parsedFromLink.lat) : null;
                const finalLng = editLng.trim() ? Number(editLng.trim()) : parsedFromLink ? Number(parsedFromLink.lng) : null;
                const autoMapLink =
                  editMapsLink.trim() && !parseLatLngPair(editMapsLink) && editMapsLink.trim().startsWith("http")
                    ? editMapsLink.trim()
                    : finalLat != null && finalLng != null
                      ? `https://www.google.com/maps?q=${finalLat},${finalLng}`
                      : editMapsLink.trim() || null;

                await api(`/v1/merchant/clients/${clientId}`, {
                  method: "PATCH",
                  json: {
                    ...(canPerm("clients.edit.zone") ? {
                      popId: locPopId || null,
                      zoneId: locZoneId || null,
                      areaId: locAreaId || null,
                    } : {}),
                    address: editAddr || null,
                    division: hwDivision.trim() || null,
                    district: hwDistrict.trim() || null,
                    thana: hwThana.trim() || null,
                    latitude: Number.isFinite(finalLat) ? finalLat : null,
                    longitude: Number.isFinite(finalLng) ? finalLng : null,
                    googleMapsLink: autoMapLink,
                  },
                });
                setActiveModal(null);
                setNotice(`${t(lang, "editLocationBtn")} ✓`);
                load(clientId!);
              } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
            }}>
              <label>{t(lang, "popLabel")}
                <select value={locPopId} disabled={!canPerm("clients.edit.zone")} onChange={(e) => { setLocPopId(e.target.value); setLocZoneId(""); setLocAreaId(""); }}>
                  <option value="">—</option>
                  {pops.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
              <label>{t(lang, "zoneLabel")}
                <select value={locZoneId} disabled={!canPerm("clients.edit.zone") || !locPopId} onChange={(e) => { setLocZoneId(e.target.value); setLocAreaId(""); }}>
                  <option value="">—</option>
                  {zones.filter((z) => z.popId === locPopId).map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
                </select>
              </label>
              <label>{t(lang, "areaLabel")}
                <select value={locAreaId} disabled={!canPerm("clients.edit.zone") || !locZoneId} onChange={(e) => setLocAreaId(e.target.value)}>
                  <option value="">—</option>
                  {areas.filter((a) => a.zoneId === locZoneId).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </label>
              <label>{t(lang, "addressLabel")}<input value={editAddr} onChange={(e) => setEditAddr(e.target.value)} /></label>
              <label>{lang === "bn" ? "বিভাগ" : "Division"}
                <select
                  value={hwDivision}
                  onChange={(e) => {
                    setHwDivision(e.target.value);
                    setHwDistrict("");
                    setHwThana("");
                  }}
                >
                  <option value="">—</option>
                  {hwDivision && !BD_DIVISIONS.some((d) => d.name.toLowerCase() === hwDivision.toLowerCase()) && (
                    <option value={hwDivision}>{hwDivision}</option>
                  )}
                  {BD_DIVISIONS.map((d) => (
                    <option key={d.id} value={d.name}>
                      {lang === "bn" ? d.bn_name : d.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>{lang === "bn" ? "জেলা" : "District"}
                <select
                  value={hwDistrict}
                  disabled={!hwDivision}
                  onChange={(e) => {
                    setHwDistrict(e.target.value);
                    setHwThana("");
                  }}
                >
                  <option value="">—</option>
                  {(() => {
                    const list = getDistrictsForDivision(hwDivision);
                    return (
                      <>
                        {hwDistrict && !list.some((d) => d.name.toLowerCase() === hwDistrict.toLowerCase()) && (
                          <option value={hwDistrict}>{hwDistrict}</option>
                        )}
                        {list.map((d) => (
                          <option key={d.id} value={d.name}>
                            {lang === "bn" ? d.bn_name : d.name}
                          </option>
                        ))}
                      </>
                    );
                  })()}
                </select>
              </label>
              <label>{lang === "bn" ? "থানা / উপজেলা" : "Thana / Upazila"}
                <select
                  value={hwThana}
                  disabled={!hwDistrict}
                  onChange={(e) => setHwThana(e.target.value)}
                >
                  <option value="">—</option>
                  {(() => {
                    const list = getThanasForDistrict(hwDistrict, hwDivision);
                    return (
                      <>
                        {hwThana && !list.some((th) => th.name.toLowerCase() === hwThana.toLowerCase()) && (
                          <option value={hwThana}>{hwThana}</option>
                        )}
                        {list.map((th) => (
                          <option key={th.id} value={th.name}>
                            {lang === "bn" ? th.bn_name : th.name}
                          </option>
                        ))}
                      </>
                    );
                  })()}
                </select>
              </label>
              <label>{t(lang, "mapsLinkLabel")} / Lat, Lng
                <input
                  placeholder="24.36258108793081, 88.63885756112069"
                  value={editMapsLink}
                  onChange={(e) => {
                    const v = e.target.value;
                    setEditMapsLink(v);
                    const p = parseLatLngPair(v);
                    if (p) {
                      setEditLat(p.lat);
                      setEditLng(p.lng);
                    } else if (!v.trim()) {
                      setEditLat("");
                      setEditLng("");
                    }
                  }}
                />
              </label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setActiveModal(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Send SMS Modal */}
      {activeModal === "sms" && data && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "sendSmsTitle")}: {data.client.phone}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setActiveModal(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              await quickPost("/v1/merchant/sms/send", t(lang, "sendSmsTitle"), { to: data.client.phone, body: smsBody.trim(), clientId });
              setActiveModal(null);
            }}>
              <label>{t(lang, "smsMessageLabel")}<textarea rows={3} required value={smsBody} onChange={(e) => setSmsBody(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setActiveModal(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "sendSms")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* Connection & Hardware Edit Modal (PPPoE Username/Password or MAC + Hardware & Fiber) */}
      {activeModal === "hardware" && data && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(540px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "editBtn")} — {lang === "bn" ? "সংযোগ ও হার্ডওয়্যার" : "Connection Path"}</h3>
              <button type="button" className="sc-btn" onClick={() => setActiveModal(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              setErr(null);
              try {
                await api(`/v1/merchant/clients/${clientId}`, {
                  method: "PATCH",
                  json: {
                    ...(data.client.isMacUser
                      ? { macAddress: editPppoeOrMac.trim() || null }
                      : {
                          pppoeUsername: editPppoeOrMac.trim(),
                          ...(newPppoePass.trim() ? { pppoePassword: newPppoePass.trim() } : {}),
                        }),
                    fiberMetersUsed: hwFiber === "" ? null : Number(hwFiber),
                    onuVendor: hwOnuVendor.trim() || null,
                    onuMac: hwOnuMac.trim() || null,
                    homeRouterVendor: hwRouterVendor.trim() || null,
                    homeRouterRemoteIp: hwRouterRemoteIp.trim() || null,
                  },
                });
                setActiveModal(null);
                setNotice(`${t(lang, "savedMsg")}`);
                load(clientId!);
              } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
            }}>
              <div className="wiz-grid">
                {data.client.isMacUser ? (
                  <label className="full">{t(lang, "macAddress")} *<input required value={editPppoeOrMac} onChange={(e) => setEditPppoeOrMac(e.target.value)} placeholder="AA:BB:CC:DD:EE:FF" /></label>
                ) : (
                  <>
                    <label>{t(lang, "pppoeUsername")} *<input required value={editPppoeOrMac} onChange={(e) => setEditPppoeOrMac(e.target.value)} /></label>
                    <label>{t(lang, "pppoePassword")}
                      <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                        <input
                          type={showNewPppoePass ? "text" : "password"}
                          minLength={1}
                          placeholder={t(lang, "optionalKeepPassPlaceholder")}
                          value={newPppoePass}
                          onChange={(e) => setNewPppoePass(e.target.value)}
                          style={{ width: "100%", paddingRight: 32 }}
                        />
                        <button
                          type="button"
                          onClick={() => setShowNewPppoePass((v) => !v)}
                          style={{ position: "absolute", right: 8, background: "none", border: 0, cursor: "pointer", padding: 0 }}
                        >
                          <Icon name={showNewPppoePass ? "eyeOff" : "eye"} size={16} />
                        </button>
                      </div>
                    </label>
                  </>
                )}
                <label>{t(lang, "fiberMetersLabel")} (0 = return)<input type="number" min={0} value={hwFiber} onChange={(e) => setHwFiber(e.target.value)} /></label>
                <label>{t(lang, "onuVendorLabel")}<input value={hwOnuVendor} onChange={(e) => setHwOnuVendor(e.target.value)} /></label>
                <label>{t(lang, "onuMacLabel")}<input value={hwOnuMac} onChange={(e) => setHwOnuMac(e.target.value)} placeholder="AA:BB:CC:11:22:33" /></label>
                <label>{t(lang, "homeRouterVendorLabel")}<input value={hwRouterVendor} onChange={(e) => setHwRouterVendor(e.target.value)} /></label>
                <label>{t(lang, "homeRouterRemoteIpLabel")}<input value={hwRouterRemoteIp} onChange={(e) => setHwRouterRemoteIp(e.target.value)} placeholder="100.64.x.x" /></label>
              </div>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 10 }}>
                <button type="button" className="sc-btn" onClick={() => setActiveModal(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {subForm && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(680px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>
                {formKind === "btrc"
                  ? (lang === "bn" ? "BTRC গ্রাহক নিবন্ধন ফর্ম (KYC)" : "BTRC Subscriber Registration Form (KYC)")
                  : t(lang, "subscriberFormTitle")}
              </h3>
              <button type="button" className="sc-btn" onClick={() => setSubForm(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <div id="subscriber-form-printable" style={{ border: "1px solid var(--line)", borderRadius: 10, padding: 16, display: "grid", gap: 8, background: "var(--surface2)" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: "1px solid var(--line)", paddingBottom: 8 }}>
                <div>
                  <strong>
                    {formKind === "btrc"
                      ? `${subForm.ispName || "AutoNovaQ ISP"} — ${lang === "bn" ? "BTRC গ্রাহক নিবন্ধন (KYC)" : "BTRC Subscriber Registration (KYC)"}`
                      : `AutoNovaQ ISP — ${t(lang, "subscriberFormTitle")}`}
                  </strong>
                  {formKind === "btrc" && (
                    <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 2 }}>
                      {lang === "bn" ? "বাংলাদেশ টেলিযোগাযোগ নিয়ন্ত্রণ কমিশন নির্দেশিকা অনুযায়ী" : "As per Bangladesh Telecommunication Regulatory Commission (BTRC) Guidelines"}
                    </div>
                  )}
                </div>
                <code>{formatNum(subForm.code, lang)}</code>
              </div>
              <div className="wiz-grid">
                <div>{t(lang, "nameCol")}: <strong>{subForm.name}</strong></div>
                <div>{t(lang, "phone")}: <strong>{formatNum(subForm.phone, lang)}</strong></div>
                {formKind === "btrc" && (
                  <>
                    <div>{lang === "bn" ? "বিকল্প মোবাইল" : "Alt Phone"}: <strong>{subForm.altPhone ? formatNum(subForm.altPhone, lang) : "—"}</strong></div>
                    <div>{lang === "bn" ? "ইমেইল" : "Email"}: <strong>{subForm.email ?? "—"}</strong></div>
                    <div>{lang === "bn" ? "সংযোগের তারিখ" : "Connection Date"}: <strong>{subForm.connectionDate ? formatDisplayDate(subForm.connectionDate, lang) : "—"}</strong></div>
                    <div>{lang === "bn" ? "NID (শেষ ৪ সংখ্যা)" : "NID (Last 4)"}: <strong>{subForm.nidLast4 ? `****${subForm.nidLast4}` : "—"}</strong></div>
                  </>
                )}
                <div>{subForm.isMacUser ? "MAC" : "PPPoE"}: <code>{subForm.isMacUser ? (subForm.macAddress || "—") : subForm.pppoeUsername}</code></div>
                {formKind === "btrc" && (
                  <div>{lang === "bn" ? "স্ট্যাটিক IP" : "Static IP"}: <code>{subForm.staticIp || "Dynamic / PPPoE"}</code></div>
                )}
                <div>{t(lang, "packageLabel")}: <strong>{subForm.packageName} ({subForm.displaySpeedMbps ? `${formatNum(subForm.displaySpeedMbps, lang)} Mbps` : "—"})</strong></div>
                <div>{t(lang, "monthlyBillLabel")}: <strong>{formatMoney(subForm.pricePaisa, lang)}</strong></div>
                {formKind === "btrc" && (
                  <>
                    <div>POP / Zone / Area: <strong>{[subForm.popName, subForm.zoneName, subForm.areaName].filter(Boolean).join(" / ") || "—"}</strong></div>
                    <div>{lang === "bn" ? "বিভাগ / জেলা / থানা" : "Division / District / Thana"}: <strong>{[subForm.division, subForm.district, subForm.thana].filter(Boolean).join(" / ") || "—"}</strong></div>
                  </>
                )}
                <div>{t(lang, "addressLabel")}: <strong>{subForm.address ?? "—"}</strong></div>
              </div>
              {formKind === "btrc" && (
                <div style={{ display: "flex", justifyContent: "space-between", marginTop: 18, paddingTop: 12, borderTop: "1px dashed var(--line)", fontSize: 12 }}>
                  <span>{lang === "bn" ? "গ্রাহকের স্বাক্ষর: ____________________" : "Subscriber Signature: ____________________"}</span>
                  <span>{lang === "bn" ? "অনুমোদিত স্বাক্ষর: ____________________" : "Authorized Signature: ____________________"}</span>
                </div>
              )}
            </div>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 12 }}>
              <button type="button" className="sc-btn" onClick={() => setSubForm(null)}>{t(lang, "closeBtn")}</button>
              <button type="button" className="sc-btn primary" onClick={() => { if (typeof window !== "undefined") window.print(); }}>
                {formKind === "btrc" ? (lang === "bn" ? "BTRC ফর্ম (প্রিন্ট PDF)" : "BTRC Form (Print PDF)") : t(lang, "subscriberFormPrintBtn")}
              </button>
            </div>
          </div>
        </div>
      )}
      {activeModal === "adjustMoney" && data && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(440px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>
                {adjustKind === "due"
                  ? (lang === "bn" ? "বকেয়া (Due) এডিট" : "Edit Due")
                  : (lang === "bn" ? "অগ্রিম (Advance) এডিট" : "Edit Advance")}
              </h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setActiveModal(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              if (!clientId) return;
              const val = Number(adjustAmt);
              if (!Number.isFinite(val) || val < 0) {
                setErr(lang === "bn" ? "সঠিক পরিমাণ লিখুন (০ বা বেশি)" : "Enter a valid non-negative amount");
                return;
              }
              if (adjustReason.trim().length < 2) {
                setErr(lang === "bn" ? "কারণ লেখা বাধ্যতামূলক" : "Reason is required");
                return;
              }
              try {
                await api(`/v1/merchant/clients/${clientId}/adjust-money`, {
                  method: "POST",
                  json: adjustKind === "due"
                    ? { dueTaka: val, reason: adjustReason.trim() }
                    : { advanceTaka: val, reason: adjustReason.trim() },
                });
                setActiveModal(null);
                setNotice(`${adjustKind === "due" ? t(lang, "dueBucketLabel") : t(lang, "advanceBucketLabel")} ${lang === "bn" ? "আপডেট হয়েছে ✓" : "updated ✓"}`);
                load(clientId);
              } catch (ex) {
                setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
              }
            }}>
              <label>
                {adjustKind === "due"
                  ? (lang === "bn" ? "নতুন বকেয়া (৳) *" : "New Due (৳) *")
                  : (lang === "bn" ? "নতুন অগ্রিম (৳) *" : "New Advance (৳) *")}
                <input type="number" min="0" step="1" required value={adjustAmt} onChange={(e) => setAdjustAmt(e.target.value)} />
              </label>
              <label>
                {lang === "bn" ? "কারণ *" : "Reason *"}
                <input type="text" required minLength={2} maxLength={200} placeholder={lang === "bn" ? "যেমন: আগের হিসাব সংশোধন" : "e.g. Opening balance correction"} value={adjustReason} onChange={(e) => setAdjustReason(e.target.value)} />
              </label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setActiveModal(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
      {activeModal === "remoteTunnel" && data && clientId && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(740px, 95vw)", maxHeight: "90vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>
                {lang === "bn" ? "রিমোট রাউটার সেশন" : "Remote Router Session"} — {data.client.name}
              </h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setActiveModal(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>

            {tunnelData?.activeSession ? (() => {
              const s = tunnelData.activeSession;
              const portalPath = `/portal-expire/?pppoe=${encodeURIComponent(data.client.pppoeUsername || data.client.code)}`;
              const fullPortalUrl = typeof window !== "undefined" ? `${window.location.origin}${portalPath}` : portalPath;
              const proxyUrl = `${API_BASE}/v1/public/remote-tunnel/proxy/${s.sessionToken}/`;
              return (
                <div style={{ padding: 12, borderRadius: 10, border: "1px solid var(--line)", background: "var(--surface2)", display: "grid", gap: 8, marginBottom: 14 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <strong>{lang === "bn" ? "বর্তমান সেশন" : "Current Session"}</strong>
                    <span className={`pill ${s.status === "active" || s.status === "allowed" ? "green" : "amber"}`}>
                      {s.status === "pending"
                        ? (lang === "bn" ? "গ্রাহকের অনুমতির অপেক্ষায়" : "Waiting for Customer Consent")
                        : s.status === "allowed"
                          ? (s.agentConnected
                            ? (lang === "bn" ? "টানেল সংযুক্ত" : "Tunnel Connected")
                            : (lang === "bn" ? "Allow হয়েছে (টানেল অপেক্ষায়)" : "Allowed (Waiting for App Tunnel)"))
                          : (lang === "bn" ? "Session চলছে" : "Active Tunnel")}
                    </span>
                  </div>
                  <div style={{ fontSize: 12.5, display: "grid", gap: 6 }}>
                    <div>{lang === "bn" ? "অনুরোধকারী" : "Requested By"}: <strong>{s.requestedByName}</strong> ({s.requestedByRole})</div>
                    <div>
                      Gateway IP:{" "}
                      {s.gatewayIp ? (
                        <code>{s.gatewayIp}</code>
                      ) : (
                        <span style={{ color: "var(--muted)" }}>
                          {lang === "bn" ? "অপেক্ষমাণ (গ্রাহক Allow করলে দেখাবে)" : "Pending (auto-detected on customer Allow)"}
                        </span>
                      )}
                      {s.routerBrand ? ` · ${s.routerBrand}` : ""}
                      {s.wifiSsid ? ` · Wi-Fi: ${s.wifiSsid}` : ""}
                    </div>
                    <div>{lang === "bn" ? "মেয়াদ শেষ" : "Expires At"}: <strong>{formatDateTime(s.expiresAt, lang)}</strong></div>
                    {s.reason && <div>{lang === "bn" ? "কারণ" : "Reason"}: {s.reason}</div>}
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <span style={{ color: "var(--muted)" }}>{lang === "bn" ? "গ্রাহক পোর্টাল লিংক:" : "Customer Consent URL:"}</span>
                      <a href={fullPortalUrl} target="_blank" rel="noreferrer" style={{ wordBreak: "break-all" }}>{fullPortalUrl}</a>
                      <button
                        type="button"
                        className="sc-btn"
                        style={{ padding: "2px 8px", minHeight: 24, fontSize: 11.5 }}
                        onClick={async () => {
                          await navigator.clipboard.writeText(fullPortalUrl);
                          setNotice(lang === "bn" ? "কনসেন্ট লিংক কপি হয়েছে ✓" : "Consent URL copied ✓");
                        }}
                      >
                        {lang === "bn" ? "কপি" : "Copy"}
                      </button>
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 4 }}>
                    {(s.status === "allowed" || s.status === "active") && (
                      <a className="sc-btn primary" href={proxyUrl} target="_blank" rel="noreferrer" style={{ textDecoration: "none" }}>
                        {lang === "bn" ? "রাউটার অ্যাডমিন খুলুন" : "Open Router Admin"}
                      </a>
                    )}
                    <button
                      type="button"
                      className="sc-btn danger"
                      disabled={tunnelBusy}
                      onClick={async () => {
                        setTunnelBusy(true);
                        try {
                          await api(`/v1/merchant/remote-tunnel/sessions/${s.id}/end`, { method: "POST" });
                          await loadTunnel(clientId);
                        } catch (ex) {
                          setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
                        } finally {
                          setTunnelBusy(false);
                        }
                      }}
                    >
                      {lang === "bn" ? "সেশন বন্ধ করুন" : "End Session"}
                    </button>
                  </div>
                </div>
              );
            })() : (
              <form
                className="form"
                style={{ maxWidth: "100%", marginBottom: 14 }}
                onSubmit={async (e) => {
                  e.preventDefault();
                  setTunnelBusy(true);
                  setErr(null);
                  try {
                    await api(`/v1/merchant/remote-tunnel/clients/${clientId}/request`, {
                      method: "POST",
                      json: { reason: tunnelReason.trim() || undefined, ttlMinutes: Number(tunnelTtl) || 15 },
                    });
                    await loadTunnel(clientId);
                  } catch (ex) {
                    setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
                  } finally {
                    setTunnelBusy(false);
                  }
                }}
              >
                <div style={{ fontSize: 12.5, color: "var(--muted)" }}>
                  {lang === "bn"
                    ? "গ্রাহকের অ্যাপ/পোর্টালে Allow/Deny অনুরোধ যাবে। গ্রাহক Allow করলেই কেবল রাউটারের অ্যাডমিন পেজে ঢোকা যাবে।"
                    : "Sends a consent request to the customer's app/portal. Router admin access only opens after the customer taps Allow."}
                </div>
                <div className="wiz-grid">
                  <label>
                    {lang === "bn" ? "সেশনের কারণ" : "Reason / Purpose"}
                    <input value={tunnelReason} onChange={(e) => setTunnelReason(e.target.value)} placeholder={lang === "bn" ? "যেমন: Wi-Fi পাসওয়ার্ড পরিবর্তন" : "e.g. Wi-Fi password change"} />
                  </label>
                  <label>
                    {lang === "bn" ? "সময়সীমা (মিনিট)" : "Auto-Expire (minutes)"}
                    <select value={tunnelTtl} onChange={(e) => setTunnelTtl(e.target.value)}>
                      {[5, 10, 15, 30, 45, 60].map((m) => <option key={m} value={m}>{formatNum(m, lang)}m</option>)}
                    </select>
                  </label>
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end" }}>
                  <button type="submit" className="sc-btn primary" disabled={tunnelBusy}>
                    {tunnelBusy ? t(lang, "saving") : (lang === "bn" ? "অনুরোধ পাঠান" : "Request Session")}
                  </button>
                </div>
              </form>
            )}

            <div>
              <strong style={{ fontSize: 13 }}>{lang === "bn" ? "সেশন হিস্ট্রি (অপরিবর্তনীয় লগ)" : "Session History (Immutable Log)"}</strong>
              <div style={{ marginTop: 6, border: "1px solid var(--line)", borderRadius: 8, overflow: "hidden" }}>
                <table className="tbl" style={{ width: "100%", fontSize: 12.5, minWidth: 0 }}>
                  <thead>
                    <tr>
                      <th style={{ padding: "7px 8px" }}>{t(lang, "dateCol")}</th>
                      <th style={{ padding: "7px 8px" }}>{lang === "bn" ? "স্টাফ" : "Staff"}</th>
                      <th style={{ padding: "7px 8px" }}>Gateway</th>
                      <th style={{ padding: "7px 8px" }}>{t(lang, "statusCol")}</th>
                      <th style={{ padding: "7px 8px" }}>{lang === "bn" ? "বন্ধকারী" : "Ended By"}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(tunnelData?.history ?? []).length === 0 ? (
                      <tr><td colSpan={5} style={{ color: "var(--muted)", padding: "8px" }}>{t(lang, "noData")}</td></tr>
                    ) : (tunnelData?.history ?? []).map((h) => (
                      <tr key={h.id}>
                        <td style={{ padding: "7px 8px", whiteSpace: "nowrap" }}>{formatDateTime(h.createdAt, lang)}</td>
                        <td style={{ padding: "7px 8px" }}>{h.requestedByName}</td>
                        <td style={{ padding: "7px 8px" }}><code>{h.gatewayIp || "—"}</code></td>
                        <td style={{ padding: "7px 8px" }}><span className={`pill ${h.status === "active" || h.status === "allowed" ? "green" : h.status === "denied" || h.status === "expired" ? "red" : "gray"}`}>{h.status}</span></td>
                        <td style={{ padding: "7px 8px" }}>{h.endedBy || "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      )}
      {confirmAction && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(440px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{confirmAction.title}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setConfirmAction(null)} aria-label={t(lang, "cancel")}>×</button>
            </div>
            <p style={{ fontSize: 13.5, lineHeight: 1.5, margin: "8px 0 16px" }}>{confirmAction.detail}</p>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button type="button" className="sc-btn" onClick={() => setConfirmAction(null)}>{t(lang, "cancel")}</button>
              <button
                type="button"
                className="sc-btn primary"
                style={confirmAction.method === "DELETE" ? { background: "var(--red)", borderColor: "var(--red)" } : undefined}
                onClick={async () => {
                  const act = confirmAction;
                  setConfirmAction(null);
                  await quickPost(act.url, act.label, act.body, act.method);
                }}
              >
                {lang === "bn" ? "নিশ্চিত করুন" : "Confirm"}
              </button>
            </div>
          </div>
        </div>
      )}
    </Shell>
  );
}
