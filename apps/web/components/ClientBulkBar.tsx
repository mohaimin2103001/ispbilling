"use client";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api } from "../lib/api";
import { errText } from "../lib/errors";
import { floatMenu } from "../lib/floatMenu";
import { formatMoney, formatNum } from "../lib/format";
import { t, tf, type DictKey } from "../lib/i18n";
import { DateInput } from "./DateInput";
import { Icon } from "./Icon";
import { useAppShell } from "./Shell";
import { BulkSms } from "./SmsCompose";
import { Modal } from "./ui";

/* ───────── Ticked rows ───────── */

export interface Picks {
  ids: Set<string>;
  tick: (ids: string[], on: boolean) => void;
  set: (ids: string[]) => void;
}

export function usePicks(): Picks {
  const [ids, setIds] = useState<Set<string>>(new Set());
  return useMemo(() => ({
    ids,
    tick: (list, on) => setIds((prev) => {
      const next = new Set(prev);
      for (const id of list) on ? next.add(id) : next.delete(id);
      return next;
    }),
    set: (list) => setIds(new Set(list)),
  }), [ids]);
}

/** The tick box in the table header: everyone on this page. */
export function PickPage({ picks, ids }: { picks: Picks; ids: string[] }) {
  const { lang } = useAppShell();
  const some = ids.some((id) => picks.ids.has(id));
  const all = some && ids.every((id) => picks.ids.has(id));
  return (
    <input
      type="checkbox"
      aria-label={t(lang, "sc_tickPage")}
      title={t(lang, "sc_tickPage")}
      disabled={ids.length === 0}
      checked={all}
      ref={(el) => { if (el) el.indeterminate = some && !all; }}
      onChange={() => picks.tick(ids, !all)}
    />
  );
}

export function PickRow({ picks, id, label }: { picks: Picks; id: string; label: string }) {
  return <input type="checkbox" aria-label={label} checked={picks.ids.has(id)} onChange={(e) => picks.tick([id], e.target.checked)} />;
}

/* ───────── What can be done to the ticked clients ───────── */

interface BulkAction {
  key: string;
  label: DictKey;
  /** Besides clients.edit. The server checks the same. */
  needs?: string;
  /** The field of /bulk/run that must be filled in first. */
  field?: "expireDate" | "connectionDate" | "billDay" | "packageId" | "zoneId" | "popId" | "areaId" | "boxId" | "resellerId";
  warn?: DictKey;
  danger?: boolean;
}
const ACTIONS: BulkAction[] = [
  { key: "sms", label: "bulkSms", needs: "sms.send" },
  { key: "bulk_recharge", label: "bulkRecharge", needs: "billing.collect", warn: "bulk_w_recharge" },
  { key: "connection_date", label: "cd_label", field: "connectionDate" },
  { key: "expire_update", label: "bulkExpireUpdate", field: "expireDate" },
  { key: "bill_date_change", label: "bulkBillDateChange", field: "billDay" },
  { key: "package_change", label: "bulkPkgChange", needs: "clients.edit.package_fee", field: "packageId" },
  { key: "zone_transfer", label: "bulkZoneTransfer", needs: "clients.edit.zone", field: "zoneId" },
  { key: "pop_transfer", label: "bulkPopTransfer", needs: "clients.edit.zone", field: "popId" },
  { key: "area_transfer", label: "bulkAreaTransfer", needs: "clients.edit.zone", field: "areaId" },
  { key: "box_assign", label: "bulkBoxAssign", needs: "clients.edit.zone", field: "boxId" },
  { key: "reseller_assign", label: "bulkResellerAssign", needs: "resellers.manage", field: "resellerId" },
  { key: "mikrotik_resync", label: "bulkResync", needs: "mikrotik.sync" },
  { key: "line_enable", label: "bulkLineEnable" },
  { key: "line_disable", label: "bulkLineDisable", warn: "bulk_w_off", danger: true },
  { key: "make_inactive", label: "bulkMakeInactive", warn: "bulk_w_off", danger: true },
  { key: "trash", label: "bulkTrash", needs: "clients.delete", warn: "bulk_w_trash", danger: true },
];
const REASONS: Record<string, DictKey> = {
  client_not_found: "bulk_r_missing",
  locked_client_skipped: "bulk_r_locked",
  package_not_available_on_client_mikrotik_or_owner: "bulk_r_package",
};

interface Preview {
  totalSelected: number;
  grandTotalPaisa: number;
}
interface Report {
  succeededCount: number;
  failedCount: number;
  failures: { clientId: string; code?: string; name?: string; reason: string }[];
}
interface Option { id: string; name: string; pricePaisa?: number }

