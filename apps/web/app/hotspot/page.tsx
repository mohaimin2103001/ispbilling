"use client";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState, type FormEvent } from "react";
import { SectionTrash } from "../../components/SectionTrash";
import { Shell, useAppShell } from "../../components/Shell";
import { TableBox } from "../../components/TableBox";
import { Modal } from "../../components/ui";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDateTime, formatMoney, formatNum } from "../../lib/format";
import { t, tf, type DictKey } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";
import { Clients } from "./Clients";
import {
  bytesText, dataText, EmptyRow, HS, methodText, minutesText, pushText, reasonText, secondsText, speedText,
  type HsPackage, type HsRouter, type Kind, type Push, type TabProps,
} from "./shared";
import { Vouchers } from "./Vouchers";

const TABS: [string, DictKey][] = [
  ["dashboard", "hs_dashboard"], ["mikrotik", "mikrotikNav"], ["clients", "hs_monthly"], ["packages", "hs_packages"], ["vouchers", "hs_vouchers"], ["active", "hs_active"],
];

export default function HotspotPage() {
  return (
    <Suspense>
      <Shell><HotspotInner /></Shell>
    </Suspense>
  );
}

function HotspotInner() {
  const { lang, me } = useAppShell();
  const go = useRouter();
  const asked = useSearchParams().get("tab");
  const tab = TABS.some(([k]) => k === asked) ? asked! : "dashboard";
  const canManage = !me || me.role === "merchant" || me.permissions.includes("hotspot.manage");
  const packages = useApi<{ items: HsPackage[] }>(`${HS}/packages`);
  const routers = useApi<{ items: HsRouter[] }>(`${HS}/routers`);
  const [notice, setNotice] = useState<string | null>(null);
  const props: TabProps = {
    lang, canManage, packages: packages.data?.items ?? null, routers: routers.data?.items ?? null, say: setNotice,
    refresh: () => (packages.reload(), routers.reload()),
  };
  return (
    <>
      <div className="toolbar">
        <h2 style={{ margin: 0 }}>{t(lang, "hs_title")}</h2>
        {canManage && <span style={{ marginLeft: "auto" }}><SectionTrash section="hotspot" lang={lang} onRestored={packages.reload} /></span>}
      </div>
      <div className="tabs" role="tablist">
        {TABS.map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} className={tab === key ? "active" : ""} onClick={() => {
            setNotice(null);
            go.push(key === "dashboard" ? "/hotspot/" : `/hotspot/?tab=${key}`);
          }}>{t(lang, label)}</button>
        ))}
      </div>
      {notice && <div className="notice" role="status" style={{ marginBottom: 12 }}>{notice}</div>}
      {(packages.error ?? routers.error) && <div className="error" style={{ marginBottom: 12 }}>{packages.error ?? routers.error}</div>}
      {tab === "dashboard" && <Dashboard {...props} />}
      {tab === "mikrotik" && <Mikrotiks {...props} />}
      {tab === "clients" && <Clients {...props} />}
      {tab === "packages" && <Packages {...props} />}
      {tab === "vouchers" && <Vouchers {...props} />}
      {tab === "active" && <Active {...props} />}
    </>
  );
}

/* ───────── Dashboard ───────── */

interface DashboardData {
  vouchers: { unused: number; active: number; expired: number; disabled: number; inStock: number; waiting: number };
  monthly: { active: number; expired: number; disabled: number; endingSoon: number; waiting: number };
  income: { todayPaisa: number; voucherPaisa: number; monthlyPaisa: number };
  recent: { id: string; kind: Kind; quantity: number; amountPaisa: number; method: string; receivedAt: string; receivedBy: string | null; clientName: string | null; clientCode: string | null; batchNo: number | null }[];
}
interface ActiveData {
  routers: { id: string; name: string; ok: boolean; reasonKey: string | null }[];
  items: { id: string; routerId: string; routerName: string; user: string; name: string | null; kind: Kind | null; packageName: string | null; address: string | null; mac: string | null; uptimeSeconds: number; bytesIn: number; bytesOut: number }[];
}

