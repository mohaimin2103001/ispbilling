"use client";
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { CopyIdField } from "../../components/CopyIdBadge";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/ui";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatMoney, formatNum, formatPercent } from "../../lib/format";
import { t, tf, type DictKey, type Lang } from "../../lib/i18n";
import { splitPrice, type Rate, type ShareMode } from "../../lib/reseller-rate";
import type { ResellerItem } from "./types";

interface Setup {
  abilities: { key: string; group: string; roles: string[]; startsOn: string[] }[];
  parentAbilities: Record<string, boolean> | null;
  place: { popId: string; popName: string; zoneId: string | null; zoneName: string | null } | null;
  pops: { id: string; name: string }[];
  zones: { id: string; name: string; popId: string }[];
  routers: { id: string; name: string }[];
  packages: { id: string; name: string; pricePaisa: number; routerIds: string[] }[];
  olts: { id: string; name: string; routerId: string | null }[];
}
type Source = "merchant" | "own" | "mac";
/** router id, or ANY for packages sold without a chosen MikroTik */
type Rates = Record<string, Record<string, Rate>>;
const ANY = "any";
/** These two follow from the MikroTik and OLT choices, so they are shown but not switched. */
const DERIVED = new Set(["ownMikrotik", "oltView"]);
const GROUPS = ["clients", "money", "area", "network"] as const;

function firstState(r: ResellerItem | null) {
  const rates: Rates = {};
  for (const p of r?.packageRates ?? []) {
    (rates[p.routerId ?? ANY] ??= {})[p.packageId] = { type: p.shareType, value: p.shareType === "percent" ? p.sharePercent : p.shareTaka };
  }
  return {
    name: r?.name ?? "", email: "", password: "", phone: r?.phone ?? "", address: r?.address ?? "", nidNumber: r?.nidNumber ?? "",
    // The old form also had a longest number of days; it is the same thing now.
    promiseDays: r ? Math.max(r.promiseDays ?? 0, r.maxExtendDays ?? 0) : 3,
    freeLineLimit: r?.freeLineLimit ?? 5,
    maxDiscountTaka: Math.round((r?.maxDiscountPaisa ?? 0) / 100),
    docNid: !!r?.docNid, docTradeLicense: !!r?.docTradeLicense, docPhoto: !!r?.docPhoto,
    permCustomClientId: !!r?.permCustomClientId, clientIdCustomName: r?.clientIdCustomName ?? "", clientIdStart: r?.clientIdStart ?? "100",
    popId: r?.popId ?? "", zoneId: r?.zoneId ?? "",
    source: (r?.hasOwnMikrotik ? "own" : r?.isMacPartner ? "mac" : "merchant") as Source,
    shareMode: (r?.shareMode ?? "package") as ShareMode, sharePercent: r?.sharePercent ?? 0,
    oltIds: r?.allowedOltIds ?? [],
    permClients: r?.permClients ?? true, permProfile: r?.permProfile ?? true, permClientTransfer: !!r?.permClientTransfer,
    permLoginAs: r?.permLoginAs ?? true, useOwnGateway: !!r?.useOwnGateway,
    rates,
    abilities: (r?.abilities ?? {}) as Record<string, boolean>,
  };
}

