"use client";
import { formatBDT } from "@isp/domain";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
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

  useEffect(() => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (status) params.set("status", status);
    const timer = setTimeout(() => {
      api<{ items: ClientRow[] }>(`/v1/merchant/clients?${params}`)
        .then((r) => {
          setRows(r.items);
          setErr(null);
        })
        .catch((e: Error) =>
          setErr(e.message === "query_too_short" ? "Enter at least 3 characters to search" : e.message),
        );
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
          <option value="">All</option>
          <option value="active">Active</option>
          <option value="due">Due</option>
          <option value="expired">Expired</option>
          <option value="online">Online</option>
          <option value="offline">Offline</option>
          <option value="blocked">Locked</option>
          <option value="disabled">Disabled</option>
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

      {err && <div className="notice">{err}</div>}
      {!err && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr><th>Code</th><th>{t(lang, "nameCol")}</th><th>PPPoE</th><th>{t(lang, "phone")}</th><th>{t(lang, "statusCol")}</th><th>{t(lang, "dueCard")}</th><th>{t(lang, "expireDate")}</th></tr>
            </thead>
            <tbody>
              {rows.map((c) => (
                <tr key={c.id} style={{ cursor: "pointer" }} onClick={() => router.push(`/clients/profile/?id=${c.id}`)}>
                  <td>{c.code}</td>
                  <td>{c.name}</td>
                  <td>{c.pppoeUsername}</td>
                  <td>{c.phone}</td>
                  <td><span className={`pill ${PILL[c.status] ?? "gray"}`}>{LABEL[c.status] ?? formatStatusLabel(c.status)}</span></td>
                  <td>{formatBDT(Number(c.duePaisa))}</td>
                  <td>{formatDisplayDate(c.expiresOn)}</td>
                </tr>
              ))}
              {rows.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
            </tbody>
          </table>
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
              <label>{t(lang, "expireDate")} ★<input required type="date" value={lessExpire} onChange={(e) => setLessExpire(e.target.value)} /></label>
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
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <h3>{t(lang, "wizardTitle")}</h3>
              <button type="button" className="sc-btn" onClick={closeWizard}>✕</button>
            </div>

            {/* Step Indicator */}
            <div style={{ display: "flex", gap: 8, marginBottom: 16, flexWrap: "wrap" }}>
              {[
                { n: 1 as const, label: t(lang, "step1Title") },
                { n: 2 as const, label: t(lang, "step2Title") },
                { n: 3 as const, label: t(lang, "step3Title") },
              ].map((s) => (
                <div
                  key={s.n}
                  className={`pill ${step === s.n ? "green" : step > s.n ? "amber" : "gray"}`}
                  style={{ padding: "6px 12px", fontSize: 13 }}
                >
                  {step > s.n ? "✓ " : ""}{s.label}
                </div>
              ))}
            </div>

            {wizErr && <div className="error" style={{ marginBottom: 12 }}>{wizErr}</div>}

            {step === 1 && (
              <div className="form" style={{ maxWidth: "100%" }}>
                <label>{t(lang, "pppoeUsername")} ★
                  <input value={pppoeUsername} onChange={(e) => setPppoeUsername(e.target.value)} />
                  {dupOwner && (
                    <span style={{ color: "var(--red)", fontSize: 12.5 }}>
                      {t(lang, "dupUsernameErr")} {dupOwner}
                    </span>
                  )}
                </label>
                <label>{t(lang, "pppoePassword")} ★<input type="password" value={pppoePassword} onChange={(e) => setPppoePassword(e.target.value)} /></label>
                <label>{t(lang, "fullName")} ★<input value={fullName} onChange={(e) => setFullName(e.target.value)} /></label>
                <label>{t(lang, "phone")} ★<input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+88017..." /></label>
                <label>{t(lang, "packageLabel")} ★
                  <select value={packageId} onChange={(e) => setPackageId(e.target.value)}>
                    {packages.map((p) => <option key={p.id} value={p.id}>{p.name} ({formatBDT(p.pricePaisa)})</option>)}
                  </select>
                </label>
                <label>{t(lang, "expireDate")} ★<input type="date" value={expireDate} onChange={(e) => setExpireDate(e.target.value)} /></label>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                  <label>{t(lang, "connType")}
                    <select value={connectionType} onChange={(e) => setConnectionType(e.target.value as "pppoe" | "mac")}>
                      <option value="pppoe">PPPoE</option>
                      <option value="mac">MAC</option>
                    </select>
                  </label>
                  <label>{t(lang, "mikrotikRouter")}
                    <select value={routerId} onChange={(e) => setRouterId(e.target.value)}>
                      <option value="">—</option>
                      {routers.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                    </select>
                  </label>
                </div>
                {connectionType === "mac" && (
                  <label>{t(lang, "macAddress")}<input value={macAddress} onChange={(e) => setMacAddress(e.target.value)} placeholder="AA:BB:CC:DD:EE:FF" /></label>
                )}
              </div>
            )}

            {step === 2 && (
              <div className="form" style={{ maxWidth: "100%" }}>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
                  <label>{t(lang, "popLabel")}
                    <select value={popId} onChange={(e) => { setPopId(e.target.value); setZoneId(""); setAreaId(""); }}>
                      <option value="">—</option>
                      {pops.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                  </label>
                  <label>{t(lang, "zoneLabel")}
                    <select value={zoneId} onChange={(e) => { setZoneId(e.target.value); setAreaId(""); }}>
                      <option value="">—</option>
                      {filteredZones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
                    </select>
                  </label>
                  <label>{t(lang, "areaLabel")}
                    <select value={areaId} onChange={(e) => setAreaId(e.target.value)}>
                      <option value="">—</option>
                      {filteredAreas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select>
                  </label>
                </div>
                <label>{t(lang, "subAreaLabel")}<input value={subArea} onChange={(e) => setSubArea(e.target.value)} /></label>
                <label>{t(lang, "addressLabel")}<input value={address} onChange={(e) => setAddress(e.target.value)} /></label>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                  <label>{t(lang, "emailLabel")}<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
                  <label>{t(lang, "altPhoneLabel")}<input value={altPhone} onChange={(e) => setAltPhone(e.target.value)} /></label>
                </div>
                <label>{t(lang, "nidNumberLabel")}<input value={nidNumber} onChange={(e) => setNidNumber(e.target.value)} /></label>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                  <label>{t(lang, "photoUploadLabel")}
                    <input type="file" accept="image/*" onChange={(e) => {
                      const f = e.target.files?.[0]; if (!f) return;
                      const r = new FileReader(); r.onload = () => setPhotoDataUrl(String(r.result ?? "")); r.readAsDataURL(f);
                    }} />
                  </label>
                  <label>{t(lang, "nidDocLabel")}
                    <input type="file" accept="image/*,.pdf" onChange={(e) => {
                      const f = e.target.files?.[0]; if (!f) return;
                      const r = new FileReader(); r.onload = () => setNidDocBase64(String(r.result ?? "")); r.readAsDataURL(f);
                    }} />
                  </label>
                </div>
                <label>{t(lang, "mapsLinkLabel")}<input value={googleMapsLink} onChange={(e) => setGoogleMapsLink(e.target.value)} placeholder="https://www.google.com/maps?q=24.37,88.60" /></label>
              </div>
            )}

            {step === 3 && (
              <div className="form" style={{ maxWidth: "100%" }}>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                  <label>{t(lang, "billDayLabel")}<input type="number" min={1} max={31} value={billDay} onChange={(e) => setBillDay(e.target.value)} /></label>
                  <label>{t(lang, "permDiscountLabel")}<input type="number" min={0} value={permanentDiscountTaka} onChange={(e) => setPermanentDiscountTaka(e.target.value)} /></label>
                </div>
                <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <input type="checkbox" checked={vipFlag} onChange={(e) => setVipFlag(e.target.checked)} />
                    <span>{t(lang, "vipSwitch")}</span>
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <input type="checkbox" checked={freeFlag} onChange={(e) => setFreeFlag(e.target.checked)} />
                    <span>{t(lang, "freeSwitch")}</span>
                  </label>
                </div>
                <label>{t(lang, "resellerLabel")}
                  <select value={resellerId} onChange={(e) => setResellerId(e.target.value)}>
                    <option value="">—</option>
                    {resellers.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                  </select>
                </label>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
                  <label>{t(lang, "onuVendorLabel")}<input value={onuVendor} onChange={(e) => setOnuVendor(e.target.value)} /></label>
                  <label>{t(lang, "onuMacLabel")}<input value={onuMac} onChange={(e) => setOnuMac(e.target.value)} /></label>
                  <label>{t(lang, "fiberMetersLabel")}<input type="number" min={0} value={fiberMetersUsed} onChange={(e) => setFiberMetersUsed(e.target.value)} /></label>
                </div>
                <label>{t(lang, "notesLabel")}<textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "space-between", marginTop: 18, gap: 10 }}>
              <button type="button" className="sc-btn" onClick={closeWizard}>{t(lang, "cancel")}</button>
              <div style={{ display: "flex", gap: 8 }}>
                {step > 1 && (
                  <button type="button" className="sc-btn" onClick={() => setStep((step - 1) as 1 | 2)}>
                    {t(lang, "backBtn")}
                  </button>
                )}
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
        </div>
      )}
    </Shell>
  );
}