/** A router that did not answer is named, so a low count is never mistaken for the whole truth. */
function Unanswered({ data, lang }: { data: ActiveData | null; lang: TabProps["lang"] }) {
  const off = (data?.routers ?? []).filter((r) => !r.ok);
  if (off.length === 0) return null;
  return <div className="error" style={{ marginBottom: 12 }}>{t(lang, "hs_noLive")} {off.map((r) => `${r.name}: ${reasonText(lang, r.reasonKey)}`).join(" · ")}</div>;
}

function Dashboard({ lang, canManage, say, refresh }: TabProps) {
  const { data, error, reload } = useApi<DashboardData>(`${HS}/dashboard`);
  const live = useApi<ActiveData>(`${HS}/active`);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const n = (v: number | undefined) => (v === undefined ? "—" : formatNum(v, lang));
  const answered = live.data?.routers.some((r) => r.ok);
  const waiting = data ? data.vouchers.waiting + data.monthly.waiting : 0;
  const send = () => {
    setBusy(true);
    setErr(null);
    api<{ push: Push }>(`${HS}/push`, { method: "POST", json: {} })
      .then((r) => (say(pushText(lang, r.push)), reload(), refresh()))
      .catch((e: unknown) => setErr(errText(lang, e)))
      .finally(() => setBusy(false));
  };
  const cards: [DictKey, string, string?][] = [
    ["hs_onlineNow", live.data ? (answered ? n(live.data.items.length) : t(lang, "hs_noLiveShort")) : live.error ? "—" : "…"],
    ["hs_incomeToday", data ? formatMoney(data.income.todayPaisa, lang) : "—"],
    ["hs_incomeVoucher", data ? formatMoney(data.income.voucherPaisa, lang) : "—", t(lang, "hs_thisMonth")],
    ["hs_incomeMonthly", data ? formatMoney(data.income.monthlyPaisa, lang) : "—", t(lang, "hs_thisMonth")],
    ["hs_inStock", n(data?.vouchers.inStock), data ? tf(lang, "hs_unusedSold", { n: n(data.vouchers.unused - data.vouchers.inStock) }) : undefined],
    ["hs_vouchersRunning", n(data?.vouchers.active), data ? tf(lang, "hs_ended", { n: n(data.vouchers.expired) }) : undefined],
    ["hs_monthlyActive", n(data?.monthly.active), data ? tf(lang, "hs_ended", { n: n(data.monthly.expired) }) : undefined],
    ["hs_endingSoon", n(data?.monthly.endingSoon), t(lang, "hs_in3days")],
  ];
  return (
    <>
      {(err ?? error ?? live.error) && <div className="error" style={{ marginBottom: 12 }}>{err ?? error ?? live.error}</div>}
      <Unanswered data={live.data} lang={lang} />
      {waiting > 0 && (
        <div className="notice" style={{ marginBottom: 12, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <span>{tf(lang, "hs_waitingCount", { n: n(waiting) })}</span>
          {canManage && <button type="button" className="sc-btn" disabled={busy} onClick={send}>{t(lang, busy ? "hs_working" : "hs_sendNow")}</button>}
        </div>
      )}
      <div className="stats">
        {cards.map(([label, value, sub]) => <div key={label} className="stat"><div className="k">{t(lang, label)}</div><div className="v">{value}</div>{sub && <div className="sub">{sub}</div>}</div>)}
      </div>
      <h3 style={{ margin: "6px 0 10px" }}>{t(lang, "hs_recent")}</h3>
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "hs_time")}</th><th>{t(lang, "hs_for")}</th><th>{t(lang, "hs_quantity")}</th><th>{t(lang, "hs_amount")}</th><th>{t(lang, "paymentMethodLabel")}</th><th>{t(lang, "hs_by")}</th></tr></thead>
          <tbody>
            {(data?.recent ?? []).map((s) => (
              <tr key={s.id}>
                <td data-sort={s.receivedAt}>{formatDateTime(s.receivedAt, lang)}</td>
                <td>{s.kind === "monthly" ? `${s.clientName ?? "—"} (${formatNum(s.clientCode ?? "—", lang)})` : s.batchNo === null ? t(lang, "hs_vouchers") : tf(lang, "hs_batchVouchers", { b: n(s.batchNo) })}</td>
                <td>{tf(lang, s.kind === "monthly" ? "hs_nMonths" : "hs_nPieces", { n: n(s.quantity) })}</td>
                <td>{formatMoney(s.amountPaisa, lang)}</td>
                <td>{methodText(s.method, lang)}</td>
                <td>{s.receivedBy ?? "—"}</td>
              </tr>
            ))}
            <EmptyRow span={6} items={data?.recent ?? null} lang={lang} text="hs_noSales" />
          </tbody>
        </table>
      </TableBox>
    </>
  );
}

