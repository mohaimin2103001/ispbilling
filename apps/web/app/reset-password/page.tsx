"use client";
import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { useAppShell } from "../../components/Shell";
import { AuthShell } from "../../components/SiteShell";
import { PasswordField } from "../../components/ui";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { t } from "../../lib/i18n";

export default function ResetPasswordPage() {
  const { lang } = useAppShell();
  const [token, setToken] = useState("");
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const [done, setDone] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Take the secret out of the address bar, so it is not left in history or a screenshot.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get("token");
    if (!q) return;
    setToken(q);
    window.history.replaceState(null, "", window.location.pathname);
  }, []);
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (a !== b) return setErr(t(lang, "s_noMatch"));
    setBusy(true);
    setErr(null);
    try {
      await api("/v1/public/reset-password", { method: "POST", json: { token: token || "missing-link-token-0", password: a } });
      setDone(true);
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setBusy(false);
    }
  }
  return (
    <AuthShell title={t(lang, "s_resetTitle")} sub={t(lang, "s_resetSub")}>
      {done ? (
        <>
          <div className="success" role="status">{t(lang, "s_resetDone")}</div>
          <Link className="sc-btn primary big" href="/login/" style={{ marginTop: 16 }}>{t(lang, "s_signIn")}</Link>
        </>
      ) : (
        <form className="form" onSubmit={onSubmit}>
          <label htmlFor="new">{t(lang, "s_password")}<PasswordField id="new" value={a} onChange={setA} lang={lang} autoComplete="new-password" minLength={10} /><span className="hint">{t(lang, "s_passwordHint")}</span></label>
          <label htmlFor="again">{t(lang, "s_repeatPassword")}<PasswordField id="again" value={b} onChange={setB} lang={lang} autoComplete="new-password" minLength={10} /></label>
          {err && <div className="error" role="alert">{err}</div>}
          <button type="submit" className="sc-btn primary big" disabled={busy}>{t(lang, "s_resetSave")}</button>
          <Link href="/forgot-password/" style={{ textAlign: "center" }}>{t(lang, "s_forgotSend")}</Link>
        </form>
      )}
    </AuthShell>
  );
}
