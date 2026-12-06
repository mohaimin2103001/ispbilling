"use client";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../../components/Shell";
import { api } from "../../../lib/api";
import { t } from "../../../lib/i18n";
import { useApi } from "../../../lib/useApi";

interface Pkg { id: string; name: string; pricePaisa: string | number; displaySpeedMbps: number }

export default function NewClientPage() {
  const { lang } = useAppShell();
  const router = useRouter();
  const { data } = useApi<{ items: Pkg[] }>("/v1/merchant/packages");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setErr(null);
    try {
      await api("/v1/merchant/clients", {
        method: "POST",
        json: {
          name: f.get("name"), phone: f.get("phone"), address: f.get("address") || undefined,
          pppoeUsername: f.get("pppoeUsername"), pppoePassword: f.get("pppoePassword"),
          packageId: f.get("packageId"), billDay: Number(f.get("billDay")),
        },
      });
      router.replace("/clients/");
    } catch (ex) {
      setErr((ex as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell>
      <form className="card form" onSubmit={submit}>
        <label>{t(lang, "fullName")}<input name="name" required /></label>
        <label>{t(lang, "phone")}<input name="phone" inputMode="tel" placeholder="017XXXXXXXX" required /></label>
        <label>{t(lang, "addressLabel")}<input name="address" /></label>
        <label>{t(lang, "pppoeUsername")}<input name="pppoeUsername" required pattern="[A-Za-z0-9._-]{3,64}" /></label>
        <label>{t(lang, "pppoePassword")}<input name="pppoePassword" type="password" minLength={6} required autoComplete="new-password" /></label>
        <label>{t(lang, "packageLabel")}
          <select name="packageId" required>
            {(data?.items ?? []).map((p) => <option key={p.id} value={p.id}>{p.name} · {p.displaySpeedMbps} Mbps</option>)}
          </select>
        </label>
        <label>{t(lang, "billDayMonthly")}<input name="billDay" type="number" min={1} max={31} defaultValue={10} required /></label>
        {err && <div className="error">{err}</div>}
        <button className="sc-btn primary" disabled={busy} type="submit">{busy ? t(lang, "saving") : t(lang, "save")}</button>
      </form>
    </Shell>
  );
}
