"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { useAppShell } from "../../components/Shell";
import { AuthShell } from "../../components/SiteShell";
import { PasswordField } from "../../components/ui";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { t } from "../../lib/i18n";

export default function LoginPage() {
  const router = useRouter();
  const { lang } = useAppShell();
  const [password, setPassword] = useState("");
  const [rememberMe, setRememberMe] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [brand, setBrand] = useState<{ companyName: string; logoDataUrl: string | null } | null>(null);

  // An ISP can give its own people /login/?isp=its-name to see its name and logo here.
  useEffect(() => {
    const slug = new URLSearchParams(window.location.search).get("isp");
    if (!slug) return;
    api<{ slug: string | null; companyName: string; logoDataUrl: string | null }>(`/v1/auth/branding?slug=${encodeURIComponent(slug)}`)
      .then((b) => b.slug && setBrand(b))
      .catch(() => {});
  }, []);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const email = String(new FormData(e.currentTarget).get("email") ?? "");
    setBusy(true);
    setErr(null);
    try {
      await api("/v1/auth/login", { method: "POST", json: { email, password, rememberMe } });
      localStorage.setItem("isp_signed_in", "1");
      await api("/v1/auth/preferences", { method: "PATCH", json: { lang } }).catch(() => {});
      router.replace("/dashboard/");
    } catch (ex) {
      setErr(errText(lang, ex));
      setBusy(false);
    }
  }

  return (
    <AuthShell
      title={t(lang, "s_signInTitle")}
      sub={t(lang, "s_signInSub")}
      brand={brand && (
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 24 }}>
          {brand.logoDataUrl && <img src={brand.logoDataUrl} alt="" style={{ width: 48, height: 48, objectFit: "contain", borderRadius: 12 }} />}
          <strong style={{ fontSize: 17 }}>{brand.companyName}</strong>
        </div>
      )}
    >
      <form className="form" onSubmit={onSubmit}>
        <label htmlFor="email">{t(lang, "emailOrUsernameLabel")}
          <input id="email" name="email" type="text" autoComplete="username" autoCapitalize="none" required />
        </label>
        <label htmlFor="password">{t(lang, "s_password")}
          <PasswordField id="password" value={password} onChange={setPassword} lang={lang} autoComplete="current-password" />
        </label>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <label className="check"><input type="checkbox" checked={rememberMe} onChange={(e) => setRememberMe(e.target.checked)} />{t(lang, "rememberMe")}</label>
          <Link href="/forgot-password/">{t(lang, "s_forgot")}</Link>
        </div>
        {err && <div className="error" role="alert">{err}</div>}
        <button type="submit" className="sc-btn primary big" disabled={busy}>{busy ? t(lang, "signingInBtn") : t(lang, "s_signIn")}</button>
        <Link href="/signup/" style={{ textAlign: "center" }}>{t(lang, "s_noAccount")}</Link>
      </form>
    </AuthShell>
  );
}
