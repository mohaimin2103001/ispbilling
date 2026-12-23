"use client";
import { useState } from "react";
import { useAdmin } from "../../../components/AdminShell";
import { featureName } from "../../../components/Pricing";
import { useAppShell } from "../../../components/Shell";
import { api } from "../../../lib/api";
import { errText } from "../../../lib/errors";
import { t, type DictKey } from "../../../lib/i18n";
import { useApi } from "../../../lib/useApi";

interface Plan { code: string; name: string; pricing: string; pricePaisa: number; clientLimit: number | null; staffLimit: number | null; branchLimit: number | null; routerLimit: number | null; resellerLimit: number | null; features: string[]; isPublic: boolean }
const LIMITS: [keyof Plan, DictKey][] = [["clientLimit", "s_customers"], ["staffLimit", "s_staff"], ["branchLimit", "s_branches"], ["routerLimit", "s_routers"], ["resellerLimit", "s_resellersRow"]];

export default function AdminPlans() {
  const { lang } = useAppShell();
  const editable = useAdmin().abilities.includes("settings");
  const { data, error, reload } = useApi<{ items: Plan[]; features: string[] }>("/v1/platform/plans");
  const [msg, setMsg] = useState<{ code: string; ok: boolean; text: string } | null>(null);
  return (
    <>
      <div className="page-head"><div><h1>{t(lang, "a_plans")}</h1><p>{t(lang, "a_planWarn")}</p></div></div>
      {error && <div className="error">{error}</div>}
      <div className="grid-2" style={{ marginTop: 0 }}>
        {data?.items.map((p) => (
          <form key={p.code} className="card form" style={{ maxWidth: "none", alignContent: "start" }} onSubmit={async (e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const lim = (k: string) => (String(f.get(k) ?? "") === "" ? null : Number(f.get(k)));
            try {
              await api(`/v1/platform/plans/${p.code}`, {
                method: "PATCH",
                json: {
                  name: String(f.get("name")), pricePaisa: f.has("price") ? Math.round(Number(f.get("price")) * 100) : p.pricePaisa,
                  clientLimit: lim("clientLimit"), staffLimit: lim("staffLimit"), branchLimit: lim("branchLimit"), routerLimit: lim("routerLimit"), resellerLimit: lim("resellerLimit"),
                  features: f.getAll("features"), isPublic: f.has("isPublic"),
                },
              });
              setMsg({ code: p.code, ok: true, text: t(lang, "a_saved") });
              reload();
            } catch (ex) {
              setMsg({ code: p.code, ok: false, text: errText(lang, ex) });
            }
          }}>
            <h2>{p.name}</h2>
            <fieldset disabled={!editable} style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 13, minWidth: 0 }}>
              <div className="row">
                <label>{t(lang, "a_planName")}<input name="name" defaultValue={p.name} required minLength={2} maxLength={40} /></label>
                {(p.pricing === "flat" || p.pricing === "sliding") && <label>{t(lang, p.pricing === "sliding" ? "a_planMin" : "a_planPrice")}<input name="price" type="number" min={0} defaultValue={p.pricePaisa / 100} required /></label>}
                {LIMITS.map(([k, label]) => <label key={k}>{t(lang, label)}<input name={k} type="number" min={0} max={1000000} defaultValue={(p[k] as number | null) ?? ""} placeholder={t(lang, "s_noLimit")} /></label>)}
              </div>
              <span className="hint">{t(lang, "a_limitHint")}</span>
              <h4>{t(lang, "a_modules")}</h4>
              <div className="row">{data.features.map((x) => <label key={x} className="check"><input type="checkbox" name="features" value={x} defaultChecked={p.features.includes(x)} />{featureName(lang, x)}</label>)}</div>
              <label className="check"><input type="checkbox" name="isPublic" defaultChecked={p.isPublic} />{t(lang, "a_planPublic")}</label>
            </fieldset>
            {msg?.code === p.code && <div className={msg.ok ? "success" : "error"} role="status">{msg.text}</div>}
            {editable && <div className="modal-actions"><button type="submit" className="sc-btn primary">{t(lang, "a_save")}</button></div>}
          </form>
        ))}
      </div>
    </>
  );
}
