"use client";
import { floatMenu } from "../../lib/floatMenu";
import { Icon } from "../../components/Icon";
import { formatDisplayDate, formatMoney, formatNum } from "../../lib/format";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { CopyIdField } from "../../components/CopyIdBadge";
import { DateInput } from "../../components/DateInput";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { t } from "../../lib/i18n";

interface ResellerItem {
  id: string;
  name: string;
  email: string;
  role: string;
  parentUserId?: string | null;
  billingModel: string;
  maxExtendDays: number;
  maxDiscountPaisa: number;
  freeLineLimit: number;
  clientCount: number;
  balancePaisa: number;
  panelStatus: string;
  joinDate?: string | null;
  nextInvoiceDate?: string | null;
  extendedUntil?: string | null;
  monthlyFeePaisa?: number;
  phone?: string | null;
  address?: string | null;
  nidNumber?: string | null;
  docNid?: boolean;
  docTradeLicense?: boolean;
  docPhoto?: boolean;
  permEdit?: boolean;
  permProfile?: boolean;
  permBillingReports?: boolean;
  permClients?: boolean;
  permClientTransfer?: boolean;
  permLoginAs?: boolean;
  permCanAddOlt?: boolean;
  useOwnGateway?: boolean;
  hasOwnMikrotik?: boolean;
  permMikrotikAdd?: boolean;
  isMacPartner?: boolean;
  permCustomClientId?: boolean;
  clientIdCustomName?: string | null;
  clientIdStart?: string | null;
  clientIdPrefix?: string | null;
  promiseDays?: number;
  allowedRouterId?: string | null;
  allowedPackageIds?: string[];
  allowedOltIds?: string[];
}

