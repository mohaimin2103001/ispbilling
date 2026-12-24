"use client";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { PasswordInput } from "../../../components/PasswordInput";
import { DateInput } from "../../../components/DateInput";
import { Shell, useAppShell } from "../../../components/Shell";
import { api } from "../../../lib/api";
import { errText } from "../../../lib/errors";
import { t } from "../../../lib/i18n";
import { useApi } from "../../../lib/useApi";

interface Pkg { id: string; name: string; pricePaisa: string | number; displaySpeedMbps: number }

export default function NewClientPage() {
  const { lang } = useAppShell();
  const router = useRouter();
  const { data } = useApi<{ items: Pkg[] }>("/v1/merchant/packages");
  const [pops, setPops] = useState<{ id: string; name: string }[]>([]);
  const [zones, setZones] = useState<{ id: string; popId: string; name: string }[]>([]);
  const [areas, setAreas] = useState<{ id: string; popId: string; zoneId: string | null; name: string }[]>([]);
  const [popId, setPopId] = useState("");
  const [zoneId, setZoneId] = useState("");
  const [areaId, setAreaId] = useState("");
  const [routers, setRouters] = useState<{ id: string; name: string }[]>([]);
  const [routerId, setRouterId] = useState("");
  /** A reseller's POP, and a sub-reseller's zone, are fixed. */
  const [place, setPlace] = useState<{ popId: string; zoneId: string | null } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ pops: typeof pops; zones: typeof zones; areas: typeof areas; routers: typeof routers; place: typeof place }>("/v1/merchant/hierarchy/options")
      .then((r) => {
        setPops(r.pops); setZones(r.zones); setAreas(r.areas); setRouters(r.routers); setPlace(r.place);
        if (r.place) { setPopId(r.place.popId); setZoneId(r.place.zoneId ?? ""); }
      })
      .catch(() => {});
  }, []);

  const [connectionDate, setConnectionDate] = useState(() => new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 10));
  const filteredZones = popId ? zones.filter((z) => z.popId === popId) : [];
  const filteredAreas = zoneId ? areas.filter((a) => a.zoneId === zoneId) : [];

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setErr(null);
    try {
      await api("/v1/merchant/clients", {
        method: "POST",
        json: {
          name: f.get("name"),
          phone: f.get("phone"),
          address: f.get("address") || undefined,
          pppoeUsername: f.get("pppoeUsername"),
          pppoePassword: f.get("pppoePassword"),
          packageId: f.get("packageId"),
          billDay: Number(f.get("billDay")),
          connectionDate,
          routerId: routerId || null,
          popId: popId || undefined,
          zoneId: zoneId || undefined,
          areaId: areaId || undefined,
        },
      });
      router.replace("/clients/");
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell>
      <form className="card form" onSubmit={submit}>
        <label>{t(lang, "fullName")}<input name="name" required /></label>
        <label>{t(lang, "phone")}<input name="phone" inputMode="tel" placeholder="017XXXXXXXX" required /></label>
        <label>{t(lang, "popLabel")}
          <select value={popId} disabled={!!place} onChange={(e) => { setPopId(e.target.value); setZoneId(""); setAreaId(""); }}>
            <option value="">—</option>
            {pops.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label>{t(lang, "zoneLabel")}
          <select value={zoneId} disabled={!popId || !!place?.zoneId} onChange={(e) => { setZoneId(e.target.value); setAreaId(""); }}>
            <option value="">—</option>
            {filteredZones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
          </select>
        </label>
        <label>{t(lang, "areaLabel")}
          <select value={areaId} disabled={!zoneId} onChange={(e) => setAreaId(e.target.value)}>
            <option value="">—</option>
            {filteredAreas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
        <label>{t(lang, "addressLabel")}<input name="address" /></label>
        <label>{t(lang, "pppoeUsername")}<input name="pppoeUsername" required pattern="[A-Za-z0-9._-]{3,64}" /></label>
        <label>{t(lang, "pppoePassword")}<PasswordInput name="pppoePassword" minLength={6} required /></label>
        <label>{t(lang, "packageLabel")}
          <select name="packageId" required>
            {(data?.items ?? []).map((p) => <option key={p.id} value={p.id}>{p.name} · {p.displaySpeedMbps} Mbps</option>)}
          </select>
        </label>
        <label>{t(lang, "cd_label")} *<DateInput required value={connectionDate} onChange={setConnectionDate} /></label>
        <label>{t(lang, "billDayMonthly")}<input name="billDay" type="number" min={1} max={31} defaultValue={10} required /></label>
        <label>{t(lang, "mikrotikRouter")}
          <select value={routerId} onChange={(e) => setRouterId(e.target.value)}>
            <option value="">{t(lang, "noMikrotikOption")}</option>
            {routers.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
        </label>
        {err && <div className="error">{err}</div>}
        <button className="sc-btn primary" disabled={busy} type="submit">{busy ? t(lang, "saving") : t(lang, "save")}</button>
      </form>
    </Shell>
  );
}
