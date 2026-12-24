"use client";
import { useEffect, useState } from "react";
import { usePageSize, type SortState } from "../../components/TableBox";
import { formatNum } from "../../lib/format";
import { t, tf, type DictKey, type Lang } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

export const HS = "/v1/merchant/hotspot";

export type Kind = "voucher" | "monthly";
export type PayMethod = "cash" | "bkash" | "nagad" | "bank";

export interface HsPackage {
  id: string; kind: Kind; name: string; pricePaisa: number; validityMinutes: number; dataLimitMb: number | null;
  downMbps: number; upMbps: number; sharedUsers: number; profileName: string; active: boolean; vouchers: number; clients: number;
}
export interface HsRouter { id: string; name: string; host: string; vouchers: number; clients: number; waiting: number }
export interface Push { state: "pushed" | "pending"; reasonKey: string | null }

const REASON: Record<string, DictKey> = {
  unreachable: "alertReason_host_unreachable",
  connection_timeout: "alertReason_connection_timeout",
  wrong_port: "alertReason_api_disabled",
  api_disabled: "alertReason_api_disabled",
  bad_credentials: "alertReason_bad_credentials",
  command_failed: "hs_r_command",
  name_taken: "hs_r_name",
};
export const reasonText = (lang: Lang, key: string | null | undefined) => t(lang, REASON[key ?? ""] ?? "alertReason_host_unreachable");

/** What to tell the person after a change: it is on the MikroTik, or it waits there and why. */
export const pushText = (lang: Lang, p: Push) => (p.state === "pushed" ? t(lang, "hs_pushed") : tf(lang, "hs_waitingWhy", { r: reasonText(lang, p.reasonKey) }));

export function PushPill({ state, error, lang }: { state: string; error: string | null; lang: Lang }) {
  if (state === "pushed") return <span className="pill green">{t(lang, "hs_onRouter")}</span>;
  return (
    <span title={error ? reasonText(lang, error) : undefined}>
      <span className="pill amber">{t(lang, "hs_waiting")}</span>
      {error && <span className="hint" style={{ display: "block", marginTop: 3 }}>{reasonText(lang, error)}</span>}
    </span>
  );
}

export function StatusPill({ status, lang }: { status: string; lang: Lang }) {
  const tone = { unused: "blue", active: "green", expired: "red", disabled: "gray" }[status] ?? "gray";
  return <span className={`pill ${tone}`}>{t(lang, `hs_s_${status}` as DictKey)}</span>;
}

export function minutesText(minutes: number, lang: Lang): string {
  const [n, key]: [number, DictKey] = minutes % 1440 === 0 ? [minutes / 1440, "hs_nDays"] : minutes % 60 === 0 ? [minutes / 60, "hs_nHours"] : [minutes, "hs_nMinutes"];
  return tf(lang, key, { n: formatNum(n, lang) });
}
export const secondsText = (s: number, lang: Lang) => {
  const [d, h, m] = [Math.floor(s / 86400), Math.floor((s % 86400) / 3600), Math.floor((s % 3600) / 60)];
  const part = (n: number, key: DictKey) => tf(lang, key, { n: formatNum(n, lang) });
  if (d > 0) return `${part(d, "hs_nDays")} ${part(h, "hs_nHours")}`;
  if (h > 0) return `${part(h, "hs_nHours")} ${part(m, "hs_nMinutes")}`;
  return part(m, "hs_nMinutes");
};
export function bytesText(bytes: number | null | undefined, lang: Lang): string {
  if (bytes === null || bytes === undefined) return "—";
  const mb = bytes / 1024 / 1024;
  return mb >= 1024 ? `${formatNum((mb / 1024).toFixed(2), lang)} GB` : `${formatNum(mb.toFixed(1), lang)} MB`;
}
export const dataText = (mb: number | null, lang: Lang) => (mb === null ? t(lang, "hs_noLimit") : mb % 1024 === 0 ? `${formatNum(mb / 1024, lang)} GB` : `${formatNum(mb, lang)} MB`);
export const speedText = (p: { downMbps: number; upMbps: number }, lang: Lang) => `${formatNum(p.downMbps, lang)} / ${formatNum(p.upMbps, lang)} Mbps`;

export const METHODS: [PayMethod, DictKey][] = [["cash", "cashMethodOpt"], ["bkash", "bkashPersonalOpt"], ["nagad", "nagadPersonalOpt"], ["bank", "bankMethodOpt"]];
export const methodText = (m: string, lang: Lang) => {
  const key = METHODS.find(([k]) => k === m)?.[1];
  return key ? t(lang, key) : m;
};
export function MethodSelect({ value, onChange, lang }: { value: PayMethod; onChange: (m: PayMethod) => void; lang: Lang }) {
  return (
    <label>{t(lang, "paymentMethodLabel")}
      <select value={value} onChange={(e) => onChange(e.target.value as PayMethod)}>
        {METHODS.map(([k, label]) => <option key={k} value={k}>{t(lang, label)}</option>)}
      </select>
    </label>
  );
}

/** A list the server sorts and pages. Any change of filter goes back to the first page. */
export function useServerList<T>(path: string, filters: Record<string, string>) {
  const [size] = usePageSize();
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState<SortState | null>(null);
  const key = JSON.stringify(filters);
  useEffect(() => setPage(1), [key]);
  const qs = new URLSearchParams({ page: String(page), pageSize: String(size), ...(sort ? { sort: sort.key, dir: sort.dir } : {}), ...Object.fromEntries(Object.entries(filters).filter(([, v]) => v)) });
  const { data, error, reload } = useApi<{ items: T[]; total: number }>(`${path}?${qs}`);
  return {
    items: data?.items ?? null, total: data?.total ?? 0, error, reload,
    pager: { page, total: data?.total ?? 0, onPage: setPage },
    sort: { value: sort, onSort: (next: SortState | null) => (setSort(next), setPage(1)) },
  };
}

/** The typed text, a moment after typing stops. */
export function useSettled(value: string, ms = 250) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return settled;
}

/** Said in the table itself: still loading, or nothing there. */
export function EmptyRow({ span, items, lang, text }: { span: number; items: unknown[] | null; lang: Lang; text?: DictKey }) {
  if (items && items.length > 0) return null;
  return <tr><td colSpan={span} style={{ color: "var(--muted)" }}>{t(lang, items ? (text ?? "noData") : "loadingText")}</td></tr>;
}

export interface TabProps { lang: Lang; canManage: boolean; packages: HsPackage[] | null; routers: HsRouter[] | null; say: (text: string) => void; refresh: () => void }
