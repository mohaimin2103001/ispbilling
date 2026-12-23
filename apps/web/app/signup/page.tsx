"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { usePlans } from "../../components/Pricing";
import { useAppShell } from "../../components/Shell";
import { AuthShell } from "../../components/SiteShell";
import { PasswordField } from "../../components/ui";
import { api } from "../../lib/api";
import { BD_DISTRICTS } from "../../lib/bdGeo";
import { errText } from "../../lib/errors";
import { formatNum } from "../../lib/format";
import { t, tf } from "../../lib/i18n";

export default function SignupPage() {
  const router = useRouter();
  const { lang } = useAppShell();
  const { data } = usePlans();
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const get = (k: string) => String(f.get(k) ?? "").trim();
    setBusy(true);
    setErr(null);
    try {
      await api("/v1/public/signup", {
        method: "POST",
        json: {
          companyName: get("companyName"), ownerName: get("ownerName"), phone: get("phone"), email: get("email"), password,
          ...(get("district") ? { district: get("district") } : {}), acceptTerms: true, website: get("website"),
        },
      });
      localStorage.setItem("isp_signed_in", "1");
      await api("/v1/auth/preferences", { method: "PATCH", json: { lang } }).catch(() => {});
      router.replace("/dashboard/");
    } catch (ex) {
      setErr(errText(lang, ex));
      setBusy(false);
    }
  }

  const sub = data && !data.signupOpen
    ? t(lang, "s_signupClosed")
    : tf(lang, "s_signUpSub", { d: formatNum(data?.trialDays ?? 30, lang), n: formatNum(data?.trialCapacity ?? 500, lang) });
  return (
    <AuthShell title={t(lang, "s_signUpTitle")} sub={sub}>
      <form className="form" onSubmit={onSubmit}>
        <label>{t(lang, "s_company")}<input name="companyName" required minLength={2} maxLength={80} autoComplete="organization" /></label>
        <label>{t(lang, "s_yourName")}<input name="ownerName" required minLength={2} maxLength={80} autoComplete="name" /></label>
        <div className="row">
          <label>{t(lang, "s_mobile")}<input name="phone" type="tel" required placeholder="01XXXXXXXXX" autoComplete="tel-national" /></label>
          <label>{t(lang, "s_district")}
            <select name="district" defaultValue="">
              <option value="">{t(lang, "s_chooseDistrict")}</option>
              {BD_DISTRICTS.map((d) => <option key={d.id} value={d.name}>{lang === "bn" ? d.bn_name : d.name}</option>)}
            </select>
          </label>
        </div>
        <label>{t(lang, "s_email")}<input name="email" type="email" required maxLength={200} autoComplete="email" /></label>
        <label htmlFor="password">{t(lang, "s_password")}
          <PasswordField id="password" value={password} onChange={setPassword} lang={lang} autoComplete="new-password" minLength={10} />
          <span className="hint">{t(lang, "s_passwordHint")}</span>
        </label>
        <div aria-hidden="true" style={{ position: "absolute", left: -9999 }}><input name="website" tabIndex={-1} autoComplete="off" /></div>
        <label className="check"><input type="checkbox" required />
          <span>{t(lang, "s_agree")} (<Link href="/terms/" target="_blank">{t(lang, "s_terms")}</Link>, <Link href="/privacy/" target="_blank">{t(lang, "s_privacy")}</Link>)</span>
        </label>
        {err && <div className="error" role="alert">{err}</div>}
        <button type="submit" className="sc-btn primary big" disabled={busy || data?.signupOpen === false}>{busy ? t(lang, "s_creating") : t(lang, "s_createAccount")}</button>
        <Link href="/login/" style={{ textAlign: "center" }}>{t(lang, "s_haveAccount")}</Link>
      </form>
    </AuthShell>
  );
}
