"use client";
import { formatBDT } from "@isp/domain";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { DateInput } from "../../components/DateInput";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDisplayDate, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";

interface ClientRow {
  id: string;
  code: string;
  name: string;
  phone: string;
  pppoeUsername: string;
  status: string;
  duePaisa: string | number;
  expiresOn: string | null;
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

export default function ClientsPage() {
  const router = useRouter();
  const { me, lang } = useAppShell();
  const [q, setQ] = useState("");
  const [status, setStatus] = useState(() => {
    if (typeof window === "undefined") return "";
    return new URLSearchParams(window.location.search).get("status") ?? "";
  });
  const [rows, setRows] = useState<ClientRow[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  // Quick Row Recharge & Edit modals
  const [rechargeClient, setRechargeClient] = useState<ClientRow | null>(null);
  const [rechargeAmt, setRechargeAmt] = useState("");
  const [rechargeMethod, setRechargeMethod] = useState<"cash" | "bkash" | "nagad">("cash");
  const [editClient, setEditClient] = useState<ClientRow | null>(null);
  const [editName, setEditName] = useState("");
  const [editPhone, setEditPhone] = useState("");

  // Less Info modal on Clients page
  const [lessOpen, setLessOpen] = useState(false);
  const [lessErr, setLessErr] = useState<string | null>(null);
  const [lessSaving, setLessSaving] = useState(false);
  const [lessUser, setLessUser] = useState("");
  const [lessPass, setLessPass] = useState("");
  const [lessName, setLessName] = useState("");
  const [lessPhone, setLessPhone] = useState("");
  const [lessPkg, setLessPkg] = useState("");
  const [lessExpire, setLessExpire] = useState("");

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

  const reloadClients = () => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (status) params.set("status", status);
    api<{ items: ClientRow[] }>(`/v1/merchant/clients?${params}`)
      .then((r) => { setRows(r.items); setErr(null); })
      .catch((e: Error) => setErr(e.message === "query_too_short" ? "Enter at least 3 characters to search" : e.message));
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      reloadClients();
    }, 250);
    return () => clearTimeout(timer);
  }, [q, status]);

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

  const submitLessInfo = async (e: FormEvent) => {
    e.preventDefault();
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

  const openWizard = () => {
    setStep(1);
    setWizErr(null);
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
      api<{ items: typeof resellers }>("/v1/merchant/resellers").then((r) => setResellers(r.items)).catch(() => {});
    }
  };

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
    !checkingUser &&
    !dupOwner;

  const canCreate = me?.permissions.includes("clients.create");
  const filteredZones = popId ? zones.filter((z) => z.popId === popId) : zones;
  const filteredAreas = zoneId ? areas.filter((a) => a.zoneId === zoneId) : popId ? areas.filter((a) => a.popId === popId) : areas;

  return (
    <Shell>
      <h2 style={{ marginBottom: 12 }}>{t(lang, "clients")}</h2>
      <div className="toolbar">
        <input placeholder={t(lang, "globalSearchPlaceholder")} value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">{t(lang, "allStatus")}</option>
          <option value="active">{formatStatusLabel("active", lang)}</option>
          <option value="due">{formatStatusLabel("due", lang)}</option>
          <option value="expired">{formatStatusLabel("expired", lang)}</option>
          <option value="online">{formatStatusLabel("online", lang)}</option>
          <option value="offline">{formatStatusLabel("offline", lang)}</option>
          <option value="blocked">{formatStatusLabel("blocked", lang)}</option>
          <option value="disabled">{formatStatusLabel("disabled", lang)}</option>
        </select>
        {canCreate && (
          <div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
            <button type="button" className="sc-btn" onClick={openLessModal}>
              {t(lang, "addLessInfoBtn")}
            </button>
            <button type="button" className="sc-btn primary" onClick={openWizard}>
              {t(lang, "addCustomerBtn")}
            </button>
          </div>
        )}
      </div>

      {actionNotice && <div className="notice" style={{ marginBottom: 12 }}>{actionNotice}</div>}
      {err && <div className="notice">{err}</div>}
      {!err && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr><th>{t(lang, "codeCol")}</th><th>{t(lang, "nameCol")}</th><th>PPPoE</th><th>{t(lang, "phone")}</th><th>{t(lang, "statusCol")}</th><th>{t(lang, "dueCard")}</th><th>{t(lang, "expireDate")}</th><th>{t(lang, "actionsCol")}</th></tr>
            </thead>
            <tbody>
              {rows.map((c) => (
                <tr key={c.id} style={{ cursor: "pointer" }} onClick={() => router.push(`/clients/profile/?id=${c.id}`)}>
                  <td>{c.code}</td>
                  <td>{c.name}</td>
                  <td>{c.pppoeUsername}</td>
                  <td>{c.phone}</td>
                  <td><span className={`pill ${PILL[c.status] ?? "gray"}`}>{formatStatusLabel(c.status, lang)}</span></td>
                  <td>{formatBDT(Number(c.duePaisa))}</td>
                  <td>{formatDisplayDate(c.expiresOn, lang)}</td>
                  <td onClick={(e) => e.stopPropagation()}>
                    <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                      <button type="button" className="sc-btn" onClick={async () => {
                        setRechargeClient(c);
                        setRechargeAmt("");
                        try {
                          const p = await api<{ client: { packagePricePaisa: number; discountPaisa: number } }>(`/v1/merchant/clients/${c.id}/profile`);
                          const pay = Math.max(0, Number(p.client.packagePricePaisa) - Number(p.client.discountPaisa)) / 100;
                          setRechargeAmt(String(pay));
                        } catch { /* ignore */ }
                      }}>{t(lang, "rechargeBtn")}</button>
                      <button type="button" className="sc-btn" onClick={() => { setEditClient(c); setEditName(c.name); setEditPhone(c.phone); }}>{t(lang, "editBtn")}</button>
                      <button type="button" className="sc-btn" onClick={async () => {
                        try {
                          await api(`/v1/merchant/clients/${c.id}/${c.status === "blocked" ? "unlock" : "lock"}`, { method: "POST" });
                          setActionNotice(c.status === "blocked" ? t(lang, "unlockBtn") : t(lang, "lockBtn"));
                          reloadClients();
                        } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
                      }}>{c.status === "blocked" ? t(lang, "unlockBtn") : t(lang, "lockBtn")}</button>
                      <button type="button" className="sc-btn" onClick={async () => {
                        try {
                          await api(`/v1/merchant/clients/${c.id}/${c.status === "inactive" ? "reactivate" : "inactive"}`, { method: "POST" });
                          setActionNotice(c.status === "inactive" ? t(lang, "reactivateBtn") : t(lang, "inactiveBtn"));
                          reloadClients();
                        } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
                      }}>{c.status === "inactive" ? t(lang, "reactivateBtn") : t(lang, "inactiveBtn")}</button>
                      <button type="button" className="sc-btn" onClick={() => router.push(`/tickets/?clientId=${c.id}&clientName=${encodeURIComponent(c.name)}&pppoe=${encodeURIComponent(c.pppoeUsername)}`)}>{t(lang, "ticketBtn")}</button>
                    </div>
                  </td>
                </tr>
              ))}
              {rows.length === 0 && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {rechargeClient && (
        <div className="modal-backdrop" onClick={() => setRechargeClient(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginBottom: 10 }}>{t(lang, "rechargeBtn")}: {rechargeClient.name}</h3>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              try {
                await api("/v1/merchant/billing/collect-v2", {
                  method: "POST",
                  headers: { "idempotency-key": `row-rech-${rechargeClient.id}-${Date.now()}` },
                  json: { clientId: rechargeClient.id, amountTaka: Number(rechargeAmt), method: rechargeMethod, mode: "recharge" },
                });
                setActionNotice(`${rechargeClient.name}: ${t(lang, "rechargeBtn")} ✓`);
                setRechargeClient(null);
                reloadClients();
              } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
            }}>
              <label>{t(lang, "amountTakaLabel")}<input type="number" required value={rechargeAmt} onChange={(e) => setRechargeAmt(e.target.value)} /></label>
              <label>{t(lang, "paymentMethodLabel")}
                <select value={rechargeMethod} onChange={(e) => setRechargeMethod(e.target.value as "cash" | "bkash" | "nagad")}>
                  <option value="cash">{t(lang, "cashMethod")}</option>
                  <option value="bkash">{t(lang, "bkashMethod")}</option>
                  <option value="nagad">{t(lang, "nagadMethod")}</option>
                </select>
              </label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setRechargeClient(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "rechargeBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {editClient && (
        <div className="modal-backdrop" onClick={() => setEditClient(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginBottom: 10 }}>{t(lang, "editClientTitle")}: {editClient.code}</h3>
            <form className="form" onSubmit={async (e) => {
              e.preventDefault();
              try {
                await api(`/v1/merchant/clients/${editClient.id}`, { method: "PATCH", json: { name: editName, phone: editPhone } });
                setActionNotice(`${editName}: ✓`);
                setEditClient(null);
                reloadClients();
              } catch (ex) { setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel")); }
            }}>
              <label>{t(lang, "fullName")}<input required value={editName} onChange={(e) => setEditName(e.target.value)} /></label>
              <label>{t(lang, "phone")}<input required value={editPhone} onChange={(e) => setEditPhone(e.target.value)} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setEditClient(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Less Info Quick-Add Modal */}
      {lessOpen && (
        <div className="modal-backdrop" onClick={() => setLessOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginBottom: 12 }}>{t(lang, "lessInfoTitle")}</h3>
            {lessErr && <div className="error" style={{ marginBottom: 10 }}>{lessErr}</div>}
            <form className="form" onSubmit={submitLessInfo}>
              <label>{t(lang, "pppoeUsername")} ★<input required value={lessUser} onChange={(e) => setLessUser(e.target.value)} /></label>
              <label>{t(lang, "pppoePassword")} ★<input required type="password" value={lessPass} onChange={(e) => setLessPass(e.target.value)} /></label>
              <label>{t(lang, "fullName")} ★<input required value={lessName} onChange={(e) => setLessName(e.target.value)} /></label>
              <label>{t(lang, "phone")} ★<input required value={lessPhone} onChange={(e) => setLessPhone(e.target.value)} placeholder="+88017..." /></label>
              <label>{t(lang, "packageLabel")} ★
                <select required value={lessPkg} onChange={(e) => setLessPkg(e.target.value)}>
                  {packages.map((p) => <option key={p.id} value={p.id}>{p.name} ({formatBDT(p.pricePaisa)})</option>)}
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
        <div className="modal-backdrop" onClick={closeWizard}>
          <div className="modal-card" style={{ width: "min(640px, 96vw)", maxHeight: "90vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <h3 style={{ fontSize: 19 }}>{t(lang, "wizardTitle")}</h3>
              <button type="button" onClick={closeWizard} title={t(lang, "cancel")} style={{ background: "none", border: 0, fontSize: 22, cursor: "pointer", color: "var(--muted)", lineHeight: 1 }}>
                &times;
              </button>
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
                  <input type="text" value={pppoePassword} autoComplete="off" onChange={(e) => setPppoePassword(e.target.value)} />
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
                    {packages.map((p) => <option key={p.id} value={p.id}>{p.name} — {formatBDT(p.pricePaisa)}</option>)}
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
                      <input type="radio" name="wiz_conntype" checked={connectionType === "mac"} onChange={() => setConnectionType("mac")} />
                      MAC
                    </label>
                  </div>
                </div>
                <label className="wiz-field">
                  <span>{t(lang, "mikrotikRouter")}</span>
                  <select value={routerId} onChange={(e) => setRouterId(e.target.value)}>
                    <option value="">—</option>
                    {routers.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                  </select>
                </label>
                {connectionType === "mac" && (
                  <label className="wiz-field full">
                    <span>{t(lang, "macAddress")}</span>
                    <input value={macAddress} onChange={(e) => setMacAddress(e.target.value)} placeholder="AA:BB:CC:DD:EE:FF" />
                  </label>
                )}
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
                <label className="wiz-field">
                  <span>{t(lang, "resellerLabel")}</span>
                  <select value={resellerId} onChange={(e) => setResellerId(e.target.value)}>
                    <option value="">—</option>
                    {resellers.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                  </select>
                </label>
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