export function ResellerForm({ lang, editing, parent, onClose, onSaved }: {
  lang: Lang; editing: ResellerItem | null; parent: ResellerItem | null; onClose: () => void; onSaved: (name: string) => void;
}) {
  const role = editing?.role ?? (!parent ? "reseller" : parent.role === "sub_reseller" ? "retailer" : "sub_reseller");
  const [f, setF] = useState(() => firstState(editing));
  const set = (patch: Partial<typeof f>) => setF((x) => ({ ...x, ...patch }));
  const [setup, setSetup] = useState<Setup | null>(null);
  const [showPass, setShowPass] = useState(false);
  const [fill, setFill] = useState<Rate>({ type: "fixed", value: 0 });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api<Setup>(`/v1/merchant/resellers/eligible-packages${parent ? `?parentId=${parent.id}` : ""}`)
      .then((d) => {
        setSetup(d);
        setF((x) => ({
          ...x,
          popId: d.place?.popId ?? (x.popId || (d.pops.length === 1 ? d.pops[0]!.id : "")),
          zoneId: d.place?.zoneId ?? x.zoneId,
          abilities: editing ? x.abilities : Object.fromEntries(d.abilities.map((a) => [a.key, a.startsOn.includes(role)])),
        }));
      })
      .catch((e) => setErr(errText(lang, e)));
    // The form is mounted anew for every reseller.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const above = parent?.name ?? t(lang, "rs_merchant");
  const own = f.source === "own";
  const groups = useMemo(() => {
    if (!setup || own) return [];
    const list = f.source === "mac" ? [] : setup.routers.map((r) => ({ key: r.id, name: r.name, packages: setup.packages.filter((p) => p.routerIds.includes(r.id)) }));
    const loose = f.source === "mac" || !setup.routers.length || f.rates[ANY] || setup.packages.some((p) => !p.routerIds.length);
    return loose ? [...list, { key: ANY, name: t(lang, f.source === "mac" ? "rs_noMikrotikPackages" : "rs_anyMikrotik"), packages: setup.packages }] : list;
  }, [setup, own, f.source, f.rates, lang]);
  const chosen = groups
    .map((g) => ({ ...g, packages: g.packages.filter((p) => f.rates[g.key]?.[p.id]) }))
    .filter((g) => g.packages.length > 0);
  const chosenRouters = chosen.map((g) => g.key).filter((k) => k !== ANY);
  // Only OLTs behind the permitted MikroTiks, or OLTs not tied to one.
  const olts = (setup?.olts ?? []).filter((o) => !o.routerId || !chosenRouters.length || chosenRouters.includes(o.routerId));
  const oltIds = f.oltIds.filter((id) => olts.some((o) => o.id === id));
  const zones = (setup?.zones ?? []).filter((z) => z.popId === f.popId);

  const setRate = (router: string, pkg: string, rate: Rate | null) => setF((x) => {
    const group = { ...x.rates[router] };
    if (rate) group[pkg] = rate; else delete group[pkg];
    return { ...x, rates: { ...x.rates, [router]: group } };
  });
  const setRouter = (g: (typeof groups)[number], on: boolean) => setF((x) => ({
    ...x,
    rates: { ...x.rates, [g.key]: on ? Object.fromEntries(g.packages.map((p) => [p.id, x.rates[g.key]?.[p.id] ?? { ...fill }])) : {} },
  }));

  const abilityOn = (key: string): boolean => {
    if (key === "ownMikrotik") return own;
    if (key === "oltView") return own || oltIds.length > 0;
    if (key === "oltAdd") return own && (f.abilities[key] ?? true);
    return !!f.abilities[key] && blockedBecause(key) === null;
  };
  /** Why a switch cannot be used at all, or null. */
  const blockedBecause = (key: string): DictKey | null => {
    if (key === "oltAdd" && !own) return "rs_needOwnMikrotik";
    const a = setup?.abilities.find((x) => x.key === key);
    if (a && a.group !== "network" && setup?.parentAbilities && !setup.parentAbilities[key]) return "rs_parentLacks";
    return null;
  };
  const shown = (setup?.abilities ?? []).filter((a) => a.roles.includes(role));
  const canCount = shown.filter((a) => abilityOn(a.key)).length;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      const json = {
        name: f.name.trim(), phone: f.phone || null, address: f.address || null, nidNumber: f.nidNumber || null,
        promiseDays: f.promiseDays, freeLineLimit: f.freeLineLimit, maxDiscountTaka: f.maxDiscountTaka,
        docNid: f.docNid, docTradeLicense: f.docTradeLicense, docPhoto: f.docPhoto,
        permCustomClientId: f.permCustomClientId, clientIdCustomName: f.clientIdCustomName || null, clientIdStart: f.clientIdStart || null,
        popId: f.popId || null, ...(role === "reseller" ? {} : { zoneId: f.zoneId || null }),
        hasOwnMikrotik: own, isMacPartner: f.source === "mac",
        shareMode: f.shareMode, sharePercent: f.sharePercent,
        ...(own ? {} : {
          routerPackages: chosen.map((g) => ({
            routerId: g.key === ANY ? null : g.key,
            packages: g.packages.map((p) => {
              const r = f.rates[g.key]![p.id]!;
              return { packageId: p.id, shareType: r.type, shareTaka: r.type === "fixed" ? r.value : 0, sharePercent: r.type === "percent" ? r.value : 0 };
            }),
          })),
        }),
        allowedOltIds: oltIds,
        abilities: Object.fromEntries(shown.filter((a) => !DERIVED.has(a.key)).map((a) => [a.key, abilityOn(a.key)])),
        permClients: f.permClients, permProfile: f.permProfile, permClientTransfer: f.permClientTransfer,
        permLoginAs: f.permLoginAs, useOwnGateway: f.useOwnGateway,
      };
      if (editing) {
        await api(`/v1/merchant/resellers/${editing.id}`, { method: "PATCH", json: { ...json, ...(f.password ? { password: f.password } : {}) } });
      } else {
        await api("/v1/merchant/resellers", { method: "POST", json: { ...json, email: f.email, password: f.password, role, parentUserId: parent?.id ?? null } });
      }
      onSaved(f.name.trim());
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setBusy(false);
    }
  }

  const check = (label: string, on: boolean, change: (v: boolean) => void) => (
    <label className="check"><input type="checkbox" checked={on} onChange={(e) => change(e.target.checked)} /><span>{label}</span></label>
  );
  const pick = <T extends string>(name: string, value: T, current: T, title: string, note: string, choose: (v: T) => void) => (
    <label className={`rs-pick${value === current ? " on" : ""}`}>
      <input type="radio" name={name} checked={value === current} onChange={() => choose(value)} />
      <span><strong>{title}</strong><small>{note}</small></span>
    </label>
  );
  const toggle = (key: string, title: string, on: boolean, change: ((v: boolean) => void) | null, note?: string): ReactNode => (
    <label key={key} className={`rs-perm${on ? " on" : ""}`}>
      <input type="checkbox" checked={on} disabled={!change} onChange={(e) => change?.(e.target.checked)} />
      <span>{title}{note && <small>{note}</small>}</span>
      <span className={`pill ${on ? "green" : "gray"}`}><Icon name={on ? "check" : "close"} size={13} />{t(lang, on ? "rs_can" : "rs_cannot")}</span>
    </label>
  );

  const example = setup?.packages[0]?.pricePaisa ?? 52_500;
  const exampleSplit = splitPrice(example, f.shareMode, f.sharePercent);
  const byPercent = f.shareMode === "global" || f.shareMode === "collection";

  return (
    <Modal wide lang={lang} onClose={onClose} title={t(lang, editing ? "editResellerTitle" : parent ? "addSubResellerTitle" : "addResellerTitle")}>
      {editing && <CopyIdField idValue={editing.id} lang={lang} />}
      <form className="form rs-form" onSubmit={submit}>
        <section>
          <h3>{t(lang, "rs_account")}</h3>
          <div className="row">
            <label>{t(lang, "nameCol")} *<input required value={f.name} onChange={(e) => set({ name: e.target.value })} /></label>
            {!editing && <label>{t(lang, "emailInputLabel")} *<input required type="email" autoComplete="off" value={f.email} onChange={(e) => set({ email: e.target.value })} /></label>}
            <label>{t(lang, editing ? "rs_newPassword" : "rs_password")}{editing ? "" : " *"}
              <span className="pw-input-wrap">
                <input required={!editing} type={showPass ? "text" : "password"} autoComplete="new-password" minLength={6} value={f.password} onChange={(e) => set({ password: e.target.value })} />
                <button type="button" className="pw-eye-btn" aria-label={t(lang, showPass ? "hidePasswordLabel" : "showPasswordLabel")} onClick={() => setShowPass(!showPass)}><Icon name={showPass ? "eyeOff" : "eye"} size={16} /></button>
              </span>
            </label>
            <label>{t(lang, "phone")}<input value={f.phone} inputMode="tel" onChange={(e) => set({ phone: e.target.value })} /></label>
            <label>{t(lang, "branchAddressLabel")}<input value={f.address} onChange={(e) => set({ address: e.target.value })} /></label>
            <label>{t(lang, "nidNumberLabel")}<input value={f.nidNumber} onChange={(e) => set({ nidNumber: e.target.value })} /></label>
            <label>{t(lang, "promiseDaysLabel")}
              <select value={f.promiseDays} onChange={(e) => set({ promiseDays: Number(e.target.value) })}>
                {[0, 1, 2, 3, 4, 5].map((d) => <option key={d} value={d}>{formatNum(d, lang)} {t(lang, "daysShortUnit")}</option>)}
              </select>
            </label>
            <label>{t(lang, "freeLineLimit05Label")}<input type="number" min={0} max={5} value={f.freeLineLimit} onChange={(e) => set({ freeLineLimit: Number(e.target.value) })} /></label>
            <label>{t(lang, "maxDiscountTakaLabel")}<input type="number" min={0} value={f.maxDiscountTaka} onChange={(e) => set({ maxDiscountTaka: Number(e.target.value) })} /></label>
          </div>
          <div className="rs-checks">
            <span className="hint">{t(lang, "docsChecklistTitle")}</span>
            {check(t(lang, "nidCardLabel"), f.docNid, (v) => set({ docNid: v }))}
            {check(t(lang, "tradeLicenseLabel"), f.docTradeLicense, (v) => set({ docTradeLicense: v }))}
            {check(t(lang, "photoLabel"), f.docPhoto, (v) => set({ docPhoto: v }))}
          </div>
          {check(t(lang, "rs_ownIdSeries"), f.permCustomClientId, (v) => set({ permCustomClientId: v }))}
          {f.permCustomClientId && (
            <div className="row">
              <label>{t(lang, "rs_idPrefix")}<input value={f.clientIdCustomName} onChange={(e) => set({ clientIdCustomName: e.target.value })} placeholder="H" /></label>
              <label>{t(lang, "clientIdStartLabel")}<input value={f.clientIdStart} onChange={(e) => set({ clientIdStart: e.target.value })} placeholder="100" /></label>
            </div>
          )}
        </section>

        <section>
          <h3>{t(lang, "rs_place")}</h3>
          <p className="hint">{t(lang, role === "reseller" ? "rs_placeReseller" : "rs_placeSub")}</p>
          <div className="row">
            <label>{t(lang, "popLabel")} *
              <select required={(setup?.pops.length ?? 0) > 0} disabled={!!setup?.place} value={f.popId} onChange={(e) => set({ popId: e.target.value, zoneId: "" })}>
                <option value="">{t(lang, "selectShort")}</option>
                {(setup?.pops ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
            {role !== "reseller" && (
              <label>{t(lang, "zoneLabel")} *
                <select required={zones.length > 0} disabled={!!setup?.place?.zoneId} value={f.zoneId} onChange={(e) => set({ zoneId: e.target.value })}>
                  <option value="">{t(lang, "selectShort")}</option>
                  {zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
                </select>
              </label>
            )}
          </div>
          {role !== "reseller" && setup && zones.length === 0 && <p className="notice">{t(lang, "rs_noZone")}</p>}
        </section>

        <section>
          <h3>MikroTik</h3>
          <div className="rs-picks">
            {pick("source", "merchant", f.source, tf(lang, "rs_srcMerchant", { w: above }), t(lang, "rs_srcMerchantNote"), (source) => set({ source }))}
            {pick("source", "own", f.source, t(lang, "rs_srcOwn"), t(lang, "rs_srcOwnNote"), (source) => set({ source, ...(f.shareMode === "package" ? { shareMode: "none" as const } : {}) }))}
            {pick("source", "mac", f.source, t(lang, "macPartnerLabel"), t(lang, "rs_srcMacNote"), (source) => set({ source }))}
          </div>
        </section>

        <section>
          <h3>{tf(lang, "rs_rateTitle", { w: above })}</h3>
          <div className="rs-picks">
            {!own && pick("mode", "package", f.shareMode, t(lang, "rs_modePackage"), t(lang, "rs_modePackageNote"), (shareMode) => set({ shareMode }))}
            {pick("mode", "global", f.shareMode, t(lang, "rs_modeGlobal"), t(lang, "rs_modeGlobalNote"), (shareMode) => set({ shareMode }))}
            {pick("mode", "collection", f.shareMode, t(lang, "rs_modeCollection"), t(lang, "rs_modeCollectionNote"), (shareMode) => set({ shareMode }))}
            {pick("mode", "none", f.shareMode, t(lang, "rs_modeNone"), t(lang, "rs_modeNoneNote"), (shareMode) => set({ shareMode }))}
          </div>
          {byPercent && (
            <div className="rs-percent">
              <label>{tf(lang, "rs_takes", { w: above })}
                <span className="rs-rate"><input type="number" required min={0} max={100} step="0.01" value={f.sharePercent} onChange={(e) => set({ sharePercent: Number(e.target.value) })} /> %</span>
              </label>
              <p>{tf(lang, "rs_example", {
                p: formatMoney(example, lang), w: above, a: formatMoney(exampleSplit.above, lang, { decimals: exampleSplit.above % 100 !== 0 }),
                r: formatMoney(exampleSplit.reseller, lang, { decimals: exampleSplit.reseller % 100 !== 0 }), q: formatPercent(100 - f.sharePercent, lang),
              })}</p>
            </div>
          )}
        </section>

        {!own && (
          <section>
            <h3>{t(lang, "rs_packages")}</h3>
            <p className="hint">{t(lang, "rs_packagesNote")}</p>
            {f.shareMode === "package" && groups.length > 0 && (
              <div className="rs-fill">
                <span>{tf(lang, "rs_fillAll", { w: above })}</span>
                <RateInput lang={lang} rate={fill} label={tf(lang, "rs_takes", { w: above })} onChange={setFill} />
                <button type="button" className="sc-btn" disabled={!chosen.length} onClick={() => setF((x) => ({
                  ...x, rates: Object.fromEntries(Object.entries(x.rates).map(([k, g]) => [k, Object.fromEntries(Object.keys(g).map((id) => [id, { ...fill }]))])),
                }))}>{t(lang, "rs_fillBtn")}</button>
              </div>
            )}
            {groups.map((g) => {
              const on = g.packages.filter((p) => f.rates[g.key]?.[p.id]).length;
              return (
                <details key={g.key} className="rs-router" open={on > 0 || groups.length === 1}>
                  <summary>
                    <input type="checkbox" aria-label={g.name} checked={on > 0} disabled={!g.packages.length}
                      ref={(el) => { if (el) el.indeterminate = on > 0 && on < g.packages.length; }}
                      onClick={(e) => e.stopPropagation()} onChange={(e) => setRouter(g, e.target.checked)} />
                    <strong>{g.name}</strong>
                    <span className="hint">{tf(lang, "rs_ofPackages", { n: formatNum(on, lang), m: formatNum(g.packages.length, lang) })}</span>
                    <span className="nav-caret"><Icon name="chevron" size={15} /></span>
                  </summary>
                  {g.packages.length === 0 ? <p className="hint">{t(lang, "rs_noPackages")}</p> : (
                    <div className="table-wrap">
                      <table>
                        <thead><tr><th>{t(lang, "packageCol")}</th><th>{t(lang, "rs_price")}</th><th>{tf(lang, "rs_takes", { w: above })}</th><th>{t(lang, "rs_resellerGets")}</th></tr></thead>
                        <tbody>
                          {g.packages.map((p) => {
                            const rate = f.rates[g.key]?.[p.id];
                            const s = splitPrice(p.pricePaisa, f.shareMode, f.sharePercent, rate);
                            const money = (v: number) => formatMoney(v, lang, { decimals: v % 100 !== 0 });
                            return (
                              <tr key={p.id} style={rate ? undefined : { opacity: 0.62 }}>
                                <td>{check(p.name, !!rate, (v) => setRate(g.key, p.id, v ? { ...fill } : null))}</td>
                                <td>{formatMoney(p.pricePaisa, lang)}</td>
                                <td>{!rate || f.shareMode === "none" ? "—" : f.shareMode === "package"
                                  ? <RateInput lang={lang} rate={rate} label={`${p.name}: ${tf(lang, "rs_takes", { w: above })}`} onChange={(r) => setRate(g.key, p.id, r)} />
                                  : `${money(s.above)} (${formatPercent(f.sharePercent, lang)})`}</td>
                                <td style={s.reseller < 0 ? { color: "var(--red)" } : undefined}>{rate ? money(s.reseller) : "—"}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </details>
              );
            })}
            {setup && chosen.length === 0 && <p className="notice">{t(lang, "rs_nothingChosen")}</p>}
          </section>
        )}

        <section>
          <h3>{t(lang, "oltPermitLabel")}</h3>
          <p className="hint">{t(lang, own ? "rs_oltOwnNote" : "rs_oltNote")}</p>
          <div className="rs-checks">
            {olts.map((o) => (
              <span key={o.id}>{check(o.name, oltIds.includes(o.id), (v) => set({ oltIds: v ? [...oltIds, o.id] : oltIds.filter((x) => x !== o.id) }))}</span>
            ))}
            {setup && olts.length === 0 && <span className="hint">{t(lang, "rs_noOlt")}</span>}
          </div>
        </section>

        <section>
          <h3>{t(lang, "permsGatewayTitle")}</h3>
          <p className="hint">{tf(lang, "rs_permsNote", { n: formatNum(canCount, lang), m: formatNum(shown.length - canCount, lang) })}</p>
          <div className="rs-perms">
            {GROUPS.map((group) => {
              const list = shown.filter((a) => a.group === group);
              const free = list.filter((a) => !DERIVED.has(a.key) && blockedBecause(a.key) === null);
              const all = free.length > 0 && free.every((a) => abilityOn(a.key));
              if (!list.length) return null;
              return (
                <div key={group} className="rs-group">
                  <div className="rs-group-head">
                    <h4>{t(lang, `rs_g_${group}` as DictKey)}</h4>
                    {free.length > 1 && (
                      <button type="button" className="link-btn" onClick={() => set({ abilities: { ...f.abilities, ...Object.fromEntries(free.map((a) => [a.key, !all])) } })}>
                        {t(lang, all ? "rs_allOff" : "rs_allOn")}
                      </button>
                    )}
                  </div>
                  {list.map((a) => {
                    const blocked = blockedBecause(a.key);
                    const locked = DERIVED.has(a.key) || blocked !== null;
                    const note = blocked ? t(lang, blocked) : a.key === "ownMikrotik" ? t(lang, "rs_followsMikrotik") : a.key === "oltView" ? t(lang, "rs_followsOlt") : undefined;
                    return toggle(a.key, t(lang, `rs_a_${a.key}` as DictKey), abilityOn(a.key), locked ? null : (v) => set({ abilities: { ...f.abilities, [a.key]: v } }), note);
                  })}
                </div>
              );
            })}
            <div className="rs-group">
              <div className="rs-group-head"><h4>{t(lang, "rs_g_account")}</h4></div>
              {toggle("permProfile", t(lang, "rs_a_profile"), f.permProfile, (v) => set({ permProfile: v }))}
              {toggle("permClients", t(lang, "rs_a_direct"), f.permClients, (v) => set({ permClients: v }), t(lang, "rs_a_directNote"))}
              {role === "reseller" && toggle("permClientTransfer", t(lang, "rs_a_transfer"), f.permClientTransfer, (v) => set({ permClientTransfer: v }))}
              {toggle("useOwnGateway", t(lang, "rs_a_gateway"), f.useOwnGateway, (v) => set({ useOwnGateway: v }), t(lang, "rs_a_gatewayNote"))}
              {toggle("permLoginAs", t(lang, "rs_a_loginAs"), f.permLoginAs, (v) => set({ permLoginAs: v }))}
            </div>
          </div>
        </section>

        {err && <div className="error" role="alert">{err}</div>}
        <div className="modal-actions rs-save">
          <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "cancel")}</button>
          <button type="submit" className="sc-btn primary" disabled={busy || !setup}>{busy ? t(lang, "saving") : t(lang, "save")}</button>
        </div>
      </form>
    </Modal>
  );
}

/** An amount with ৳ or % behind it. */
function RateInput({ lang, rate, label, onChange }: { lang: Lang; rate: Rate; label: string; onChange: (r: Rate) => void }) {
  return (
    <span className="rs-rate">
      <input type="number" required min={0} max={rate.type === "percent" ? 100 : 1_000_000} step="0.01" aria-label={label} value={rate.value} onChange={(e) => onChange({ ...rate, value: Number(e.target.value) })} />
      <select aria-label={t(lang, "rs_rateType")} value={rate.type} onChange={(e) => onChange({ type: e.target.value as Rate["type"], value: 0 })}>
        <option value="fixed">৳</option>
        <option value="percent">%</option>
      </select>
    </span>
  );
}