export default function ResellersPage() {
  const [items, setItems] = useState<ResellerItem[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [routers, setRouters] = useState<{ id: string; name: string }[]>([]);
  const [packages, setPackages] = useState<{ id: string; name: string; pricePaisa: number; routerId?: string | null; routerIds?: string[] }[]>([]);
  const [olts, setOlts] = useState<{ id: string; name: string }[]>([]);

  // Create / Edit Reseller Modal
  const [showForm, setShowForm] = useState(false);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [openMenuUp, setOpenMenuUp] = useState(false);

  useEffect(() => {
    if (!openMenuId) return;
    const onDown = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null;
      if (!el?.closest?.("[data-reseller-menu]")) setOpenMenuId(null);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [openMenuId]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [parentId, setParentId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showResPass, setShowResPass] = useState(false);
  const [phone, setPhone] = useState("");
  const [address, setAddress] = useState("");
  const [nidNumber, setNidNumber] = useState("");
  const [maxExtendDays, setMaxExtendDays] = useState(3);
  const [freeLineLimit, setFreeLineLimit] = useState(5);
  const [maxDiscountTaka, setMaxDiscountTaka] = useState(0);

  // Documents Checklist (Point 37)
  const [docNid, setDocNid] = useState(false);
  const [docTradeLicense, setDocTradeLicense] = useState(false);
  const [docPhoto, setDocPhoto] = useState(false);

  // Permissions (Points 38–41)
  const [permEdit, setPermEdit] = useState(true);
  const [permProfile, setPermProfile] = useState(true);
  const [permBillingReports, setPermBillingReports] = useState(true);
  const [permClients, setPermClients] = useState(true);
  const [permClientTransfer, setPermClientTransfer] = useState(false);
  const [permLoginAs, setPermLoginAs] = useState(true);
  const [permCanAddOlt, setPermCanAddOlt] = useState(true);
  const [useOwnGateway, setUseOwnGateway] = useState(false);
  const [hasOwnMikrotik, setHasOwnMikrotik] = useState(false);
  const [permMikrotikAdd, setPermMikrotikAdd] = useState(false);
  const [isMacPartner, setIsMacPartner] = useState(false);
  const [permCustomClientId, setPermCustomClientId] = useState(false);
  const [clientIdCustomName, setClientIdCustomName] = useState("");
  const [clientIdStart, setClientIdStart] = useState("100");
  const [promiseDays, setPromiseDays] = useState(0);
  const [allowedRouterId, setAllowedRouterId] = useState("");
  const [allowedPackageIds, setAllowedPackageIds] = useState<string[]>([]);
  const [allowedOltIds, setAllowedOltIds] = useState<string[]>([]);

  // Collect Payment Modal (Point 44: shares live balance with Billing Reseller Due)
  const [payRow, setPayRow] = useState<ResellerItem | null>(null);
  const [payAmt, setPayAmt] = useState("");
  const [payMethod, setPayMethod] = useState<"cash" | "bkash" | "nagad" | "bank">("cash");

  // Pro-rata invoice & Date Extend Modal
  const [cycleRow, setCycleRow] = useState<ResellerItem | null>(null);
  const [cycleMode, setCycleMode] = useState<"invoice" | "extend">("invoice");
  const [cycleAmt, setCycleAmt] = useState("1000");
  const [cycleJoinDate, setCycleJoinDate] = useState(new Date().toISOString().slice(0, 10));
  const [cycleExtendDate, setCycleExtendDate] = useState("");

  const { lang, me } = useAppShell();

  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [csvPending, setCsvPending] = useState<{
    id: string;
    code: string;
    name: string;
    pppoeUsername: string;
    phone: string;
    approvalStatus: string;
    rejectionReason: string | null;
    packageName: string;
    ownerName: string | null;
  }[]>([]);

  const load = useCallback(() => {
    if (!me || me.role === "reseller" || me.role === "sub_reseller" || me.role === "retailer" || (me.role !== "merchant" && !me.permissions.includes("resellers.view"))) {
      return;
    }
    api<{ items: ResellerItem[] }>("/v1/merchant/resellers").then((r) => setItems(r.items)).catch(() => {});
    api<{ items: typeof csvPending }>("/v1/merchant/reseller-csv-pending").then((r) => setCsvPending(r.items ?? [])).catch(() => {});
    api<{ routers: typeof routers; packages: typeof packages; olts: typeof olts }>("/v1/merchant/resellers/eligible-packages")
      .then((d) => { setRouters(d.routers); setPackages(d.packages); setOlts(d.olts); })
      .catch(() => {});
  }, [me]);

  useEffect(() => { load(); }, [load]);

  const openCreate = (pId: string | null = null) => {
    setEditingId(null);
    setParentId(pId);
    setName(""); setEmail(""); setPassword(""); setPhone(""); setAddress(""); setNidNumber("");
    setMaxExtendDays(3); setFreeLineLimit(5); setMaxDiscountTaka(0);
    setDocNid(false); setDocTradeLicense(false); setDocPhoto(false);
    setPermEdit(true); setPermProfile(true); setPermBillingReports(true); setPermClients(true);
    setPermClientTransfer(false); setPermLoginAs(true); setPermCanAddOlt(true);
    setUseOwnGateway(false); setHasOwnMikrotik(false); setPermMikrotikAdd(false);
    setIsMacPartner(false); setPermCustomClientId(false); setClientIdCustomName(""); setClientIdStart("100"); setPromiseDays(0);
    setAllowedRouterId(""); setAllowedPackageIds([]); setAllowedOltIds([]);
    setErr(null);
    setShowForm(true);
  };

  const openEdit = (r: ResellerItem) => {
    setEditingId(r.id);
    setParentId(r.parentUserId ?? null);
    setName(r.name); setEmail(r.email); setPassword(""); setPhone(r.phone ?? ""); setAddress(r.address ?? ""); setNidNumber(r.nidNumber ?? "");
    setMaxExtendDays(Math.min(5, r.maxExtendDays ?? 3)); setPromiseDays(r.promiseDays ?? 0);
    setFreeLineLimit(r.freeLineLimit ?? 5); setMaxDiscountTaka(Math.round((r.maxDiscountPaisa || 0) / 100));
    setDocNid(!!r.docNid); setDocTradeLicense(!!r.docTradeLicense); setDocPhoto(!!r.docPhoto);
    setPermEdit(r.permEdit ?? true); setPermProfile(r.permProfile ?? true); setPermBillingReports(r.permBillingReports ?? true);
    setPermClients(r.permClients ?? true); setPermClientTransfer(!!r.permClientTransfer); setPermLoginAs(r.permLoginAs ?? true);
    setPermCanAddOlt(r.permCanAddOlt ?? true); setUseOwnGateway(!!r.useOwnGateway);
    setHasOwnMikrotik(!!r.hasOwnMikrotik); setPermMikrotikAdd(!!r.permMikrotikAdd);
    setIsMacPartner(!!r.isMacPartner); setPermCustomClientId(!!r.permCustomClientId);
    setClientIdCustomName(r.clientIdCustomName ?? ""); setClientIdStart(r.clientIdStart ?? "100");
    setAllowedRouterId(r.allowedRouterId ?? "");
    setAllowedPackageIds(r.allowedPackageIds ?? []);
    setAllowedOltIds(r.allowedOltIds ?? []);
    setErr(null);
    setShowForm(true);
  };

  const submitForm = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      const payload = {
        name,
        phone: phone || null,
        address: address || null,
        nidNumber: nidNumber || null,
        maxExtendDays: Math.min(5, Math.max(0, maxExtendDays)),
        promiseDays: Math.min(maxExtendDays, Math.max(0, promiseDays)),
        freeLineLimit: Math.min(5, Math.max(0, freeLineLimit)),
        maxDiscountTaka,
        docNid, docTradeLicense, docPhoto,
        permEdit, permProfile, permBillingReports, permClients,
        permClientTransfer, permLoginAs, permCanAddOlt, useOwnGateway,
        hasOwnMikrotik, permMikrotikAdd: hasOwnMikrotik ? true : permMikrotikAdd,
        isMacPartner,
        permCustomClientId,
        clientIdCustomName: clientIdCustomName || null,
        clientIdStart: clientIdStart || null,
        allowedRouterId: allowedRouterId || null,
        allowedPackageIds: hasOwnMikrotik ? [] : allowedPackageIds,
        allowedOltIds,
      };
      if (editingId) {
        await api(`/v1/merchant/resellers/${editingId}`, { method: "PATCH", json: payload });
        setMsg(`${name}: ${t(lang, "updatedMsg")} ✓`);
      } else {
        const parentRow = parentId ? items.find((x) => x.id === parentId) : null;
        const childRole = !parentId ? "reseller" : parentRow?.role === "sub_reseller" ? "retailer" : "sub_reseller";
        await api("/v1/merchant/resellers", {
          method: "POST",
          json: { ...payload, email, password, role: childRole, parentUserId: parentId },
        });
        setMsg(`${name}: ${t(lang, "createdMsg")} ✓`);
      }
      setShowForm(false);
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const directResellers = items.filter((r) => !r.parentUserId);
  const subMap = new Map<string, ResellerItem[]>();
  for (const r of items) {
    if (r.parentUserId) subMap.set(r.parentUserId, [...(subMap.get(r.parentUserId) ?? []), r]);
  }
  const pkgMatchesRouter = (p: { routerId?: string | null; routerIds?: string[] }, rId: string) =>
    p.routerIds && p.routerIds.length > 0 ? p.routerIds.includes(rId) : p.routerId === rId;
  const filteredRouterPackages = allowedRouterId
    ? packages.filter((p) => pkgMatchesRouter(p, allowedRouterId))
    : packages;

  const toggleArr = (arr: string[], id: string, setFn: (v: string[]) => void) => {
    setFn(arr.includes(id) ? arr.filter((x) => x !== id) : [...arr, id]);
  };

  const renderRow = (r: ResellerItem, depth = 0) => {
    const subs = subMap.get(r.id) ?? [];
    const isExp = expanded.has(r.id);
    const docsCount = [r.docNid, r.docTradeLicense, r.docPhoto].filter(Boolean).length;
    const indentPx = depth * 24;
    const roleLabel =
      r.role === "retailer"
        ? (lang === "bn" ? "রিটেইলার" : "Retailer")
        : r.role === "sub_reseller"
          ? t(lang, "subResellerBadge")
          : t(lang, "resellerBadge");
    return (
      <tr key={r.id} style={depth === 1 ? { background: "var(--surface2)" } : depth >= 2 ? { background: "var(--bg)" } : undefined}>
        <td style={depth > 0 ? { borderLeft: `3px solid ${depth === 1 ? "var(--chart-2)" : "var(--chart-5)"}` } : undefined}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, paddingLeft: indentPx }}>
            {subs.length > 0 && (
              <button
                type="button"
                className="sc-btn"
                style={{ minHeight: 24, padding: "2px 6px", fontSize: 11 }}
                onClick={() => setExpanded((prev) => {
                  const n = new Set(prev);
                  if (n.has(r.id)) n.delete(r.id); else n.add(r.id);
                  return n;
                })}
              >
                {isExp ? "▾" : "▸"} {formatNum(subs.length, lang)}
              </button>
            )}
            <strong>{depth > 0 ? `↳ ${r.name}` : r.name}</strong>
          </div>
          <div style={{ fontSize: 11.5, color: "var(--muted)", paddingLeft: indentPx }}>{r.email}</div>
        </td>
        <td><span className="pill gray">{roleLabel}</span></td>
        <td>{formatNum(r.clientCount, lang)}</td>
        <td>
          <span className={`pill ${docsCount === 3 ? "green" : "amber"}`}>{formatNum(docsCount, lang)}/{formatNum(3, lang)}</span>
        </td>
        <td>{formatNum(r.maxExtendDays, lang)}{t(lang, "daysShortUnit")} · {formatNum(r.freeLineLimit, lang)}</td>
        <td style={{ fontSize: 12 }}>
          <div>{formatDisplayDate(r.joinDate ?? null, lang)}</div>
          <div style={{ color: "var(--muted)" }}>→ {formatDisplayDate(r.extendedUntil ?? r.nextInvoiceDate ?? null, lang)}</div>
        </td>
        <td style={{ fontWeight: 700, color: r.balancePaisa > 0 ? "var(--red)" : "var(--green-600)" }}>
          {formatMoney(r.balancePaisa, lang)}
        </td>
        <td>
          {r.panelStatus === "pending" ? (
            <div style={{ display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap" }}>
              <span className="pill amber">Pending</span>
              {me?.role === "merchant" && (
                <button
                  type="button"
                  className="sc-btn primary"
                  onClick={async () => {
                    await api(`/v1/merchant/resellers/${r.id}/approve`, { method: "POST" });
                    setMsg(`${r.name}: Approved ✓`);
                    load();
                  }}
                >
                  Approve
                </button>
              )}
            </div>
          ) : (
            <button
              type="button"
              className={`sc-btn ${r.panelStatus === "on" ? "primary" : ""}`}
              disabled={me?.role !== "merchant"}
              onClick={async () => {
                await api(`/v1/merchant/resellers/${r.id}/panel-status`, {
                  method: "PATCH",
                  json: { panelStatus: r.panelStatus === "on" ? "off" : "on" },
                });
                load();
              }}
            >
              {r.panelStatus === "on" ? t(lang, "onStatusUpper") : t(lang, "offStatusUpper")}
            </button>
          )}
        </td>
        <td style={{ textAlign: "right" }}>
          <div data-reseller-menu="true" style={{ position: "relative", display: "inline-block" }}>
            <button
              type="button"
              className="sc-btn"
              onClick={(e) => {
                if (openMenuId === r.id) {
                  setOpenMenuId(null);
                } else {
                  const rect = e.currentTarget.getBoundingClientRect();
                  setOpenMenuUp(rect.bottom > window.innerHeight - 300);
                  setOpenMenuId(r.id);
                }
              }}
            >
              ⋮ {t(lang, "actionsCol")}
            </button>
            {openMenuId === r.id && (
              <div
                ref={floatMenu()}
                          className={`action-menu-dropdown ${openMenuUp ? "open-up" : "open-down"}`}
                style={{ display: "grid", gap: 4, padding: 8, minWidth: 190 }}
              >
                <button type="button" className="sc-btn" onClick={() => { setOpenMenuId(null); openEdit(r); }}>{t(lang, "editBtn")}</button>
                <button
                  type="button"
                  className="sc-btn"
                  onClick={() => {
                    setOpenMenuId(null);
                    setCycleRow(r);
                    setCycleMode("invoice");
                    setCycleJoinDate(r.joinDate ?? new Date().toISOString().slice(0, 10));
                    setCycleExtendDate(r.extendedUntil ?? r.nextInvoiceDate ?? new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10));
                    setCycleAmt(r.monthlyFeePaisa && r.monthlyFeePaisa > 0 ? String(Math.round(r.monthlyFeePaisa / 100)) : "1000");
                    setErr(null);
                  }}
                >
                  {t(lang, "proRataInvoiceBtn")}
                </button>
                {me?.role === "merchant" && (
                  <button
                    type="button"
                    className="sc-btn"
                    onClick={() => {
                      setOpenMenuId(null);
                      setCycleRow(r);
                      setCycleMode("extend");
                      setCycleExtendDate(r.extendedUntil ?? r.nextInvoiceDate ?? new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10));
                      setErr(null);
                    }}
                  >
                    {t(lang, "extendDateBtn")}
                  </button>
                )}
                {me?.role === "merchant" && r.permLoginAs !== false && (
                  <button
                    type="button"
                    className="sc-btn"
                    onClick={async () => {
                      setOpenMenuId(null);
                      await api(`/v1/merchant/resellers/${r.id}/impersonate`, { method: "POST" });
                      window.location.href = "/dashboard/";
                    }}
                  >
                    {t(lang, "loginAsBtn")}
                  </button>
                )}
                <button
                  type="button"
                  className="sc-btn"
                  onClick={async () => {
                    setOpenMenuId(null);
                    const cid = window.prompt(`${r.name} — Telegram Chat ID`);
                    if (cid === null) return;
                    await api(`/v1/merchant/resellers/${r.id}/telegram`, { method: "PATCH", json: { chatId: cid.trim() || null } });
                    setMsg(`${r.name} Telegram ✓`);
                  }}
                >
                  TG
                </button>
                {(r.role === "reseller" || r.role === "sub_reseller") && (
                  <button type="button" className="sc-btn" onClick={() => { setOpenMenuId(null); openCreate(r.id); }}>
                    {r.role === "sub_reseller" ? (lang === "bn" ? "+ রিটেইলার" : "+ Retailer") : t(lang, "subPrefixBtn")}
                  </button>
                )}
                <button
                  type="button"
                  className="sc-btn primary"
                  disabled={r.balancePaisa <= 0}
                  onClick={() => { setOpenMenuId(null); setPayRow(r); setPayAmt(String(Math.round(r.balancePaisa / 100))); setErr(null); }}
                >
                  {t(lang, "collectPaymentBtn")}
                </button>
              </div>
            )}
          </div>
        </td>
      </tr>
    );
  };

  if (me && (me.role === "reseller" || me.role === "sub_reseller" || me.role === "retailer" || (me.role !== "merchant" && !me.permissions.includes("resellers.view")))) {
    return (
      <Shell>
        <div className="error" style={{ marginTop: 20 }}>{lang === "bn" ? "এই পেজ দেখার অনুমতি নেই" : "Access denied"}</div>
      </Shell>
    );
  }

  return (
    <Shell>
      <div className="toolbar" style={{ alignItems: "center" }}>
        <h2 style={{ marginRight: "auto" }}>{t(lang, "allResellerNav")}</h2>
        <button type="button" className="sc-btn primary" onClick={() => openCreate(null)}>+ {t(lang, "addResellerTitle")}</button>
      </div>

      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{t(lang, "nameCol")}</th>
              <th>{t(lang, "roleLabel")}</th>
              <th>{t(lang, "clientsCountCol")}</th>
              <th>{t(lang, "documentsCol")}</th>
              <th>{t(lang, "capsCol")}</th>
              <th>{t(lang, "joinNextBillCol")}</th>
              <th>{t(lang, "dueBalanceCol")}</th>
              <th>{t(lang, "panelCol")}</th>
              <th>{t(lang, "actionsCol")}</th>
            </tr>
          </thead>
          <tbody>
            {(() => {
              const renderTree = (r: ResellerItem, depth = 0): ReturnType<typeof renderRow>[] => {
                const subs = subMap.get(r.id) ?? [];
                const rows: ReturnType<typeof renderRow>[] = [renderRow(r, depth)];
                if (expanded.has(r.id)) {
                  for (const s of subs) rows.push(...renderTree(s, depth + 1));
                }
                return rows;
              };
              return directResellers.flatMap((r) => renderTree(r, 0));
            })()}
            {directResellers.length === 0 && <tr><td colSpan={9} style={{ color: "var(--muted)" }}>{t(lang, "noResellersYet")}</td></tr>}
          </tbody>
        </table>
      </div>

      {csvPending.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <h3>{t(lang, "resellerCsvPendingTitle")} ({formatNum(csvPending.length, lang)})</h3>
          <div className="table-wrap" style={{ marginTop: 10 }}>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "clientIdCol")}</th>
                  <th>{t(lang, "nameCol")}</th>
                  <th>PPPoE</th>
                  <th>{t(lang, "packageCol")}</th>
                  <th>{t(lang, "ownerLabel")}</th>
                  <th>{t(lang, "statusCol")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {csvPending.map((c) => (
                  <tr key={c.id}>
                    <td><code>{c.code}</code></td>
                    <td>{c.name}</td>
                    <td><code>{c.pppoeUsername}</code></td>
                    <td>{c.packageName}</td>
                    <td>{c.ownerName ?? "—"}</td>
                    <td>
                      <span className={`pill ${c.approvalStatus === "rejected" ? "red" : "amber"}`}>{c.approvalStatus}</span>
                      {c.rejectionReason && <div style={{ fontSize: 11.5, color: "var(--red)" }}>{c.rejectionReason}</div>}
                    </td>
                    <td>
                      {c.approvalStatus === "pending" && me?.role === "merchant" && (
                        <div style={{ display: "flex", gap: 6 }}>
                          <button
                            type="button"
                            className="sc-btn primary"
                            onClick={async () => {
                              await api("/v1/merchant/reseller-csv-pending/resolve", {
                                method: "POST",
                                json: { clientIds: [c.id], decision: "approved" },
                              });
                              setMsg(`${c.pppoeUsername}: ✓`);
                              load();
                            }}
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            className="sc-btn"
                            style={{ color: "var(--red)" }}
                            onClick={async () => {
                              const reason = window.prompt(t(lang, "rejectReasonPrompt"));
                              if (!reason || !reason.trim()) return;
                              await api("/v1/merchant/reseller-csv-pending/resolve", {
                                method: "POST",
                                json: { clientIds: [c.id], decision: "rejected", reason: reason.trim() },
                              });
                              setMsg(`${c.pppoeUsername}: Rejected`);
                              load();
                            }}
                          >
                            Reject
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {showForm && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: "min(680px, 96vw)", maxHeight: "92vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>{editingId ? t(lang, "editResellerTitle") : parentId ? t(lang, "addSubResellerTitle") : t(lang, "addResellerTitle")}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setShowForm(false)}>×</button>
            </div>
            {editingId && <CopyIdField idValue={editingId} lang={lang} />}
            <form className="form" style={{ maxWidth: "100%" }} onSubmit={submitForm}>
              <div className="wiz-grid">
                <label>{t(lang, "nameCol")} *<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
                {!editingId && <label>{t(lang, "emailInputLabel")} *<input required type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>}
                {!editingId && (
                  <label>{t(lang, "passwordMin10")} *
                    <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                      <input required type={showResPass ? "text" : "password"} autoComplete="new-password" minLength={10} value={password} onChange={(e) => setPassword(e.target.value)} style={{ width: "100%", paddingRight: 36 }} />
                      <button type="button" aria-label={showResPass ? "Hide" : "Show"} onClick={() => setShowResPass((v) => !v)} style={{ position: "absolute", right: 8, background: "transparent", border: 0, cursor: "pointer", padding: 2, fontSize: 15, color: "var(--muted)" }}><Icon name={showResPass ? "eyeOff" : "eye"} size={16} /></button>
                    </div>
                  </label>
                )}
                <label>{t(lang, "phone")}<input value={phone} onChange={(e) => setPhone(e.target.value)} /></label>
                <label>{t(lang, "branchAddressLabel")}<input value={address} onChange={(e) => setAddress(e.target.value)} /></label>
                <label>{t(lang, "nidNumberLabel")}<input value={nidNumber} onChange={(e) => setNidNumber(e.target.value)} /></label>
                <label>{t(lang, "promiseCapLabel")}
                  <select value={maxExtendDays} onChange={(e) => setMaxExtendDays(Number(e.target.value))}>
                    {[0, 1, 2, 3, 4, 5].map((d) => <option key={d} value={d}>{formatNum(d, lang)} {t(lang, "daysShortUnit")}</option>)}
                  </select>
                </label>
                <label>{t(lang, "promiseDaysLabel")}
                  <input type="number" min={0} max={maxExtendDays} value={promiseDays} onChange={(e) => setPromiseDays(Number(e.target.value))} />
                </label>
                <label>{t(lang, "freeLineLimit05Label")}<input type="number" min={0} max={5} value={freeLineLimit} onChange={(e) => setFreeLineLimit(Number(e.target.value))} /></label>
                <label>{t(lang, "maxDiscountTakaLabel")}<input type="number" min={0} value={maxDiscountTaka} onChange={(e) => setMaxDiscountTaka(Number(e.target.value))} /></label>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={permCustomClientId} onChange={(e) => setPermCustomClientId(e.target.checked)} />
                  <span>{t(lang, "customClientIdLabel")} Series</span>
                </label>
                {permCustomClientId && (
                  <>
                    <label>Prefix / Custom ASCII Name<input value={clientIdCustomName} onChange={(e) => setClientIdCustomName(e.target.value)} placeholder="Himel -> H" /></label>
                    <label>{t(lang, "clientIdStartLabel")}<input value={clientIdStart} onChange={(e) => setClientIdStart(e.target.value)} placeholder="100" /></label>
                  </>
                )}
              </div>

              {/* Point 37: Documents Checklist */}
              <div className="card" style={{ padding: 12 }}>
                <strong>{t(lang, "docsChecklistTitle")}</strong>
                <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginTop: 8 }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={docNid} onChange={(e) => setDocNid(e.target.checked)} /> {t(lang, "nidCardLabel")}</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={docTradeLicense} onChange={(e) => setDocTradeLicense(e.target.checked)} /> {t(lang, "tradeLicenseLabel")}</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={docPhoto} onChange={(e) => setDocPhoto(e.target.checked)} /> {t(lang, "photoLabel")}</label>
                </div>
              </div>

              {/* Points 38–41: Permission Matrix & MikroTik / Package / OLT Permit */}
              <div className="card" style={{ padding: 12 }}>
                <strong>{t(lang, "permsGatewayTitle")}</strong>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 8, fontSize: 13 }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={permEdit} onChange={(e) => setPermEdit(e.target.checked)} /> {t(lang, "permEditClientLabel")}</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={permProfile} onChange={(e) => setPermProfile(e.target.checked)} /> {t(lang, "permProfileViewLabel")}</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={permBillingReports} onChange={(e) => setPermBillingReports(e.target.checked)} /> {t(lang, "permBillingReportsLabel")}</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={permClients} onChange={(e) => setPermClients(e.target.checked)} /> {t(lang, "permClientListLabel")}</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={permClientTransfer} onChange={(e) => setPermClientTransfer(e.target.checked)} /> {t(lang, "permTransferReturnLabel")}</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={permLoginAs} onChange={(e) => setPermLoginAs(e.target.checked)} /> {t(lang, "permLoginAsLabel")}</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={permCanAddOlt} onChange={(e) => setPermCanAddOlt(e.target.checked)} /> {t(lang, "permAddOltLabel")}</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={useOwnGateway} onChange={(e) => setUseOwnGateway(e.target.checked)} /> {t(lang, "permOwnGatewayLabel")}</label>
                </div>
              </div>

              <div className="card" style={{ padding: 12 }}>
                <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginBottom: 8 }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={isMacPartner} onChange={(e) => setIsMacPartner(e.target.checked)} />
                    <strong>{t(lang, "macPartnerLabel")}</strong>
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={hasOwnMikrotik} onChange={(e) => setHasOwnMikrotik(e.target.checked)} />
                    <strong>{t(lang, "hasOwnMikrotikLabel")}</strong>
                  </label>
                </div>

                {hasOwnMikrotik ? (
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, marginTop: 8 }}>
                    <input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={permMikrotikAdd} onChange={(e) => setPermMikrotikAdd(e.target.checked)} />
                    {t(lang, "grantMikrotikAddMsg")}
                  </label>
                ) : (
                  <div style={{ marginTop: 10 }}>
                    <label>{t(lang, "step1SelectRouterLabel")}
                      <select
                        value={allowedRouterId}
                        onChange={(e) => {
                          const nextId = e.target.value;
                          setAllowedRouterId(nextId);
                          if (nextId) {
                            setAllowedPackageIds((prev) => prev.filter((pid) => packages.some((pk) => pk.id === pid && pkgMatchesRouter(pk, nextId))));
                          }
                        }}
                      >
                        <option value="">{t(lang, "allMerchantRoutersOpt")}</option>
                        {routers.map((rt) => <option key={rt.id} value={rt.id}>{rt.name}</option>)}
                      </select>
                    </label>
                    <div style={{ fontSize: 12.5, fontWeight: 700, marginTop: 8 }}>{t(lang, "step2PackagePermitLabel")}</div>
                    <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 4 }}>
                      {filteredRouterPackages.length === 0 ? (
                        <span style={{ fontSize: 12, color: "var(--muted)" }}>
                          {lang === "bn" ? "এই MikroTik-এ কোনো প্যাকেজ নেই" : "No packages found for this MikroTik"}
                        </span>
                      ) : filteredRouterPackages.map((pk) => (
                        <label key={pk.id} style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12.5 }}>
                          <input type="checkbox" style={{ width: 15, minHeight: 15 }} checked={allowedPackageIds.includes(pk.id)} onChange={() => toggleArr(allowedPackageIds, pk.id, setAllowedPackageIds)} />
                          {pk.name} ({formatMoney(pk.pricePaisa, lang)})
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                {olts.length > 0 && (
                  <div style={{ marginTop: 10 }}>
                    <div style={{ fontSize: 12.5, fontWeight: 700 }}>{t(lang, "oltPermitLabel")}</div>
                    <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 4 }}>
                      {olts.map((o) => (
                        <label key={o.id} style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12.5 }}>
                          <input type="checkbox" style={{ width: 15, minHeight: 15 }} checked={allowedOltIds.includes(o.id)} onChange={() => toggleArr(allowedOltIds, o.id, setAllowedOltIds)} />
                          {o.name}
                        </label>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setShowForm(false)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {cycleRow && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{cycleMode === "invoice" ? t(lang, "proRataInvoiceBtn") : t(lang, "extendDateBtn")}: {cycleRow.name}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setCycleRow(null)}>×</button>
            </div>
            {cycleMode === "invoice" ? (
              <form
                className="form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const r = await api<{ periodStart: string; periodEnd: string; daysCharged: number; monthDays: number; amountPaisa: number }>(`/v1/merchant/resellers/${cycleRow.id}/pro-rata-invoice`, {
                    method: "POST",
                    json: { amountTaka: Number(cycleAmt) || 0, joinDate: cycleJoinDate },
                  });
                  setCycleRow(null);
                  setMsg(`${cycleRow.name}: Join ${r.periodStart} (${r.daysCharged}/${r.monthDays}d) → ${r.periodEnd} · ${formatMoney(r.amountPaisa, lang)} ✓`);
                  load();
                }}
              >
                {(() => {
                  const jd = cycleJoinDate || new Date().toISOString().slice(0, 10);
                  const [yStr, mStr, dStr] = jd.split("-");
                  const y = Number(yStr) || 2026;
                  const m = Number(mStr) || 12;
                  const d = Number(dStr) || 1;
                  const monthDays = new Date(Date.UTC(y, m, 0)).getUTCDate();
                  const ny = m === 12 ? y + 1 : y;
                  const nm = m === 12 ? 1 : m + 1;
                  const nextBill = `${ny}-${String(nm).padStart(2, "0")}-01`;
                  const daysCharged = Math.max(0, Math.round((Date.UTC(ny, nm - 1, 1) - Date.UTC(y, m - 1, d)) / 86_400_000));
                  const feeTaka = Number(cycleAmt) || 0;
                  const proRataTaka = Math.round((feeTaka * daysCharged) / monthDays);
                  return (
                    <>
                      <label>{t(lang, "joinDateLabel")}<DateInput required value={cycleJoinDate} onChange={setCycleJoinDate} /></label>
                      <label>{t(lang, "monthlyFeeLabel")}<input type="number" min={1} required value={cycleAmt} onChange={(e) => setCycleAmt(e.target.value)} /></label>
                      <div className="card" style={{ padding: 10, background: "var(--surface2)", fontSize: 12.5 }}>
                        <div>{t(lang, "proRataInvoiceBtn")}: <strong>{formatMoney(proRataTaka * 100, lang)}</strong></div>
                        <div style={{ color: "var(--muted)" }}>{formatNum(daysCharged, lang)} / {formatNum(monthDays, lang)} {t(lang, "daysShortUnit")} ({jd} → {nextBill})</div>
                      </div>
                    </>
                  );
                })()}
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <button type="button" className="sc-btn" onClick={() => setCycleRow(null)}>{t(lang, "cancel")}</button>
                  <button type="submit" className="sc-btn primary">{t(lang, "proRataInvoiceBtn")}</button>
                </div>
              </form>
            ) : (
              <form
                className="form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  await api(`/v1/merchant/resellers/${cycleRow.id}/extend-date`, {
                    method: "PATCH",
                    json: { extendToDate: cycleExtendDate },
                  });
                  setCycleRow(null);
                  setMsg(`${cycleRow.name}: → ${cycleExtendDate} ✓`);
                  load();
                }}
              >
                <label>{t(lang, "extendToDateLabel")}<DateInput required value={cycleExtendDate} onChange={setCycleExtendDate} /></label>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <button type="button" className="sc-btn" onClick={() => setCycleRow(null)}>{t(lang, "cancel")}</button>
                  <button type="submit" className="sc-btn primary">{t(lang, "extendDateBtn")}</button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {payRow && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "collectPaymentBtn")}: {payRow.name}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setPayRow(null)}>×</button>
            </div>
            <p style={{ fontSize: 13, color: "var(--muted)" }}>
              {t(lang, "currentDueLabel")}: <strong>{formatMoney(payRow.balancePaisa, lang)}</strong> · {t(lang, "newDuePreview")}:{" "}
              <strong>{formatMoney(Math.max(0, payRow.balancePaisa - Math.round((Number(payAmt) || 0) * 100)), lang)}</strong>
            </p>
            <form
              className="form"
              onSubmit={async (e) => {
                e.preventDefault();
                await api(`/v1/merchant/resellers/${payRow.id}/collect-payment`, {
                  method: "POST",
                  json: { amountTaka: Number(payAmt) || 0, method: payMethod },
                });
                setPayRow(null);
                setMsg(`${payRow.name}: ✓`);
                load();
              }}
            >
              <label>{t(lang, "amountTakaLabel")} *
                <input type="number" min={1} max={Math.round(payRow.balancePaisa / 100)} required value={payAmt} onChange={(e) => setPayAmt(e.target.value)} />
              </label>
              <label>{t(lang, "paymentMethodLabel")}
                <select value={payMethod} onChange={(e) => setPayMethod(e.target.value as "cash" | "bkash" | "nagad" | "bank")}>
                  <option value="cash">{t(lang, "cashMethodOpt")}</option>
                  <option value="bkash">{t(lang, "bkashPersonalOpt")}</option>
                  <option value="nagad">{t(lang, "nagadPersonalOpt")}</option>
                  <option value="bank">{t(lang, "bankMethodOpt")}</option>
                </select>
              </label>
              <div style={{ fontSize: 12.5, color: "var(--muted)" }}>
                {t(lang, "collectedByAutoLabel")}: <strong>{me?.name ?? t(lang, "staffDefaultLabel")}</strong>
              </div>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setPayRow(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "collectPaymentBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Shell>
  );
}
