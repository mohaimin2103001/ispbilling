"use client";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { useAppShell } from "../../../components/Shell";
import { AuthShell } from "../../../components/SiteShell";
import { PasswordField } from "../../../components/ui";
import { api } from "../../../lib/api";
import { errText } from "../../../lib/errors";
import { t } from "../../../lib/i18n";

export default function AdminLoginPage() {
  const router = useRouter();
  const { lang } = useAppShell();
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const email = String(new FormData(e.currentTarget).get("email") ?? "").trim();
    setBusy(true);
    setErr(null);
    try {
      await api("/v1/platform/login", { method: "POST", json: { email, password } });
      router.replace("/admin/");
    } catch (ex) {
      setErr(errText(lang, ex));
      setBusy(false);
    }
  }
  return (
    <AuthShell title={t(lang, "a_signIn")} sub={t(lang, "a_signInSub")}>
      <form className="form" onSubmit={onSubmit}>
        <label>{t(lang, "s_email")}<input name="email" type="email" autoComplete="username" required /></label>
        <label htmlFor="password">{t(lang, "s_password")}<PasswordField id="password" value={password} onChange={setPassword} lang={lang} autoComplete="current-password" /></label>
        {err && <div className="error" role="alert">{err}</div>}
        <button type="submit" className="sc-btn primary big" disabled={busy}>{t(lang, "s_signIn")}</button>
      </form>
    </AuthShell>
  );
}
