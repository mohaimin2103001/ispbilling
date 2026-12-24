"use client";
import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { StatePill, useAdmin } from "../../../components/AdminShell";
import { useAppShell } from "../../../components/Shell";
import { CopyBox, Modal } from "../../../components/ui";
import { api } from "../../../lib/api";
import { BD_DISTRICTS } from "../../../lib/bdGeo";
import { errText } from "../../../lib/errors";
import { formatDateTime, formatDisplayDate, formatNum } from "../../../lib/format";
import { t, tf, type DictKey } from "../../../lib/i18n";
import { useApi } from "../../../lib/useApi";
import { TableBox, usePageSize, type SortState } from "../../../components/TableBox";

interface Row { id: string; name: string; slug: string; createdAt: string; phone: string | null; email: string | null; state: string; planCode: string; endsAt: string | null; clientLimit: number | null; clients: number; online: number; lastActiveAt: string | null }
const STATES = ["trial", "active", "grace", "free", "trial_ended", "expired", "suspended"];

export default function MerchantsPage() {
  const { lang } = useAppShell();
  const admin = useAdmin();
  const [q, setQ] = useState("");
  const [asked, setAsked] = useState("");
  const [state, setState] = useState("");
  const [plan, setPlan] = useState("");
  const [sort, setSort] = useState("newest");
  const [page, setPage] = useState(1);
  const [pageSize] = usePageSize();
  const [by, setBy] = useState<SortState | null>(null);
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("new")) setAdding(true);
  }, []);
  useEffect(() => {
    const id = setTimeout(() => (setAsked(q.trim()), setPage(1)), 250);
    return () => clearTimeout(id);
  }, [q]);
  const { data, error, reload } = useApi<{ items: Row[]; total: number; pageSize: number }>(`/v1/platform/merchants?${new URLSearchParams({ q: asked, state, plan, sort, page: String(page), pageSize: String(pageSize), ...(by ? { by: by.key, dir: by.dir } : {}) })}`);
  const plans = useApi<{ items: { code: string; name: string }[] }>("/v1/platform/plans").data?.items ?? [];
  const n = (v: number) => formatNum(v.toLocaleString("en-IN"), lang);
  return (
    <>
      <div className="page-head">
        <h1>{t(lang, "a_merchants")}</h1>
        {admin.abilities.includes("merchants") && <button type="button" className="sc-btn primary" onClick={() => setAdding(true)}>{t(lang, "a_new")}</button>}
      </div>
      <div className="toolbar">
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t(lang, "a_find")} aria-label={t(lang, "a_find")} />
        <select value={state} onChange={(e) => (setState(e.target.value), setPage(1))} aria-label={t(lang, "a_colState")}>
          <option value="">{t(lang, "a_allStates")}</option>
          {STATES.map((s) => <option key={s} value={s}>{t(lang, `p_state_${s}` as DictKey)}</option>)}
        </select>
        <select value={plan} onChange={(e) => (setPlan(e.target.value), setPage(1))} aria-label={t(lang, "a_colPlan")}>
          <option value="">{t(lang, "a_allPlans")}</option>
          {plans.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}
        </select>
        <select value={sort} onChange={(e) => (setSort(e.target.value), setPage(1))} aria-label="sort">
          <option value="newest">{t(lang, "a_sortNew")}</option>
          <option value="clients">{t(lang, "a_sortClients")}</option>
          <option value="ending">{t(lang, "a_sortEnding")}</option>
          <option value="name">{t(lang, "a_sortName")}</option>
        </select>
      </div>
      {error && <div className="error">{error}</div>}
      <TableBox pager={{ page, total: data?.total ?? 0, onPage: setPage }} sort={{ value: by, onSort: (s) => (setBy(s), setPage(1)) }}>
        <table>
          <thead><tr><th data-key="merchant">{t(lang, "a_colMerchant")}</th><th data-key="state">{t(lang, "a_colState")}</th><th data-key="plan">{t(lang, "a_colPlan")}</th><th className="num" data-key="clients">{t(lang, "a_colClients")}</th><th data-key="ends">{t(lang, "a_colEnds")}</th><th data-key="active">{t(lang, "a_colActive")}</th><th data-key="joined">{t(lang, "a_colJoined")}</th></tr></thead>
          <tbody>
            {data?.items.map((m) => (
              <tr key={m.id}>
                <td><Link href={`/admin/merchant/?id=${m.id}`}><strong>{m.name}</strong></Link><div className="hint">{[m.email, m.phone && formatNum(m.phone, lang)].filter(Boolean).join(" · ") || m.slug}</div></td>
                <td><StatePill state={m.state} lang={lang} /></td>
                <td>{plans.find((p) => p.code === m.planCode)?.name ?? m.planCode}</td>
                <td className="num">{m.clientLimit === null ? n(m.clients) : tf(lang, "p_of", { a: n(m.clients), b: n(m.clientLimit) })}<div className="hint">{tf(lang, "a_onlineNow", { n: n(m.online) })}</div></td>
                <td>{m.endsAt ? formatDisplayDate(m.endsAt, lang) : "—"}</td>
                <td>{m.lastActiveAt ? formatDateTime(m.lastActiveAt, lang) : t(lang, "a_neverActive")}</td>
                <td>{formatDisplayDate(m.createdAt, lang)}</td>
              </tr>
            ))}
            {data?.items.length === 0 && <tr><td colSpan={7} className="empty">{t(lang, "a_nothing")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
      {adding && <NewMerchant plans={plans} onClose={() => (setAdding(false), reload())} />}
    </>
  );
}

