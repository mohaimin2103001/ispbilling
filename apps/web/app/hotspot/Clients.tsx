"use client";
import { useRef, useState, type FormEvent } from "react";
import { DateInput } from "../../components/DateInput";
import { TableBox } from "../../components/TableBox";
import { CopyBox, Modal } from "../../components/ui";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDateTime, formatDisplayDate, formatMoney, formatNum } from "../../lib/format";
import { t, tf } from "../../lib/i18n";
import { uuid } from "../../lib/useApi";
import { bytesText, dataText, EmptyRow, HS, MethodSelect, PushPill, pushText, StatusPill, useServerList, useSettled, type PayMethod, type Push, type TabProps } from "./shared";

interface Client {
  id: string; code: string; name: string; phone: string | null; username: string; packageId: string; packageName: string; pricePaisa: number; routerId: string | null; routerName: string | null;
  mac: string | null; expiresOn: string; status: "active" | "expired" | "disabled"; usedBytes: number | null; dataLimitMb: number | null; pushState: string; pushError: string | null; deletedAt: string | null;
}
const today = () => new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 10);

export function Clients({ lang, canManage, packages, routers, say, refresh }: TabProps) {
  const [filters, setFilters] = useState({ status: "", packageId: "", routerId: "", trash: "" });
  const [typed, setTyped] = useState("");
  const q = useSettled(typed);
  const list = useServerList<Client>(`${HS}/clients`, { ...filters, q });
  const [open, setOpen] = useState<{ kind: "form" | "renew" | "trash"; row: Client | null } | null>(null);
  const [password, setPassword] = useState<{ name: string; value: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const trash = filters.trash === "1";
  const setFilter = (k: keyof typeof filters) => (e: { target: { value: string } }) => setFilters((f) => ({ ...f, [k]: e.target.value }));
  const done = (text: string, push: Push) => {
    setOpen(null);
    say(`${text} ${pushText(lang, push)}`);
    list.reload();
    refresh();
  };
  const move = async (c: Client, restore: boolean) => {
    setErr(null);
    try {
      const r = await api<{ push: Push }>(`${HS}/clients/${c.id}${restore ? "/restore" : ""}`, { method: restore ? "POST" : "DELETE" });
      done(tf(lang, restore ? "hs_c_restored" : "hs_c_trashed", { n: c.name }), r.push);
    } catch (e) {
      setOpen(null);
      setErr(errText(lang, e));
    }
  };
  const show = (c: Client) => {
    setErr(null);
    api<{ password: string }>(`${HS}/clients/${c.id}/password`).then((r) => setPassword({ name: c.name, value: r.password })).catch((e: unknown) => setErr(errText(lang, e)));
  };

  return (
    <>
      <div className="toolbar">
        <input type="search" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={t(lang, "hs_c_find")} aria-label={t(lang, "hs_c_find")} />
        <select value={filters.status} onChange={setFilter("status")} aria-label={t(lang, "statusCol")}>
          <option value="">{t(lang, "hs_anyStatus")}</option>
          {(["active", "expired", "disabled"] as const).map((s) => <option key={s} value={s}>{t(lang, `hs_s_${s}`)}</option>)}
        </select>
        <select value={filters.packageId} onChange={setFilter("packageId")} aria-label={t(lang, "packageCol")}>
          <option value="">{t(lang, "hs_anyPackage")}</option>
          {(packages ?? []).filter((p) => p.kind === "monthly").map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select value={filters.routerId} onChange={setFilter("routerId")} aria-label="MikroTik">
          <option value="">{t(lang, "hs_anyRouter")}</option>
          {(routers ?? []).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
        <button type="button" className={`sc-btn${trash ? " primary" : ""}`} aria-pressed={trash} onClick={() => setFilters((f) => ({ ...f, trash: trash ? "" : "1" }))}>{t(lang, "hs_trash")}</button>
        {canManage && <button type="button" className="sc-btn primary" style={{ marginLeft: "auto" }} onClick={() => setOpen({ kind: "form", row: null })}>{t(lang, "hs_c_new")}</button>}
      </div>
      {(err ?? list.error) && <div className="error" style={{ marginBottom: 12 }}>{err ?? list.error}</div>}

      <TableBox pager={list.pager} sort={list.sort}>
        <table>
          <thead>
            <tr>
              <th data-key="code">{t(lang, "codeCol")}</th>
              <th data-key="name">{t(lang, "nameCol")}</th>
              <th data-key="username">{t(lang, "hs_username")}</th>
              <th data-key="packageName">{t(lang, "packageCol")}</th>
              <th data-key="routerName">MikroTik</th>
              <th data-key="expiresOn">{t(lang, "hs_c_lastDay")}</th>
              <th data-key="status">{t(lang, "statusCol")}</th>
              <th data-key="usedBytes">{t(lang, "hs_used")}</th>
              <th data-key="pushState">{t(lang, "hs_onMikrotik")}</th>
              {trash && <th data-key="deletedAt">{t(lang, "deletedAtCol")}</th>}
              {canManage && <th>{t(lang, "actionsCol")}</th>}
            </tr>
          </thead>
          <tbody>
            {(list.items ?? []).map((c) => (
              <tr key={c.id}>
                <td>{formatNum(c.code, lang)}</td>
                <td>{c.name}<span className="hint" style={{ display: "block" }}>{c.phone ? formatNum(c.phone.replace(/^\+88/, ""), lang) : "—"}</span></td>
                <td><code>{c.username}</code></td>
                <td>{c.packageName}<span className="hint" style={{ display: "block" }}>{tf(lang, "hs_perMonth", { m: formatMoney(c.pricePaisa, lang) })}</span></td>
                <td>{c.routerName ?? "—"}</td>
                <td>{formatDisplayDate(c.expiresOn, lang)}</td>
                <td><StatusPill status={c.status} lang={lang} /></td>
                <td>{bytesText(c.usedBytes, lang)}{c.dataLimitMb !== null && <span className="hint" style={{ display: "block" }}>/ {dataText(c.dataLimitMb, lang)}</span>}</td>
                <td><PushPill state={c.pushState} error={c.pushError} lang={lang} /></td>
                {trash && <td>{formatDateTime(c.deletedAt, lang)}</td>}
                {canManage && (
                  <td>
                    <div className="row-actions">
                      {trash ? <button type="button" className="sc-btn" onClick={() => void move(c, true)}>{t(lang, "restoreBtn")}</button> : (
                        <>
                          <button type="button" className="sc-btn primary" onClick={() => setOpen({ kind: "renew", row: c })}>{t(lang, "hs_c_renew")}</button>
                          <button type="button" className="sc-btn" onClick={() => setOpen({ kind: "form", row: c })}>{t(lang, "editBtn")}</button>
                          <button type="button" className="sc-btn" onClick={() => show(c)}>{t(lang, "hs_password")}</button>
                          <button type="button" className="sc-btn danger" onClick={() => setOpen({ kind: "trash", row: c })}>{t(lang, "hs_toTrash")}</button>
                        </>
                      )}
                    </div>
                  </td>
                )}
              </tr>
            ))}
            <EmptyRow span={9 + Number(trash) + Number(canManage)} items={list.items} lang={lang} text={trash ? "hs_c_trashEmpty" : "hs_c_none"} />
          </tbody>
        </table>
      </TableBox>

      {open?.kind === "form" && <ClientForm key={open.row?.id ?? "new"} row={open.row} lang={lang} packages={packages} routers={routers} onClose={() => setOpen(null)} onSaved={(p) => done(t(lang, "hs_c_saved"), p)} />}
      {open?.kind === "renew" && open.row && (
        <Renew row={open.row} lang={lang} onClose={() => setOpen(null)} onDone={(day, paisa, p) => done(tf(lang, "hs_c_renewed", { m: formatMoney(paisa, lang), d: formatDisplayDate(day, lang) }), p)} />
      )}
      {open?.kind === "trash" && open.row && (
        <Modal title={t(lang, "hs_toTrash")} onClose={() => setOpen(null)} lang={lang}>
          <p>{tf(lang, "hs_c_trashAsk", { n: open.row.name })}</p>
          <div className="modal-actions">
            <button type="button" className="sc-btn" onClick={() => setOpen(null)}>{t(lang, "cancel")}</button>
            <button type="button" className="sc-btn danger" onClick={() => void move(open.row!, false)}>{t(lang, "hs_toTrash")}</button>
          </div>
        </Modal>
      )}
      {password && (
        <Modal title={tf(lang, "hs_c_passwordOf", { n: password.name })} onClose={() => setPassword(null)} lang={lang}>
          <CopyBox text={password.value} lang={lang} />
          <p className="hint">{t(lang, "hs_c_passwordHint")}</p>
        </Modal>
      )}
    </>
  );
}

function ClientForm({ row, lang, packages, routers, onClose, onSaved }: Pick<TabProps, "lang" | "packages" | "routers"> & { row: Client | null; onClose: () => void; onSaved: (p: Push) => void }) {
  const choices = (packages ?? []).filter((p) => p.kind === "monthly" && (p.active || p.id === row?.packageId));
  const [f, setF] = useState({
    name: row?.name ?? "", phone: row?.phone?.replace(/^\+88/, "") ?? "", username: "", password: "", packageId: row?.packageId ?? choices[0]?.id ?? "",
    routerId: routers?.length === 1 ? routers[0]!.id : "", mac: row?.mac ?? "", expiresOn: row?.expiresOn ?? today(), enabled: row ? row.status !== "disabled" : true,
  });
  const [paid, setPaid] = useState(true);
  const [method, setMethod] = useState<PayMethod>("cash");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const key = useRef(uuid());
  const set = (k: "name" | "phone" | "username" | "password" | "packageId" | "routerId" | "mac") => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const pkg = choices.find((p) => p.id === f.packageId);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const common = { name: f.name, phone: f.phone.trim() || null, packageId: f.packageId, mac: f.mac.trim() || null, ...(f.password ? { password: f.password } : {}) };
    try {
      const r = row
        ? await api<{ push: Push }>(`${HS}/clients/${row.id}`, { method: "PATCH", json: { ...common, expiresOn: f.expiresOn, enabled: f.enabled } })
        : await api<{ push: Push }>(`${HS}/clients`, {
          method: "POST", json: { ...common, username: f.username, routerId: f.routerId, ...(paid ? { payment: { months: 1, method, requestKey: key.current } } : { expiresOn: f.expiresOn }) },
        });
      onSaved(r.push);
    } catch (ex) {
      setErr(errText(lang, ex));
      setBusy(false);
    }
  };
  return (
    <Modal title={t(lang, row ? "hs_c_edit" : "hs_c_new")} onClose={onClose} lang={lang} wide>
      {packages && choices.length === 0 ? <p>{t(lang, "hs_c_needPackage")}</p> : (
        <form className="form" style={{ maxWidth: "100%" }} onSubmit={submit}>
          <div className="wiz-grid">
            <label>{t(lang, "nameCol")}<input required maxLength={120} value={f.name} onChange={set("name")} /></label>
            <label>{t(lang, "phone")}<input type="tel" value={f.phone} onChange={set("phone")} placeholder="01712345678" /></label>
            <label>{t(lang, "hs_username")}
              {row ? <input readOnly value={row.username} /> : <input required pattern="[A-Za-z0-9._@\-]{2,64}" autoComplete="off" value={f.username} onChange={set("username")} />}
              <span className="hint">{t(lang, row ? "hs_c_fixed" : "hs_c_userHint")}</span>
            </label>
            <label>{t(lang, "hs_password")}
              <input minLength={4} maxLength={64} autoComplete="off" value={f.password} onChange={set("password")} />
              <span className="hint">{t(lang, row ? "hs_c_pwKeep" : "hs_c_pwAuto")}</span>
            </label>
            <label>{t(lang, "packageCol")}
              <select required value={f.packageId} onChange={set("packageId")}>
                <option value="">{t(lang, "selectShort")}</option>
                {choices.map((p) => <option key={p.id} value={p.id}>{p.name} · {formatMoney(p.pricePaisa, lang)}</option>)}
              </select>
            </label>
            <label>MikroTik
              {row ? <input readOnly value={row.routerName ?? "—"} /> : (
                <select required value={f.routerId} onChange={set("routerId")}>
                  <option value="">{t(lang, "selectShort")}</option>
                  {(routers ?? []).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                </select>
              )}
            </label>
            <label>{t(lang, "macAddress")}
              <input value={f.mac} onChange={set("mac")} placeholder="AA:BB:CC:DD:EE:FF" />
              <span className="hint">{t(lang, "hs_c_macHint")}</span>
            </label>
            {!row && (
              <label>{t(lang, "hs_c_first")}
                <select value={paid ? "paid" : "date"} onChange={(e) => setPaid(e.target.value === "paid")}>
                  <option value="paid">{t(lang, "hs_c_firstPaid")}</option>
                  <option value="date">{t(lang, "hs_c_firstDate")}</option>
                </select>
                {paid && pkg && <span className="hint">{tf(lang, "hs_c_firstHint", { m: formatMoney(pkg.pricePaisa, lang) })}</span>}
              </label>
            )}
            {!row && paid && <MethodSelect value={method} onChange={setMethod} lang={lang} />}
            {(row || !paid) && <label>{t(lang, "hs_c_lastDay")}<DateInput required value={f.expiresOn} onChange={(d) => setF((x) => ({ ...x, expiresOn: d }))} /></label>}
          </div>
          {row && <label className="check"><input type="checkbox" checked={f.enabled} onChange={(e) => setF((x) => ({ ...x, enabled: e.target.checked }))} />{t(lang, "hs_c_enabled")}</label>}
          {err && <div className="error">{err}</div>}
          <div className="modal-actions">
            <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "cancel")}</button>
            <button type="submit" className="sc-btn primary" disabled={busy}>{t(lang, busy ? "hs_working" : "save")}</button>
          </div>
        </form>
      )}
    </Modal>
  );
}

function Renew({ row, lang, onClose, onDone }: { row: Client; lang: TabProps["lang"]; onClose: () => void; onDone: (day: string, paisa: number, p: Push) => void }) {
  const [months, setMonths] = useState(1);
  const [method, setMethod] = useState<PayMethod>("cash");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const key = useRef(uuid());
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ expiresOn: string; amountPaisa: number; push: Push }>(`${HS}/clients/${row.id}/renew`, { method: "POST", json: { months, method, requestKey: key.current } });
      onDone(r.expiresOn, r.amountPaisa, r.push);
    } catch (ex) {
      setErr(errText(lang, ex));
      setBusy(false);
    }
  };
  return (
    <Modal title={tf(lang, "hs_c_renewOf", { n: row.name })} onClose={onClose} lang={lang}>
      <form className="form" onSubmit={submit}>
        <p style={{ margin: 0 }}>{row.packageName} · {tf(lang, "hs_perMonth", { m: formatMoney(row.pricePaisa, lang) })}<span className="hint" style={{ display: "block" }}>{t(lang, "hs_c_lastDay")}: {formatDisplayDate(row.expiresOn, lang)}</span></p>
        <label>{t(lang, "hs_c_months")}
          <select value={months} onChange={(e) => setMonths(Number(e.target.value))}>{Array.from({ length: 12 }, (_, i) => <option key={i} value={i + 1}>{formatNum(i + 1, lang)}</option>)}</select>
        </label>
        <MethodSelect value={method} onChange={setMethod} lang={lang} />
        <p style={{ margin: 0 }}>{t(lang, "totalLabel")}: <strong>{formatMoney(row.pricePaisa * months, lang)}</strong></p>
        {err && <div className="error">{err}</div>}
        <div className="modal-actions">
          <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "cancel")}</button>
          <button type="submit" className="sc-btn primary" disabled={busy}>{t(lang, busy ? "hs_working" : "hs_c_take")}</button>
        </div>
      </form>
    </Modal>
  );
}