/* ───────── MikroTik ───────── */

type LiveRouter = { id: string } & (
  | { ok: true; servers: { name: string; interface: string | null; addressPool: string | null; dnsName: string | null; disabled: boolean }[]; userProfiles: { name: string }[]; userCount: number; activeCount: number }
  | { ok: false; reasonKey: string }
);

function Mikrotiks({ lang, canManage, routers, say, refresh }: TabProps) {
  const live = useApi<{ items: LiveRouter[] }>(`${HS}/routers/live`);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const of = new Map((live.data?.items ?? []).map((r) => [r.id, r]));
  const send = (id: string) => {
    setBusy(id);
    setErr(null);
    api<{ push: Push }>(`${HS}/push`, { method: "POST", json: { routerId: id } })
      .then((r) => (say(pushText(lang, r.push)), refresh(), live.reload()))
      .catch((e: unknown) => setErr(errText(lang, e)))
      .finally(() => setBusy(null));
  };
  return (
    <>
      <div className="toolbar">
        <span className="hint">{t(lang, "hs_m_hint")}</span>
        <button type="button" className="sc-btn" style={{ marginLeft: "auto" }} onClick={() => (live.reload(), refresh())}>{t(lang, "refreshBtn")}</button>
      </div>
      {(err ?? live.error) && <div className="error" style={{ marginBottom: 12 }}>{err ?? live.error}</div>}
      <TableBox>
        <table>
          <thead><tr><th>MikroTik</th><th>{t(lang, "hs_m_server")}</th><th>{t(lang, "hs_onlineNow")}</th><th>{t(lang, "hs_m_users")}</th><th>{t(lang, "hs_m_vouchers")}</th><th>{t(lang, "hs_monthly")}</th><th>{t(lang, "hs_waiting")}</th>{canManage && <th>{t(lang, "actionsCol")}</th>}</tr></thead>
          <tbody>
            {(routers ?? []).map((r) => {
              const l = of.get(r.id);
              return (
                <tr key={r.id}>
                  <td>{r.name}<span className="hint" style={{ display: "block" }}>{r.host}</span></td>
                  <td>
                    {!l ? t(lang, live.error ? "hs_noLiveShort" : "loadingText")
                      : !l.ok ? <><span className="pill red">{t(lang, "hs_noLiveShort")}</span><span className="hint" style={{ display: "block", marginTop: 3 }}>{reasonText(lang, l.reasonKey)}</span></>
                      : l.servers.length === 0 ? <span className="pill gray">{t(lang, "hs_m_none")}</span>
                      : l.servers.map((s) => (
                        <div key={s.name}><span className={`pill ${s.disabled ? "gray" : "green"}`}>{s.name}</span> <span className="hint">{[s.interface, s.dnsName, s.disabled ? t(lang, "hs_s_disabled") : null].filter(Boolean).join(" · ")}</span></div>
                      ))}
                  </td>
                  <td>{l?.ok ? formatNum(l.activeCount, lang) : "—"}</td>
                  <td>{l?.ok ? formatNum(l.userCount, lang) : "—"}</td>
                  <td>{formatNum(r.vouchers, lang)}</td>
                  <td>{formatNum(r.clients, lang)}</td>
                  <td>{formatNum(r.waiting, lang)}</td>
                  {canManage && <td><button type="button" className="sc-btn" disabled={r.waiting === 0 || busy !== null} onClick={() => send(r.id)}>{t(lang, busy === r.id ? "hs_working" : "hs_sendNow")}</button></td>}
                </tr>
              );
            })}
            <EmptyRow span={canManage ? 8 : 7} items={routers} lang={lang} text="hs_m_noRouter" />
          </tbody>
        </table>
      </TableBox>
    </>
  );
}

/* ───────── Packages ───────── */

