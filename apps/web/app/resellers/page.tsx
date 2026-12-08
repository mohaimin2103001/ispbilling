"use client";
import { formatMoney, formatNum } from "../../lib/format";
import { useCallback, useEffect, useState, type FormEvent } from "react";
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
  allowedRouterId?: string | null;
  allowedPackageIds?: string[];
  allowedOltIds?: string[];
}

export default function ResellersPage() {
  const [items, setItems] = useState<ResellerItem[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [routers, setRouters] = useState<{ id: string; name: string }[]>([]);
  const [packages, setPackages] = useState<{ id: string; name: string; pricePaisa: number; routerId?: string | null }[]>([]);
  const [olts, setOlts] = useState<{ id: string; name: string }[]>([]);

  // Create / Edit Reseller Modal
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [parentId, setParentId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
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
  const [allowedRouterId, setAllowedRouterId] = useState("");
  const [allowedPackageIds, setAllowedPackageIds] = useState<string[]>([]);
  const [allowedOltIds, setAllowedOltIds] = useState<string[]>([]);

  // Collect Payment Modal (Point 44: shares live balance with Billing Reseller Due)
  const [payRow, setPayRow] = useState<ResellerItem | null>(null);
  const [payAmt, setPayAmt] = useState("");
  const [payMethod, setPayMethod] = useState<"cash" | "bkash" | "nagad" | "bank">("cash");

  const { lang, me } = useAppShell();

  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => {
    api<{ items: ResellerItem[] }>("/v1/merchant/resellers").then((r) => setItems(r.items)).catch(() => {});
    api<{ routers: typeof routers; packages: typeof packages; olts: typeof olts }>("/v1/merchant/resellers/eligible-packages")
      .then((d) => { setRouters(d.routers); setPackages(d.packages); setOlts(d.olts); })
      .catch(() => {});
  }, []);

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
    setAllowedRouterId(""); setAllowedPackageIds([]); setAllowedOltIds([]);
    setErr(null);
    setShowForm(true);
  };

  const openEdit = (r: ResellerItem) => {
    setEditingId(r.id);
    setParentId(r.parentUserId ?? null);
    setName(r.name); setEmail(r.email); setPassword(""); setPhone(r.phone ?? ""); setAddress(r.address ?? ""); setNidNumber(r.nidNumber ?? "");
    setMaxExtendDays(Math.min(3, r.maxExtendDays || 3)); setFreeLineLimit(r.freeLineLimit ?? 5); setMaxDiscountTaka(Math.round((r.maxDiscountPaisa || 0) / 100));
    setDocNid(!!r.docNid); setDocTradeLicense(!!r.docTradeLicense); setDocPhoto(!!r.docPhoto);
    setPermEdit(r.permEdit ?? true); setPermProfile(r.permProfile ?? true); setPermBillingReports(r.permBillingReports ?? true);
    setPermClients(r.permClients ?? true); setPermClientTransfer(!!r.permClientTransfer); setPermLoginAs(r.permLoginAs ?? true);
    setPermCanAddOlt(r.permCanAddOlt ?? true); setUseOwnGateway(!!r.useOwnGateway);
    setHasOwnMikrotik(!!r.hasOwnMikrotik); setPermMikrotikAdd(!!r.permMikrotikAdd);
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
        maxExtendDays: Math.min(3, Math.max(1, maxExtendDays)),
        freeLineLimit: Math.min(5, Math.max(0, freeLineLimit)),
        maxDiscountTaka,
        docNid, docTradeLicense, docPhoto,
        permEdit, permProfile, permBillingReports, permClients,
        permClientTransfer, permLoginAs, permCanAddOlt, useOwnGateway,
        hasOwnMikrotik, permMikrotikAdd: hasOwnMikrotik ? permMikrotikAdd : false,
        allowedRouterId: allowedRouterId || null,
        allowedPackageIds: hasOwnMikrotik ? [] : allowedPackageIds,
        allowedOltIds,
      };
      if (editingId) {
        await api(`/v1/merchant/resellers/${editingId}`, { method: "PATCH", json: payload });
        setMsg(`${name}: Updated ✓`);
      } else {
        await api("/v1/merchant/resellers", {
          method: "POST",
          json: { ...payload, email, password, role: parentId ? "sub_reseller" : "reseller", parentUserId: parentId },
        });
        setMsg(`${name}: Created ✓`);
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
  const filteredRouterPackages = allowedRouterId
    ? packages.filter((p) => !p.routerId || p.routerId === allowedRouterId)
    : packages;

  const toggleArr = (arr: string[], id: string, setFn: (v: string[]) => void) => {
    setFn(arr.includes(id) ? arr.filter((x) => x !== id) : [...arr, id]);
  };

  const renderRow = (r: ResellerItem, isSub = false) => {
    const subs = subMap.get(r.id) ?? [];
    const isExp = expanded.has(r.id);
    const docsCount = [r.docNid, r.docTradeLicense, r.docPhoto].filter(Boolean).length;
    return (
      <tr key={r.id} style={isSub ? { background: "var(--surface2)" } : undefined}>
        <td>
          <div style={{ display: "flex", alignItems: "center", gap: 6, paddingLeft: isSub ? 22 : 0 }}>
            {!isSub && subs.length > 0 && (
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
                {isExp ? "▾" : "▸"} {subs.length}
              </button>
            )}
            <strong>{isSub ? `↳ ${r.name}` : r.name}</strong>
          </div>
          <div style={{ fontSize: 11.5, color: "var(--muted)", paddingLeft: isSub ? 22 : 0 }}>{r.email}</div>
        </td>
        <td><span className="pill gray">{r.role}</span></td>
        <td>{formatNum(r.clientCount, lang)}</td>
        <td>
          <span className={`pill ${docsCount === 3 ? "green" : "amber"}`}>{formatNum(docsCount, lang)}/{formatNum(3, lang)}</span>
        </td>
        <td>{formatNum(r.maxExtendDays, lang)}d · {formatNum(r.freeLineLimit, lang)}</td>
        <td style={{ fontWeight: 700, color: r.balancePaisa > 0 ? "var(--red)" : "var(--green-600)" }}>
          {formatMoney(r.balancePaisa, lang)}
        </td>
        <td>
          <button
            type="button"
            className={`sc-btn ${r.panelStatus === "on" ? "primary" : ""}`}
            onClick={async () => {
              await api(`/v1/merchant/resellers/${r.id}/panel-status`, {
                method: "PATCH",
                json: { panelStatus: r.panelStatus === "on" ? "off" : "on" },
              });
              load();
            }}
          >
            {r.panelStatus.toUpperCase()}
          </button>
        </td>
        <td>
          <div style={{ display: "flex", gap: 6 }}>
            <button type="button" className="sc-btn" onClick={() => openEdit(r)}>{t(lang, "editBtn")}</button>
            {!isSub && (
              <button type="button" className="sc-btn" onClick={() => openCreate(r.id)}>+ Sub</button>
            )}
            <button
              type="button"
              className="sc-btn primary"
              disabled={r.balancePaisa <= 0}
              onClick={() => { setPayRow(r); setPayAmt(String(Math.round(r.balancePaisa / 100))); setErr(null); }}
            >
              {t(lang, "collectPaymentBtn")}
            </button>
          </div>
        </td>
      </tr>
    );
  };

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
              <th>Documents</th>
              <th>Caps (1–3d)</th>
              <th>Due Balance</th>
              <th>{t(lang, "panelCol")}</th>
              <th>{t(lang, "actionsCol")}</th>
            </tr>
          </thead>
          <tbody>
            {directResellers.map((r) => {
              const subs = subMap.get(r.id) ?? [];
              return [
                renderRow(r, false),
                ...(expanded.has(r.id) ? subs.map((s) => renderRow(s, true)) : []),
              ];
            })}
            {directResellers.length === 0 && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "noResellersYet")}</td></tr>}
          </tbody>
        </table>
      </div>

      {showForm && (
        <div className="modal-backdrop" onClick={() => setShowForm(false)}>
          <div className="modal-card" style={{ width: "min(680px, 96vw)", maxHeight: "92vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginBottom: 12 }}>{editingId ? "Edit Reseller" : parentId ? "Add Sub-Reseller" : t(lang, "addResellerTitle")}</h3>
            <form className="form" style={{ maxWidth: "100%" }} onSubmit={submitForm}>
              <div className="wiz-grid">
                <label>{t(lang, "nameCol")} *<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
                {!editingId && <label>{t(lang, "emailInputLabel")} *<input required type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>}
                {!editingId && <label>{t(lang, "passwordMin10")} *<input required type="password" minLength={10} value={password} onChange={(e) => setPassword(e.target.value)} /></label>}
                <label>{t(lang, "phone")}<input value={phone} onChange={(e) => setPhone(e.target.value)} /></label>
                <label>{t(lang, "branchAddressLabel")}<input value={address} onChange={(e) => setAddress(e.target.value)} /></label>
                <label>NID Number<input value={nidNumber} onChange={(e) => setNidNumber(e.target.value)} /></label>
                <label>Max Expire Extension (1–3 days)
                  <select value={maxExtendDays} onChange={(e) => setMaxExtendDays(Number(e.target.value))}>
                    <option value={1}>1 Day</option>
                    <option value={2}>2 Days</option>
                    <option value={3}>3 Days</option>
                  </select>
                </label>
                <label>Free Line Limit (0–5)<input type="number" min={0} max={5} value={freeLineLimit} onChange={(e) => setFreeLineLimit(Number(e.target.value))} /></label>
                <label>Max Discount (৳)<input type="number" min={0} value={maxDiscountTaka} onChange={(e) => setMaxDiscountTaka(Number(e.target.value))} /></label>
              </div>

              {/* Point 37: Documents Checklist */}
              <div className="card" style={{ padding: 12 }}>
                <strong>Documents Collected Checklist</strong>
                <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginTop: 8 }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={docNid} onChange={(e) => setDocNid(e.target.checked)} /> NID Card</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={docTradeLicense} onChange={(e) => setDocTradeLicense(e.target.checked)} /> Trade License</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={docPhoto} onChange={(e) => setDocPhoto(e.target.checked)} /> Photo</label>
                </div>
              </div>

              {/* Points 38–41: Permission Matrix & MikroTik / Package / OLT Permit */}
              <div className="card" style={{ padding: 12 }}>
                <strong>Permissions & Gateway</strong>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 8, fontSize: 13 }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={permEdit} onChange={(e) => setPermEdit(e.target.checked)} /> Edit Client / Info</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={permProfile} onChange={(e) => setPermProfile(e.target.checked)} /> Profile View</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={permBillingReports} onChange={(e) => setPermBillingReports(e.target.checked)} /> Billing & Reports</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={permClients} onChange={(e) => setPermClients(e.target.checked)} /> Client List Access</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={permClientTransfer} onChange={(e) => setPermClientTransfer(e.target.checked)} /> Client Transfer / Return</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={permLoginAs} onChange={(e) => setPermLoginAs(e.target.checked)} /> Login as Reseller</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={permCanAddOlt} onChange={(e) => setPermCanAddOlt(e.target.checked)} /> Can Add Own OLT</label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={useOwnGateway} onChange={(e) => setUseOwnGateway(e.target.checked)} /> Own Payment Gateway (else Merchant)</label>
                </div>
              </div>

              <div className="card" style={{ padding: 12 }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={hasOwnMikrotik} onChange={(e) => setHasOwnMikrotik(e.target.checked)} />
                  <strong>Reseller has own MikroTik?</strong>
                </label>

                {hasOwnMikrotik ? (
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, marginTop: 8 }}>
                    <input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={permMikrotikAdd} onChange={(e) => setPermMikrotikAdd(e.target.checked)} />
                    Grant MikroTik Add Permission (Package Permit hidden)
                  </label>
                ) : (
                  <div style={{ marginTop: 10 }}>
                    <label>Step 1: Select Merchant Router for Package Permit
                      <select value={allowedRouterId} onChange={(e) => setAllowedRouterId(e.target.value)}>
                        <option value="">All Merchant Routers</option>
                        {routers.map((rt) => <option key={rt.id} value={rt.id}>{rt.name}</option>)}
                      </select>
                    </label>
                    <div style={{ fontSize: 12.5, fontWeight: 700, marginTop: 8 }}>Step 2: Package Permit</div>
                    <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 4 }}>
                      {filteredRouterPackages.map((pk) => (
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
                    <div style={{ fontSize: 12.5, fontWeight: 700 }}>OLT Permit</div>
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

      {payRow && (
        <div className="modal-backdrop" onClick={() => setPayRow(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3>{t(lang, "collectPaymentBtn")}: {payRow.name}</h3>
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
                {t(lang, "collectedByAutoLabel")}: <strong>{me?.name ?? "Staff"}</strong>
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
