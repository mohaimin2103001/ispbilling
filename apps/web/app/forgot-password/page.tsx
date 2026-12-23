"use client";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useAppShell } from "../../components/Shell";
import { AuthShell } from "../../components/SiteShell";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { t } from "../../lib/i18n";

export default function ForgotPasswordPage() {
  const { lang } = useAppShell();
  const [done, setDone] = useState<"mail" | "desk" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const email = String(new FormData(e.currentTarget).get("email") ?? "").trim();
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ byEmail: boolean }>("/v1/public/forgot-password", { method: "POST", json: { email } });
      setDone(r.byEmail ? "mail" : "desk");
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setBusy(false);
    }
  }
  return (
    <AuthShell title={t(lang, "s_forgotTitle")} sub={t(lang, "s_forgotSub")}>
      {done ? (
        <div className="success" role="status">{t(lang, done === "mail" ? "s_forgotMail" : "s_forgotDesk")}</div>
      ) : (
        <form className="form" onSubmit={onSubmit}>
          <label>{t(lang, "emailOrUsernameLabel")}<input name="email" required minLength={3} autoCapitalize="none" autoComplete="username" /></label>
          {err && <div className="error" role="alert">{err}</div>}
          <button type="submit" className="sc-btn primary big" disabled={busy}>{t(lang, "s_forgotSend")}</button>
        </form>
      )}
      <p style={{ textAlign: "center", marginTop: 18 }}><Link href="/login/">{t(lang, "s_backToSignIn")}</Link></p>
    </AuthShell>
  );
}