function Packages({ lang, canManage, packages, say, refresh }: TabProps) {
  const [open, setOpen] = useState<{ kind: "form" | "delete"; row: HsPackage | null } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const remove = async (p: HsPackage) => {
    setErr(null);
    try {
      await api(`${HS}/packages/${p.id}`, { method: "DELETE" });
      say(tf(lang, "hs_p_deleted", { n: p.name }));
      refresh();
    } catch (e) {
      setErr(errText(lang, e));
    }
    setOpen(null);
  };
  return (
    <>
      <div className="toolbar">
        <span className="hint">{t(lang, "hs_p_hint")}</span>
        {canManage && <button type="button" className="sc-btn primary" style={{ marginLeft: "auto" }} onClick={() => setOpen({ kind: "form", row: null })}>{t(lang, "hs_p_new")}</button>}
      </div>
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "nameCol")}</th><th>{t(lang, "hs_p_kind")}</th><th>{t(lang, "hs_price")}</th><th>{t(lang, "hs_p_validity")}</th><th>{t(lang, "hs_p_speed")}</th><th>{t(lang, "hs_p_data")}</th><th>{t(lang, "hs_p_shared")}</th><th>{t(lang, "hs_p_inUse")}</th><th>{t(lang, "statusCol")}</th>{canManage && <th>{t(lang, "actionsCol")}</th>}</tr></thead>
          <tbody>
            {(packages ?? []).map((p) => (
              <tr key={p.id}>
                <td>{p.name}<span className="hint" style={{ display: "block" }}>{p.profileName}</span></td>
                <td>{t(lang, p.kind === "voucher" ? "hs_p_voucher" : "hs_p_monthly")}</td>
                <td>{formatMoney(p.pricePaisa, lang)}</td>
                <td data-sort={p.validityMinutes}>{p.kind === "monthly" ? tf(lang, "hs_nMonths", { n: formatNum(1, lang) }) : minutesText(p.validityMinutes, lang)}</td>
                <td data-sort={p.downMbps}>{speedText(p, lang)}</td>
                <td data-sort={p.dataLimitMb ?? Number.MAX_SAFE_INTEGER}>{dataText(p.dataLimitMb, lang)}</td>
                <td>{formatNum(p.sharedUsers, lang)}</td>
                <td>{formatNum(p.kind === "monthly" ? p.clients : p.vouchers, lang)}</td>
                <td><span className={`pill ${p.active ? "green" : "gray"}`}>{t(lang, p.active ? "a_on" : "a_off")}</span></td>
                {canManage && (
                  <td>
                    <div className="row-actions">
                      <button type="button" className="sc-btn" onClick={() => setOpen({ kind: "form", row: p })}>{t(lang, "editBtn")}</button>
                      <button type="button" className="sc-btn danger" onClick={() => setOpen({ kind: "delete", row: p })}>{t(lang, "deleteBtn")}</button>
                    </div>
                  </td>
                )}
              </tr>
            ))}
            <EmptyRow span={canManage ? 10 : 9} items={packages} lang={lang} text="hs_p_none" />
          </tbody>
        </table>
      </TableBox>
      {open?.kind === "form" && <PackageForm key={open.row?.id ?? "new"} row={open.row} lang={lang} onClose={() => setOpen(null)} onSaved={(push) => {
        setOpen(null);
        say(push ? `${t(lang, "hs_p_saved")} ${push.state === "pending" ? pushText(lang, push) : ""}` : t(lang, "hs_p_saved"));
        refresh();
      }} />}
      {open?.kind === "delete" && open.row && (
        <Modal title={t(lang, "deleteBtn")} onClose={() => setOpen(null)} lang={lang}>
          <p>{tf(lang, "hs_p_deleteAsk", { n: open.row.name })}</p>
          <div className="modal-actions">
            <button type="button" className="sc-btn" onClick={() => setOpen(null)}>{t(lang, "cancel")}</button>
            <button type="button" className="sc-btn danger" onClick={() => void remove(open.row!)}>{t(lang, "deleteBtn")}</button>
          </div>
        </Modal>
      )}
    </>
  );
}

const UNITS = { minutes: 1, hours: 60, days: 1440 } as const;

