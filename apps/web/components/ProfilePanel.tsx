"use client";
import { useEffect, useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { formatDateTime, formatNum } from "../lib/format";
import { t } from "../lib/i18n";
import { PasswordInput } from "./PasswordInput";
import { useAppShell } from "./Shell";

const BD_GEO: Record<string, Record<string, string[]>> = {
  Dhaka: { Dhaka: ["Dhanmondi", "Mirpur", "Uttara", "Gulshan"], Gazipur: ["Gazipur Sadar", "Tongi"] },
  Rajshahi: { Rajshahi: ["Boalia", "Motihar", "Binodpur"], Bogura: ["Bogura Sadar", "Sherpur"] },
  Chattogram: { Chattogram: ["Panchlaish", "Kotwali", "Halishahar"], CoxsBazar: ["Sadar", "Teknaf"] },
};

interface ProfilePayload {
  profile: {
    personalName: string;
    mobile: string;
    email: string;
    division: string | null;
    district: string | null;
    thana: string | null;
    nidLast4: string | null;
    companyName: string;
    logoDataUrl: string | null;
    tradeLicence: string | null;
    businessAddress: string | null;
    supportPhone: string | null;
    supportWhatsapp: string | null;
    supportHours: string | null;
  };
  completeness: { missingFields: string[]; completenessPercent: number };
}

const MISSING: Record<string, [string, string]> = {
  personalName: ["আপনার নাম", "Your name"],
  mobile: ["মোবাইল", "Mobile"],
  nid: ["NID", "NID"],
  companyName: ["ISP-র নাম", "ISP name"],
  logo: ["লোগো", "Logo"],
  supportPhone: ["সাপোর্ট ফোন", "Support phone"],
};

export function ProfilePanel() {
  const { lang } = useAppShell();
  const [data, setData] = useState<ProfilePayload | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const [personalName, setPersonalName] = useState("");
  const [division, setDivision] = useState("Rajshahi");
  const [district, setDistrict] = useState("Rajshahi");
  const [thana, setThana] = useState("Binodpur");
  const [nidNumber, setNidNumber] = useState("");
  const [nidDocBase64, setNidDocBase64] = useState("");

  const [otpTargetType, setOtpTargetType] = useState<"mobile" | "email">("mobile");
  const [otpTargetValue, setOtpTargetValue] = useState("");
  const [otpCode, setOtpCode] = useState("");
  const [otpSent, setOtpSent] = useState(false);

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");

  const [companyName, setCompanyName] = useState("");
  const [logoDataUrl, setLogoDataUrl] = useState("");
  const [tradeLicence, setTradeLicence] = useState("");
  const [businessAddress, setBusinessAddress] = useState("");
  const [supportPhone, setSupportPhone] = useState("");
  const [supportWhatsapp, setSupportWhatsapp] = useState("");
  const [supportHours, setSupportHours] = useState("");

  const [sessions, setSessions] = useState<{ id: string; ipAddress: string | null; userAgent: string | null; isCurrent: boolean }[]>([]);
  const [history, setHistory] = useState<{ id: number; ip: string; ok: boolean; at: string }[]>([]);

  const load = () => {
    api<ProfilePayload>("/v1/merchant/profile")
      .then((res) => {
        setData(res);
        setPersonalName(res.profile.personalName ?? "");
        if (res.profile.division && BD_GEO[res.profile.division]) setDivision(res.profile.division);
        if (res.profile.district) setDistrict(res.profile.district);
        if (res.profile.thana) setThana(res.profile.thana);
        setCompanyName(res.profile.companyName ?? "");
        setLogoDataUrl(res.profile.logoDataUrl ?? "");
        setTradeLicence(res.profile.tradeLicence ?? "");
        setBusinessAddress(res.profile.businessAddress ?? "");
        setSupportPhone(res.profile.supportPhone ?? "");
        setSupportWhatsapp(res.profile.supportWhatsapp ?? "");
        setSupportHours(res.profile.supportHours ?? "");
      })
      .catch((e: Error) => setErr(e.message));
    api<{ items: typeof sessions }>("/v1/auth/sessions").then((r) => setSessions(r.items)).catch(() => {});
    api<{ items: typeof history }>("/v1/auth/login-history").then((r) => setHistory(r.items)).catch(() => {});
  };

  useEffect(() => {
    load();
  }, []);

  const savePersonal = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    setMsg(null);
    try {
      await api("/v1/merchant/profile/personal", {
        method: "PATCH",
        json: {
          personalName,
          division,
          district,
          thana,
          ...(nidNumber && nidDocBase64 ? { nidNumber, nidDocBase64 } : {}),
        },
      });
      setNidNumber("");
      setNidDocBase64("");
      setMsg(t(lang, "savePersonalBtn") + " ✓");
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const requestOtp = async () => {
    setErr(null);
    const res = await api<{ ok: boolean; devOtp?: string }>("/v1/merchant/profile/otp/request", {
      method: "POST",
      json: { targetType: otpTargetType, targetValue: otpTargetValue },
    });
    setOtpSent(true);
    setMsg(res.devOtp ? `OTP: ${res.devOtp}` : "OTP ✓");
  };

  const verifyOtp = async () => {
    setErr(null);
    try {
      await api("/v1/merchant/profile/otp/verify", {
        method: "POST",
        json: { targetType: otpTargetType, targetValue: otpTargetValue, code: otpCode },
      });
      setOtpSent(false);
      setOtpCode("");
      setOtpTargetValue("");
      setMsg("OTP ✓");
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const changePassword = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      await api("/v1/merchant/profile/change-password", {
        method: "POST",
        json: { currentPassword, newPassword },
      });
      setCurrentPassword("");
      setNewPassword("");
      setMsg(t(lang, "updatePasswordBtn") + " ✓");
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const saveBusiness = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      await api("/v1/merchant/profile/business", {
        method: "PATCH",
        json: { companyName, logoDataUrl: logoDataUrl || null, tradeLicence, businessAddress, supportPhone, supportWhatsapp, supportHours },
      });
      setMsg(t(lang, "saveBusinessBtn") + " ✓");
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const districts = Object.keys(BD_GEO[division] ?? {});
  const thanas = BD_GEO[division]?.[district] ?? [];

  return (
    <div>
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}
      {msg && <div className="notice" style={{ marginBottom: 12, background: "var(--green-50)", color: "var(--green-700)" }}>{msg}</div>}

      {data && (
        <>
          <div className="card" style={{ marginBottom: 16 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <strong>{t(lang, "completenessBarLabel")}: {formatNum(data.completeness.completenessPercent, lang)}%</strong>
              {data.completeness.missingFields.length > 0 && (
                <span style={{ fontSize: 12.5, color: "var(--muted)" }}>
                  {data.completeness.missingFields.map((f) => (MISSING[f] ?? [f, f])[lang === "bn" ? 0 : 1]).join(", ")}
                </span>
              )}
            </div>
            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${data.completeness.completenessPercent}%` }} />
            </div>
          </div>

          <div className="grid-2" style={{ marginBottom: 16 }}>
            <div className="card">
              <h3>{t(lang, "personalInfoTitle")}</h3>
              <form className="form" onSubmit={savePersonal} style={{ marginTop: 10 }}>
                <label>{t(lang, "nameCol")}<input required value={personalName} onChange={(e) => setPersonalName(e.target.value)} /></label>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
                  <label>{t(lang, "divisionLabel")}
                    <select value={division} onChange={(e) => { const d = e.target.value; setDivision(d); const ds = Object.keys(BD_GEO[d] ?? {}); setDistrict(ds[0] ?? ""); setThana(BD_GEO[d]?.[ds[0] ?? ""]?.[0] ?? ""); }}>
                      {Object.keys(BD_GEO).map((d) => <option key={d} value={d}>{d}</option>)}
                    </select>
                  </label>
                  <label>{t(lang, "districtLabel")}
                    <select value={district} onChange={(e) => { const ds = e.target.value; setDistrict(ds); setThana(BD_GEO[division]?.[ds]?.[0] ?? ""); }}>
                      {districts.map((ds) => <option key={ds} value={ds}>{ds}</option>)}
                    </select>
                  </label>
                  <label>{t(lang, "thanaLabel")}
                    <select value={thana} onChange={(e) => setThana(e.target.value)}>
                      {thanas.map((th) => <option key={th} value={th}>{th}</option>)}
                    </select>
                  </label>
                </div>
                <div style={{ fontSize: 13, color: "var(--muted)" }}>
                  NID: {data.profile.nidLast4 ? `****-****-${data.profile.nidLast4}` : "—"}
                </div>
                <label>{t(lang, "nidNumberLabel")}<input value={nidNumber} onChange={(e) => setNidNumber(e.target.value)} placeholder={lang === "bn" ? "১০, ১৩ বা ১৭ ডিজিট" : "10, 13, or 17 digits"} /></label>
                <label>{t(lang, "nidDocLabel")}
                  <input type="file" accept="image/*,.pdf" onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (!f) return;
                    const r = new FileReader();
                    r.onload = () => setNidDocBase64(String(r.result ?? ""));
                    r.readAsDataURL(f);
                  }} />
                </label>
                <button type="submit" className="sc-btn primary">{t(lang, "savePersonalBtn")}</button>
              </form>

              <hr style={{ margin: "16px 0", borderColor: "var(--line)" }} />
              <h4>{t(lang, "phone")} / {t(lang, "emailInputLabel")} (OTP)</h4>
              <div style={{ fontSize: 13, color: "var(--muted)", marginBottom: 8 }}>
                {t(lang, "phone")}: {data.profile.mobile || "—"} · {t(lang, "emailInputLabel")}: {data.profile.email || "—"}
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <select value={otpTargetType} onChange={(e) => setOtpTargetType(e.target.value as "mobile" | "email")}>
                  <option value="mobile">{t(lang, "phone")}</option>
                  <option value="email">{t(lang, "emailInputLabel")}</option>
                </select>
                <input placeholder={t(lang, "phoneNumberPlaceholder")} value={otpTargetValue} onChange={(e) => setOtpTargetValue(e.target.value)} />
                <button type="button" className="sc-btn" onClick={requestOtp}>{t(lang, "sendBtn")} OTP</button>
              </div>
              {otpSent && (
                <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                  <input placeholder={t(lang, "otpInputPlaceholder")} value={otpCode} onChange={(e) => setOtpCode(e.target.value)} />
                  <button type="button" className="sc-btn primary" onClick={verifyOtp}>{t(lang, "save")}</button>
                </div>
              )}

              <hr style={{ margin: "16px 0", borderColor: "var(--line)" }} />
              <h4>{t(lang, "changePasswordTitle")}</h4>
              <form className="form" onSubmit={changePassword}>
                <PasswordInput required placeholder={t(lang, "currentPasswordLabel")} value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} />
                <PasswordInput required minLength={10} placeholder={t(lang, "newPasswordLabel")} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
                <button type="submit" className="sc-btn">{t(lang, "updatePasswordBtn")}</button>
              </form>
            </div>

            <div className="card">
              <h3>{t(lang, "businessInfoTitle")}</h3>
              <form className="form" onSubmit={saveBusiness} style={{ marginTop: 10 }}>
                <label>{t(lang, "businessNameLabel")}<input required value={companyName} onChange={(e) => setCompanyName(e.target.value)} /></label>
                <label>{t(lang, "logoUrlLabel")}
                  <input type="file" accept="image/*" onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (!f) return;
                    const r = new FileReader();
                    r.onload = () => setLogoDataUrl(String(r.result ?? ""));
                    r.readAsDataURL(f);
                  }} />
                </label>
                <label>{t(lang, "tradeLicenceLabel")}<input value={tradeLicence} onChange={(e) => setTradeLicence(e.target.value)} /></label>
                <label>{t(lang, "businessAddrLabel")}<input value={businessAddress} onChange={(e) => setBusinessAddress(e.target.value)} /></label>
                <label>{t(lang, "supportPhoneLabel")}<input value={supportPhone} onChange={(e) => setSupportPhone(e.target.value)} /></label>
                <label>{t(lang, "supportWhatsappLabel")}<input value={supportWhatsapp} onChange={(e) => setSupportWhatsapp(e.target.value)} /></label>
                <label>{t(lang, "supportHoursLabel")}<input value={supportHours} onChange={(e) => setSupportHours(e.target.value)} placeholder="9 AM - 11 PM" /></label>
                <button type="submit" className="sc-btn primary">{t(lang, "saveBusinessBtn")}</button>
              </form>

              <div className="card" style={{ marginTop: 16, background: "var(--surface2)" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  {logoDataUrl && <img src={logoDataUrl} alt="" style={{ width: 48, height: 48, objectFit: "contain", borderRadius: 8 }} />}
                  <div>
                    <strong>{companyName || "AutoNovaQ ISP"}</strong>
                    <div style={{ fontSize: 12.5, color: "var(--muted)" }}>{businessAddress}</div>
                    <div style={{ fontSize: 12.5, color: "var(--muted)" }}>{supportPhone} · {supportWhatsapp}</div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className="grid-2">
            <div className="card">
              <h3>{t(lang, "activeSessionsTitle")}</h3>
              {sessions.map((s) => (
                <div key={s.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 0", borderTop: "1px solid var(--line)", fontSize: 13 }}>
                  <span>{s.ipAddress ?? "—"} · {s.userAgent?.slice(0, 40) ?? "Browser"}</span>
                  {!s.isCurrent && (
                    <button type="button" className="sc-btn" onClick={async () => { await api(`/v1/auth/sessions/${s.id}`, { method: "DELETE" }); load(); }}>
                      {t(lang, "signOutSessionBtn")}
                    </button>
                  )}
                </div>
              ))}
            </div>

            <div className="card">
              <h3>{t(lang, "loginHistoryTitle")}</h3>
              {history.slice(0, 10).map((h) => (
                <div key={h.id} style={{ fontSize: 12.5, color: "var(--muted)", borderTop: "1px solid var(--line)", padding: "6px 0" }}>
                  {formatDateTime(h.at, lang)} · {h.ip} · {h.ok ? t(lang, "okBadge") : t(lang, "failedLabel")}
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