/**
 * The bar above a client table: how many are ticked, tick everyone, and the bulk options menu.
 * Give it to TableBox as `left`. `children` are the page's own bulk buttons.
 */
export function ClientBulkBar({ picks, allIds, onDone, onExport, children }: {
  picks: Picks;
  /** Everyone in the list, when the page holds the whole list. */
  allIds?: string[];
  onDone: () => void;
  onExport?: () => void;
  children?: ReactNode;
}) {
  const { lang, me } = useAppShell();
  const [open, setOpen] = useState(false);
  const [action, setAction] = useState<BulkAction | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const n = (v: number) => formatNum(v, lang);
  const count = picks.ids.size;
  const can = (p: string) => me?.role === "merchant" || Boolean(me?.permissions.includes(p));
  const actions = can("clients.edit") ? ACTIONS.filter((a) => !a.needs || can(a.needs)) : [];

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!menu.current?.parentElement?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  // One function for the life of the bar: a new one on every render would place the menu again each time.
  const place = useMemo(() => floatMenu(menu), []);

  return (
    <>
      <span className={`pill ${count ? "green" : "gray"}`} role="status">{tf(lang, "sc_ticked", { n: n(count) })}</span>
      {allIds && allIds.length > 0 && (
        <button type="button" className="sc-btn" onClick={() => picks.set(allIds)}>{tf(lang, "bp_all", { n: n(allIds.length) })}</button>
      )}
      {(actions.length > 0 || onExport) && (
        <div style={{ position: "relative" }}>
          <button
            type="button"
            className={`sc-btn${count ? " primary" : ""}`}
            disabled={count === 0}
            title={count === 0 ? t(lang, "bulk_tickFirst") : undefined}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            {t(lang, "bulk_btn")}{count > 0 && ` (${n(count)})`} <span className="turn-down"><Icon name="chevron" size={14} /></span>
          </button>
          {open && count > 0 && (
            <div ref={place} className="card bulk-menu" role="menu">
              {actions.map((a) => (
                <button key={a.key} type="button" role="menuitem" className={a.danger ? "bad" : undefined} onClick={() => (setOpen(false), setAction(a))}>{t(lang, a.label)}</button>
              ))}
              {onExport && <button type="button" role="menuitem" onClick={() => (setOpen(false), onExport())}>{t(lang, "bulkExportCsv")}</button>}
            </div>
          )}
        </div>
      )}
      {children}
      {count > 0 && <button type="button" className="sc-btn" onClick={() => picks.set([])}>{t(lang, "clearBtn")}</button>}
      {action?.key === "sms" && <BulkSmsWindow ids={[...picks.ids]} onClose={() => setAction(null)} />}
      {action && action.key !== "sms" && <BulkRun action={action} ids={[...picks.ids]} onClose={() => setAction(null)} onRan={() => (picks.set([]), onDone())} />}
    </>
  );
}

/** The same window as bulk SMS by place, for the ticked clients. */
function BulkSmsWindow({ ids: given, onClose }: { ids: string[]; onClose: () => void }) {
  const { lang } = useAppShell();
  const [ids] = useState(given);
  const [done, setDone] = useState<string | null>(null);
  return createPortal(
    <Modal lang={lang} title={t(lang, "bulkSms")} wide onClose={onClose}>
      {done ? <><div className="success" role="status">{done}</div><div className="modal-actions"><button type="button" className="sc-btn primary" onClick={onClose}>{t(lang, "closeBtn")}</button></div></>
        : <BulkSms lang={lang} clientIds={ids} onSent={setDone} />}
    </Modal>,
    document.body,
  );
}