function NewMerchant({ plans, onClose }: { plans: { code: string; name: string }[]; onClose: () => void }) {
  const { lang } = useAppShell();
  const [slug, setSlug] = useState("");
  const [touched, setTouched] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<{ id: string; setPasswordUrl: string } | null>(null);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const g = (k: string) => String(f.get(k) ?? "").trim();
    setBusy(true);
    setErr(null);
    try {
      setLink(await api("/v1/platform/merchants", {
        method: "POST",
        json: {
          companyName: g("companyName"), slug, ownerName: g("ownerName"), email: g("email"), planCode: g("planCode"), trialDays: Number(g("trialDays")), capacity: Number(g("capacity")),
          ...(g("phone") ? { phone: g("phone") } : {}), ...(g("district") ? { district: g("district") } : {}),
        },
      }));
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setBusy(false);
    }
  }
  if (link) {
    return (
      <Modal title={t(lang, "a_created")} lang={lang} onClose={onClose}>
        <p>{t(lang, "a_linkHelp")}</p>
        <CopyBox text={link.setPasswordUrl} lang={lang} />
        <div className="modal-actions"><Link className="sc-btn primary" href={`/admin/merchant/?id=${link.id}`}>{t(lang, "a_openAs")}</Link></div>
      </Modal>
    );
  }
  return (
    <Modal title={t(lang, "a_new")} lang={lang} onClose={onClose} wide>
      <form className="form" style={{ maxWidth: "none" }} onSubmit={submit}>
        <div className="row">
          <label>{t(lang, "s_company")}<input name="companyName" required minLength={2} maxLength={80} onChange={(e) => !touched && setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32))} /></label>
          <label>{t(lang, "a_slug")}<input value={slug} required onChange={(e) => (setTouched(true), setSlug(e.target.value.toLowerCase()))} /><span className="hint">{t(lang, "a_slugHint")}</span></label>
          <label>{t(lang, "a_owner")}<input name="ownerName" required minLength={2} maxLength={80} /></label>
          <label>{t(lang, "s_email")}<input name="email" type="email" required /></label>
          <label>{t(lang, "s_mobile")}<input name="phone" type="tel" placeholder="01XXXXXXXXX" /></label>
          <label>{t(lang, "s_district")}<select name="district" defaultValue=""><option value="">{t(lang, "s_chooseDistrict")}</option>{BD_DISTRICTS.map((d) => <option key={d.id} value={d.name}>{lang === "bn" ? d.bn_name : d.name}</option>)}</select></label>
          <label>{t(lang, "a_colPlan")}<select name="planCode" defaultValue="business">{plans.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</select></label>
          <label>{t(lang, "a_trialDays")}<input name="trialDays" type="number" min={1} max={180} defaultValue={30} required /></label>
          <label>{t(lang, "a_capacity")}<input name="capacity" type="number" min={1} defaultValue={500} required /></label>
        </div>
        {err && <div className="error" role="alert">{err}</div>}
        <div className="modal-actions"><button type="button" className="sc-btn" onClick={onClose}>{t(lang, "a_cancel")}</button><button type="submit" className="sc-btn primary" disabled={busy}>{t(lang, "a_create")}</button></div>
      </form>
    </Modal>
  );
}