function PackageForm({ row, lang, onClose, onSaved }: { row: HsPackage | null; lang: TabProps["lang"]; onClose: () => void; onSaved: (push: Push | null) => void }) {
  const [kind, setKind] = useState<Kind>(row?.kind ?? "voucher");
  const startUnit = !row || row.validityMinutes % 1440 === 0 ? "days" : row.validityMinutes % 60 === 0 ? "hours" : "minutes";
  const [unit, setUnit] = useState<keyof typeof UNITS>(startUnit);
  const [f, setF] = useState({
    name: row?.name ?? "", price: row ? String(row.pricePaisa / 100) : "", length: row ? String(row.validityMinutes / UNITS[startUnit]) : "1",
    down: String(row?.downMbps ?? 5), up: String(row?.upMbps ?? 5), gb: row?.dataLimitMb ? String(row.dataLimitMb / 1024) : "", shared: String(row?.sharedUsers ?? 1), active: row?.active ?? true,
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const set = (k: "name" | "price" | "length" | "down" | "up" | "gb" | "shared") => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const json = {
      name: f.name, pricePaisa: Math.round(Number(f.price) * 100), dataLimitMb: f.gb.trim() ? Math.round(Number(f.gb) * 1024) : null, downMbps: Number(f.down), upMbps: Number(f.up), sharedUsers: Number(f.shared),
      ...(kind === "voucher" ? { validityMinutes: Math.round(Number(f.length) * UNITS[unit]) } : {}),
    };
    try {
      if (row) onSaved((await api<{ push: Push }>(`${HS}/packages/${row.id}`, { method: "PATCH", json: { ...json, active: f.active } })).push);
      else {
        await api(`${HS}/packages`, { method: "POST", json: { ...json, kind } });
        onSaved(null);
      }
    } catch (ex) {
      setErr(errText(lang, ex));
      setBusy(false);
    }
  };
  return (
    <Modal title={t(lang, row ? "hs_p_edit" : "hs_p_new")} onClose={onClose} lang={lang} wide>
      <form className="form" style={{ maxWidth: "100%" }} onSubmit={submit}>
        <div className="wiz-grid">
          <label>{t(lang, "nameCol")}<input required maxLength={60} value={f.name} onChange={set("name")} /></label>
          <label>{t(lang, "hs_p_kind")}
            <select value={kind} disabled={!!row} onChange={(e) => setKind(e.target.value as Kind)}>
              <option value="voucher">{t(lang, "hs_p_voucher")}</option>
              <option value="monthly">{t(lang, "hs_p_monthly")}</option>
            </select>
          </label>
          <label>{t(lang, kind === "monthly" ? "hs_p_priceMonthly" : "hs_p_priceVoucher")}<input type="number" min={0} step="0.01" required value={f.price} onChange={set("price")} /></label>
          {kind === "voucher" && (
            <label>{t(lang, "hs_p_validity")}
              <span style={{ display: "flex", gap: 8 }}>
                <input type="number" min={1} required value={f.length} onChange={set("length")} />
                <select value={unit} onChange={(e) => setUnit(e.target.value as keyof typeof UNITS)} aria-label={t(lang, "hs_p_unit")}>
                  <option value="minutes">{t(lang, "hs_minutes")}</option><option value="hours">{t(lang, "hs_hours")}</option><option value="days">{t(lang, "hs_days")}</option>
                </select>
              </span>
              <span className="hint">{t(lang, "hs_p_fromUse")}</span>
            </label>
          )}
          <label>{t(lang, "hs_p_down")}<input type="number" min={0.1} step="0.1" required value={f.down} onChange={set("down")} /></label>
          <label>{t(lang, "hs_p_up")}<input type="number" min={0.1} step="0.1" required value={f.up} onChange={set("up")} /></label>
          <label>{t(lang, "hs_p_gb")}<input type="number" min={0.01} step="any" value={f.gb} onChange={set("gb")} /><span className="hint">{t(lang, "hs_p_gbHint")}</span></label>
          <label>{t(lang, "hs_p_shared")}<input type="number" min={1} max={100} required value={f.shared} onChange={set("shared")} /><span className="hint">{t(lang, "hs_p_sharedHint")}</span></label>
        </div>
        {row && <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => setF((x) => ({ ...x, active: e.target.checked }))} />{t(lang, "hs_p_active")}</label>}
        {row && <p className="hint">{t(lang, row.kind === "voucher" ? "hs_p_editVoucher" : "hs_p_editMonthly")}</p>}
        {err && <div className="error">{err}</div>}
        <div className="modal-actions">
          <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "cancel")}</button>
          <button type="submit" className="sc-btn primary" disabled={busy}>{t(lang, busy ? "hs_working" : "save")}</button>
        </div>
      </form>
    </Modal>
  );
}

