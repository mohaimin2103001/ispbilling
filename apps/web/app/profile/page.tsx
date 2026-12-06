"use client";
import { formatBDT } from "@isp/domain";
import { useEffect, useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDisplayDate, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";

const BD_GEO: Record<string, Record<string, string[]>> = {
  Dhaka: { Dhaka: ["Dhanmondi", "Mirpur", "Uttara", "Gulshan"], Gazipur: ["Gazipur Sadar", "Tongi"] },
  Rajshahi: { Rajshahi: ["Boalia", "Motihar", "Binodpur"], Bogura: ["Bogura Sadar", "Sherpur"] },
  Chattogram: { Chattogram: ["Panchlaish", "Kotwali", "Halishahar"], CoxsBazar: ["Sadar", "Teknaf"] },
};

interface ProfilePayload {
  profile: {
    personalName: string;
    photoDataUrl: string | null;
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
    planName: string;
    clientLimit: number;
    nextPaymentDate: string | null;
  };
  usedClients: number;
  effectiveClientLimit: number;
  twoFaEnabled: boolean;
  platformPayments: { id: string; amountPaisa: number; description: string; status: string; paidAt: string }[];
  completeness: { missingFields: string[]; completenessPercent: number };
}

export default function ProfilePage() {
  const { lang } = useAppShell();
  const [data, setData] = useState<ProfilePayload | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  // Personal
  const [personalName, setPersonalName] = useState("");
  const [division, setDivision] = useState("Rajshahi");
  const [district, setDistrict] = useState("Rajshahi");
  const [thana, setThana] = useState("Binodpur");
  const [nidNumber, setNidNumber] = useState("");
  const [nidDocBase64, setNidDocBase64] = useState("");

  // OTP
  const [otpTargetType, setOtpTargetType] = useState<"mobile" | "email">("mobile");
  const [otpTargetValue, setOtpTargetValue] = useState("");
  const [otpCode, setOtpCode] = useState("");
  const [otpSent, setOtpSent] = useState(false);

  // Password
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");

  // Business
  const [companyName, setCompanyName] = useState("");
  const [logoDataUrl, setLogoDataUrl] = useState("");
  const [tradeLicence, setTradeLicence] = useState("");
  const [businessAddress, setBusinessAddress] = useState("");
  const [supportPhone, setSupportPhone] = useState("");
  const [supportWhatsapp, setSupportWhatsapp] = useState("");
  const [supportHours, setSupportHours] = useState("");

  // Security / 2FA
  const [tfaSetup, setTfaSetup] = useState<{ secret: string; otpauthUri: string; backupCodes: string[] } | null>(null);
  const [tfaCode, setTfaCode] = useState("");
  const [tfaDisablePass, setTfaDisablePass] = useState("");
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
      setMsg("Personal profile saved.");
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Failed to save personal profile");
    }
  };

  const requestOtp = async () => {
    setErr(null);
    const res = await api<{ ok: boolean; devOtp?: string }>("/v1/merchant/profile/otp/request", {
      method: "POST",
      json: { targetType: otpTargetType, targetValue: otpTargetValue },
    });
    setOtpSent(true);
    setMsg(res.devOtp ? `OTP sent (dev OTP: ${res.devOtp})` : "OTP sent.");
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
      setMsg("Verified and updated.");
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "OTP verification failed");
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
      setMsg("Password updated.");
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Password change failed");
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
      setMsg("Business profile saved.");
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Failed to save business info");
    }
  };

  const districts = Object.keys(BD_GEO[division] ?? {});
  const thanas = BD_GEO[division]?.[district] ?? [];

  return (
    <Shell>
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}
      {msg && <div className="notice" style={{ marginBottom: 12, background: "var(--green-50)", color: "var(--green-700)" }}>{msg}</div>}

      {data && (
        <>
          <div className="banner" style={{ marginBottom: 16 }}>
            <div>
              <strong>Profile Completeness: {data.completeness.completenessPercent}%</strong>
              {data.completeness.missingFields.length > 0 && (
                <span style={{ color: "var(--muted)", marginLeft: 10 }}>
                  Missing: {data.completeness.missingFields.join(", ")}
                </span>
              )}
            </div>
            <span className="pill green">{data.profile.planName} · {data.usedClients} / {data.effectiveClientLimit} clients</span>
          </div>

          <div className="grid-2">
            {/* Personal Information */}
            <div className="card">
              <h3>Personal Information</h3>
              <form className="form" onSubmit={savePersonal} style={{ marginTop: 10 }}>
                <label>Name<input required value={personalName} onChange={(e) => setPersonalName(e.target.value)} /></label>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
                  <label>Division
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
                  {t(lang, "nidNumberLabel")}: {data.profile.nidLast4 ? `****-****-${data.profile.nidLast4}` : "—"}
                </div>
                <label>{t(lang, "nidNumberLabel")}<input value={nidNumber} onChange={(e) => setNidNumber(e.target.value)} placeholder="10-17" /></label>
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
                  <input placeholder="OTP" value={otpCode} onChange={(e) => setOtpCode(e.target.value)} />
                  <button type="button" className="sc-btn primary" onClick={verifyOtp}>{t(lang, "save")}</button>
                </div>
              )}

              <hr style={{ margin: "16px 0", borderColor: "var(--line)" }} />
              <h4>{t(lang, "changePasswordTitle")}</h4>
              <form className="form" onSubmit={changePassword}>
                <input type="password" required placeholder={t(lang, "currentPasswordLabel")} value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} />
                <input type="password" required minLength={10} placeholder={t(lang, "newPasswordLabel")} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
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
                <div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 6 }}>Invoice & Client App Preview</div>
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  {logoDataUrl && <img src={logoDataUrl} alt="Logo preview" style={{ width: 48, height: 48, objectFit: "contain", borderRadius: 8 }} />}
                  <div>
                    <strong>{companyName || "Your ISP Name"}</strong>
                    <div style={{ fontSize: 12.5, color: "var(--muted)" }}>{businessAddress}</div>
                    <div style={{ fontSize: 12.5, color: "var(--muted)" }}>Support: {supportPhone} · WhatsApp: {supportWhatsapp} ({supportHours})</div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Subscription Card (Read-Only) + Security (2FA, Sessions, Login History) */}
          <div className="grid-2">
            <div className="card">
              <h3>{t(lang, "myPackageTitle")}</h3>
              <p>{t(lang, "planLabel")}: <strong>{data.profile.planName}</strong> · {t(lang, "userLimitLabel")}: <strong>{data.usedClients} / {data.effectiveClientLimit}</strong></p>
              <p style={{ color: "var(--muted)", fontSize: 13 }}>{t(lang, "nextPaymentLabel")}: {data.profile.nextPaymentDate ? formatDisplayDate(data.profile.nextPaymentDate, lang) : t(lang, "trialLabel")}</p>
              <div className="table-wrap" style={{ marginTop: 10 }}>
                <table>
                  <thead><tr><th>{t(lang, "dateCol")}</th><th>{t(lang, "descriptionLabel")}</th><th>{t(lang, "amountTakaLabel")}</th><th>{t(lang, "statusCol")}</th></tr></thead>
                  <tbody>
                    {data.platformPayments.map((p) => (
                      <tr key={p.id}><td>{formatDisplayDate(p.paidAt, lang)}</td><td>{p.description}</td><td>{formatBDT(p.amountPaisa)}</td><td>{formatStatusLabel(p.status, lang)}</td></tr>
                    ))}
                    {data.platformPayments.length === 0 && <tr><td colSpan={4} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="card">
              <h3>{t(lang, "security2faTitle")}</h3>
              <p>2FA (TOTP): <span className={`pill ${data.twoFaEnabled ? "green" : "gray"}`}>{data.twoFaEnabled ? formatStatusLabel("active", lang) : formatStatusLabel("disabled", lang)}</span></p>
              {!data.twoFaEnabled && !tfaSetup && (
                <button type="button" className="sc-btn primary" onClick={async () => {
                  const res = await api<NonNullable<typeof tfaSetup>>("/v1/auth/2fa/setup", { method: "POST" });
                  setTfaSetup(res);
                }}>{t(lang, "enable2faBtn")}</button>
              )}
              {tfaSetup && (
                <div style={{ marginTop: 10, padding: 12, border: "1px solid var(--line)", borderRadius: 10 }}>
                  <div>Secret: <code>{tfaSetup.secret}</code></div>
                  <div style={{ fontSize: 12, color: "var(--muted)", wordBreak: "break-all" }}>URI: {tfaSetup.otpauthUri}</div>
                  <div style={{ marginTop: 8 }}>Backup Codes: <code>{tfaSetup.backupCodes.join(", ")}</code></div>
                  <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                    <input placeholder="6-digit TOTP" value={tfaCode} onChange={(e) => setTfaCode(e.target.value)} />
                    <button type="button" className="sc-btn primary" onClick={async () => {
                      await api("/v1/auth/2fa/enable", { method: "POST", json: { code: tfaCode } });
                      setTfaSetup(null);
                      setTfaCode("");
                      load();
                    }}>{t(lang, "enable2faBtn")}</button>
                  </div>
                </div>
              )}
              {data.twoFaEnabled && (
                <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
                  <input type="password" placeholder={t(lang, "currentPasswordLabel")} value={tfaDisablePass} onChange={(e) => setTfaDisablePass(e.target.value)} />
                  <input placeholder="6-digit TOTP" value={tfaCode} onChange={(e) => setTfaCode(e.target.value)} />
                  <button type="button" className="sc-btn" onClick={async () => {
                    await api("/v1/auth/2fa/disable", { method: "POST", json: { password: tfaDisablePass, code: tfaCode } });
                    setTfaDisablePass("");
                    setTfaCode("");
                    load();
                  }}>{t(lang, "disable2faBtn")}</button>
                </div>
              )}

              <h4 style={{ marginTop: 16 }}>{t(lang, "activeSessionsTitle")}</h4>
              {sessions.map((s) => (
                <div key={s.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 0", borderTop: "1px solid var(--line)", fontSize: 13 }}>
                  <span>{s.ipAddress ?? "—"} · {s.userAgent?.slice(0, 35) ?? "Browser"}</span>
                  {!s.isCurrent && (
                    <button type="button" className="sc-btn" onClick={async () => { await api(`/v1/auth/sessions/${s.id}`, { method: "DELETE" }); load(); }}>{t(lang, "deleteBtn")}</button>
                  )}
                </div>
              ))}

              <h4 style={{ marginTop: 16 }}>{t(lang, "loginHistoryTitle")}</h4>
              {history.slice(0, 5).map((h) => (
                <div key={h.id} style={{ fontSize: 12.5, color: "var(--muted)", borderTop: "1px solid var(--line)", padding: "4px 0" }}>
                  {new Date(h.at).toLocaleString(lang === "bn" ? "bn-BD" : "en-GB")} · {h.ip} · {h.ok ? t(lang, "okBadge") : t(lang, "failedLabel")}
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </Shell>
  );
}
