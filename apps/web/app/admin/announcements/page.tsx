"use client";
import { useState } from "react";
import { useAdmin } from "../../../components/AdminShell";
import { DateInput } from "../../../components/DateInput";
import { useAppShell } from "../../../components/Shell";
import { api } from "../../../lib/api";
import { errText } from "../../../lib/errors";
import { formatDisplayDate } from "../../../lib/format";
import { t, type DictKey } from "../../../lib/i18n";
import { useApi } from "../../../lib/useApi";

interface Item { id: string; titleEn: string; titleBn: string; bodyEn: string; bodyBn: string; level: string; planCodes: string[] | null; startsAt: string; endsAt: string | null; live: boolean }

export default function AdminAnnouncements() {
  const { lang } = useAppShell();
  const editable = useAdmin().abilities.includes("settings");
  const { data, error, reload } = useApi<{ items: Item[] }>("/v1/platform/announcements");
  const plans = useApi<{ items: { code: string; name: string }[] }>("/v1/platform/plans").data?.items ?? [];
  const [ends, setEnds] = useState("");
  const [err, setErr] = useState<string | null>(null);
  return (
    <>
      <div className="page-head"><h1>{t(lang, "a_announcements")}</h1></div>
      {error && <div className="error">{error}</div>}
      <div className="grid-2" style={{ marginTop: 0 }}>
        {editable && (
          <form className="card form" style={{ maxWidth: "none", alignContent: "start" }} onSubmit={async (e) => {
            e.preventDefault();
            const el = e.currentTarget;
            const f = new FormData(el);
            const g = (k: string) => String(f.get(k) ?? "").trim();
            const chosen = f.getAll("plans") as string[];
            try {
              await api("/v1/platform/announcements", { method: "POST", json: { titleBn: g("titleBn"), titleEn: g("titleEn"), bodyBn: g("bodyBn"), bodyEn: g("bodyEn"), level: g("level"), planCodes: chosen.length ? chosen : null, endsAt: ends ? `${ends}T23:59:59+06:00` : null } });
              el.reset();
              setEnds("");
              setErr(null);
              reload();
            } catch (ex) {
              setErr(errText(lang, ex));
            }
          }}>
            <h3>{t(lang, "a_annNew")}</h3>
            <label>{t(lang, "a_annTitleBn")}<input name="titleBn" required minLength={2} maxLength={120} /></label>
            <label>{t(lang, "a_annBodyBn")}<textarea name="bodyBn" rows={2} maxLength={2000} /></label>
            <label>{t(lang, "a_annTitleEn")}<input name="titleEn" required minLength={2} maxLength={120} /></label>
            <label>{t(lang, "a_annBodyEn")}<textarea name="bodyEn" rows={2} maxLength={2000} /></label>
            <div className="row">
              <label>{t(lang, "a_annLevel")}<select name="level">{["info", "warning", "critical"].map((l) => <option key={l} value={l}>{t(lang, `a_level_${l}` as DictKey)}</option>)}</select></label>
              <label>{t(lang, "a_annEnds")}<DateInput value={ends} onChange={setEnds} /></label>
            </div>
            <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
              <legend style={{ fontWeight: 500, padding: 0, marginBottom: 6 }}>{t(lang, "a_annFor")}</legend>
              <div className="row">{plans.map((p) => <label key={p.code} className="check"><input type="checkbox" name="plans" value={p.code} />{p.name}</label>)}</div>
            </fieldset>
            {err && <div className="error" role="alert">{err}</div>}
            <div className="modal-actions"><button type="submit" className="sc-btn primary">{t(lang, "a_publish")}</button></div>
          </form>
        )}
        <section className="card" style={{ alignSelf: "start" }}>
          <h3>{t(lang, "a_announcements")}</h3>
          {data?.items.length === 0 && <div className="hint">{t(lang, "a_nothing")}</div>}
          {data?.items.map((a) => (
            <div key={a.id} className="line" style={{ alignItems: "flex-start" }}>
              <div><strong>{lang === "bn" ? a.titleBn : a.titleEn}</strong><div>{lang === "bn" ? a.bodyBn : a.bodyEn}</div>
                <div className="hint">{t(lang, `a_level_${a.level}` as DictKey)} · {a.planCodes ? a.planCodes.map((c) => plans.find((p) => p.code === c)?.name ?? c).join(", ") : t(lang, "a_allPlans")}{a.endsAt ? ` · → ${formatDisplayDate(a.endsAt, lang)}` : ""}</div></div>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}><span className={`pill ${a.live ? "green" : "gray"}`}>{t(lang, a.live ? "a_live" : "a_ended")}</span>
                {editable && <button type="button" className="sc-btn" onClick={() => void api(`/v1/platform/announcements/${a.id}`, { method: "DELETE" }).then(reload).catch((ex) => setErr(errText(lang, ex)))}>{t(lang, "a_remove")}</button>}</div>
            </div>
          ))}
        </section>
      </div>
    </>
  );
}