/* ───────── Active users ───────── */

function Active({ lang, canManage, routers, say }: TabProps) {
  const [routerId, setRouterId] = useState("");
  const { data, error, reload } = useApi<ActiveData>(`${HS}/active${routerId ? `?routerId=${routerId}` : ""}`);
  const [kick, setKick] = useState<ActiveData["items"][number] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const answered = data?.routers.some((r) => r.ok);
  const end = async (a: ActiveData["items"][number]) => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ removed: number }>(`${HS}/active/kick`, { method: "POST", json: { routerId: a.routerId, id: a.id, user: a.user } });
      say(tf(lang, r.removed > 0 ? "hs_a_kicked" : "hs_a_gone", { n: a.name ?? a.user }));
      reload();
    } catch (e) {
      setErr(errText(lang, e));
    }
    setBusy(false);
    setKick(null);
  };
  return (
    <>
      <div className="toolbar">
        <select value={routerId} onChange={(e) => setRouterId(e.target.value)} aria-label="MikroTik">
          <option value="">{t(lang, "hs_anyRouter")}</option>
          {(routers ?? []).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
        {data && answered && <strong>{tf(lang, "hs_a_count", { n: formatNum(data.items.length, lang) })}</strong>}
        <button type="button" className="sc-btn" style={{ marginLeft: "auto" }} onClick={reload}>{t(lang, "refreshBtn")}</button>
      </div>
      {(err ?? error) && <div className="error" style={{ marginBottom: 12 }}>{err ?? error}</div>}
      <Unanswered data={data} lang={lang} />
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "hs_a_user")}</th><th>{t(lang, "hs_p_kind")}</th><th>{t(lang, "packageCol")}</th><th>MikroTik</th><th>IP</th><th>MAC</th><th>{t(lang, "hs_a_since")}</th><th>{t(lang, "lg_down")}</th><th>{t(lang, "lg_up")}</th>{canManage && <th>{t(lang, "actionsCol")}</th>}</tr></thead>
          <tbody>
            {(data?.items ?? []).map((a) => (
              <tr key={`${a.routerId}${a.id}`}>
                <td>{a.name ? <>{a.name}<span className="hint" style={{ display: "block" }}>{a.user}</span></> : <code>{a.user}</code>}</td>
                <td>{t(lang, a.kind === "voucher" ? "hs_p_voucher" : a.kind === "monthly" ? "hs_p_monthly" : "hs_a_other")}</td>
                <td>{a.packageName ?? "—"}</td>
                <td>{a.routerName}</td>
                <td>{a.address ?? "—"}</td>
                <td>{a.mac ?? "—"}</td>
                <td data-sort={a.uptimeSeconds}>{secondsText(a.uptimeSeconds, lang)}</td>
                <td data-sort={a.bytesOut}>{bytesText(a.bytesOut, lang)}</td>
                <td data-sort={a.bytesIn}>{bytesText(a.bytesIn, lang)}</td>
                {canManage && <td><button type="button" className="sc-btn danger" onClick={() => setKick(a)}>{t(lang, "hs_a_kick")}</button></td>}
              </tr>
            ))}
            <EmptyRow span={canManage ? 10 : 9} items={error ? [] : (data?.items ?? null)} lang={lang} text={data && !answered ? "hs_noLiveShort" : "hs_a_none"} />
          </tbody>
        </table>
      </TableBox>
      {kick && (
        <Modal title={t(lang, "hs_a_kick")} onClose={() => setKick(null)} lang={lang}>
          <p>{tf(lang, "hs_a_kickAsk", { n: kick.name ?? kick.user })}</p>
          <div className="modal-actions">
            <button type="button" className="sc-btn" onClick={() => setKick(null)}>{t(lang, "cancel")}</button>
            <button type="button" className="sc-btn danger" disabled={busy} onClick={() => void end(kick)}>{t(lang, "hs_a_kick")}</button>
          </div>
        </Modal>
      )}
    </>
  );
}