/** Shows what will happen, asks for the new value, runs it after a yes, and reports who failed. */
function BulkRun({ action, ids: given, onClose, onRan }: { action: BulkAction; ids: string[]; onClose: () => void; onRan: () => void }) {
  const { lang } = useAppShell();
  const [ids] = useState(given); // the ticks are cleared once it ran
  const [preview, setPreview] = useState<Preview | null>(null);
  const [options, setOptions] = useState<Option[] | null>(null);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [report, setReport] = useState<Report | null>(null);
  const n = (v: number) => formatNum(v, lang);
  const { key, field } = action;

  useEffect(() => {
    let live = true;
    const load = async (): Promise<Option[] | null> => {
      if (field === "packageId") return (await api<{ items: Option[] }>("/v1/merchant/packages/for-clients", { method: "POST", json: { clientIds: ids } })).items;
      if (field === "resellerId") return (await api<{ items: Option[] }>("/v1/merchant/resellers")).items;
      const list = ({ zoneId: "zones", popId: "pops", areaId: "areas", boxId: "boxes" } as const)[field as "zoneId"];
      return list ? (await api<Record<string, Option[]>>("/v1/merchant/hierarchy/options"))[list] ?? [] : null;
    };
    Promise.all([api<Preview>("/v1/merchant/clients/bulk/preview", { method: "POST", json: { action: key, clientIds: ids } }), load()])
      .then(([p, o]) => { if (live) { setPreview(p); setOptions(o); } })
      .catch((e) => live && setErr(e));
    return () => { live = false; };
  }, [key, field, ids]);

  const ready = Boolean(preview && preview.totalSelected > 0 && (!field || (field === "billDay" ? Number(value) >= 1 && Number(value) <= 31 : value)));
  const run = async () => {
    setBusy(true);
    setErr(null);
    try {
      const json = { action: key, clientIds: ids, ...(field && { [field]: field === "billDay" ? Number(value) : value }) };
      setReport(await api<Report>("/v1/merchant/clients/bulk/run", { method: "POST", json }));
      onRan();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <Modal lang={lang} title={report ? t(lang, "bulkSummaryTitle") : t(lang, action.label)} onClose={busy ? () => {} : onClose}>
      {err !== null && <div className="error" role="alert" style={{ marginBottom: 12 }}>{errText(lang, err)}</div>}
      {report ? (
        <>
          <p style={{ marginTop: 0 }}>
            {t(lang, action.label)} — {t(lang, "succeededLabel")}: <strong>{n(report.succeededCount)}</strong> · {t(lang, "failedCountLabel")}: <strong>{n(report.failedCount)}</strong>
          </p>
          {report.failures.length > 0 && (
            <div style={{ maxHeight: 200, overflow: "auto", fontSize: 12.5 }}>
              {report.failures.map((f) => (
                <div key={f.clientId} style={{ color: "var(--red)" }}>{f.code ?? "—"} {f.name}: {REASONS[f.reason] ? t(lang, REASONS[f.reason]!) : f.reason}</div>
              ))}
            </div>
          )}
          <div className="modal-actions"><button type="button" className="sc-btn primary" onClick={onClose}>{t(lang, "closeBtn")}</button></div>
        </>
      ) : (
        <div className="form" style={{ maxWidth: "100%" }}>
          {!preview && err === null && <p style={{ margin: 0, color: "var(--muted)" }} role="status">{t(lang, "bulk_checking")}</p>}
          {preview && (
            <>
              <p style={{ margin: 0 }}><strong>{tf(lang, "bulk_ask", { n: n(preview.totalSelected) })}</strong></p>
              {action.warn && <p className={action.danger ? "error" : "hint"} style={{ margin: 0 }}>{t(lang, action.warn)}</p>}
              {key === "bulk_recharge" && <p style={{ margin: 0 }}>{t(lang, "bulkGrandTotalLabel")}: <strong>{formatMoney(preview.grandTotalPaisa, lang)}</strong></p>}
              {field === "connectionDate" && <label>{t(lang, "cd_label")}<DateInput value={value} onChange={setValue} /></label>}
              {field === "expireDate" && <label>{t(lang, "expireDate")}<DateInput value={value} onChange={setValue} /></label>}
              {field === "billDay" && <label>{t(lang, "dayOfMonthLabel")}<input type="number" min={1} max={31} value={value} onChange={(e) => setValue(e.target.value)} /></label>}
              {options && (
                <label>
                  {t(lang, action.label)}
                  <select value={value} onChange={(e) => setValue(e.target.value)}>
                    <option value="">{t(lang, "selectShort")}</option>
                    {options.map((o) => <option key={o.id} value={o.id}>{o.name}{o.pricePaisa != null ? ` (${formatMoney(o.pricePaisa, lang)})` : ""}</option>)}
                  </select>
                </label>
              )}
              {field === "packageId" && options?.length === 0 && <p className="hint" style={{ margin: 0 }}>{t(lang, "bulkNoCommonPackagesMsg")}</p>}
            </>
          )}
          <div className="modal-actions">
            <button type="button" className="sc-btn" disabled={busy} onClick={onClose}>{t(lang, "cancel")}</button>
            <button type="button" className={`sc-btn ${action.danger ? "danger" : "primary"}`} disabled={!ready || busy} onClick={run}>
              {busy ? t(lang, "saving") : `${t(lang, "confirmActionBtn")}${preview ? ` (${n(preview.totalSelected)})` : ""}`}
            </button>
          </div>
        </div>
      )}
    </Modal>,
    document.body,
  );
}
