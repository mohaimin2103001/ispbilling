"use client";
import {
  Children, cloneElement, Fragment, isValidElement, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type CSSProperties, type ReactElement, type ReactNode,
} from "react";
import { formatNum } from "../lib/format";
import { t, tf } from "../lib/i18n";
import { compareSort, latinDigits, sortValue, type SortDir } from "../lib/tableSort";
import { useAppShell } from "./Shell";

/* ───────── Page size: one choice, shared by every table of the app ───────── */

/** "All" asks for this many, which is also the most the server sends at once. */
const ALL_ROWS = 10_000;
const SIZES = [100, 200, 500, ALL_ROWS];
const SIZE_KEY = "isp_page_size";
const SIZE_EVENT = "isp-page-size";

const readSize = () => {
  const n = Number(localStorage.getItem(SIZE_KEY));
  return SIZES.includes(n) ? n : 100;
};
const watchSize = (tell: () => void) => {
  window.addEventListener(SIZE_EVENT, tell);
  window.addEventListener("storage", tell);
  return () => {
    window.removeEventListener(SIZE_EVENT, tell);
    window.removeEventListener("storage", tell);
  };
};

export function usePageSize(): [number, (n: number) => void] {
  const size = useSyncExternalStore(watchSize, readSize, () => 100);
  return [size, (n) => {
    localStorage.setItem(SIZE_KEY, String(n));
    window.dispatchEvent(new Event(SIZE_EVENT));
  }];
}

export interface PagerProps {
  page: number;
  total: number;
  onPage: (page: number) => void;
}
export interface SortState {
  key: string;
  dir: SortDir;
}
export interface SortProps {
  value: SortState | null;
  onSort: (next: SortState | null) => void;
}

const nextSort = (now: SortState | null, key: string): SortState | null =>
  now?.key !== key ? { key, dir: "asc" } : now.dir === "asc" ? { key, dir: "desc" } : null;

/** Count, rows per page and page number: the same bar above every list. */
export function TableBar({ page, total, onPage, left }: PagerProps & { left?: ReactNode }) {
  const { lang } = useAppShell();
  const [size, setSize] = usePageSize();
  const pages = Math.max(1, Math.ceil(total / size));
  const go = (n: number) => onPage(Math.min(pages, Math.max(1, n)));
  const n = (v: number) => formatNum(v, lang);
  const from = total === 0 ? 0 : (page - 1) * size + 1;
  return (
    <div className="table-bar">
      <span className="table-count">{tf(lang, "tb_range", { a: n(from), b: n(Math.min(total, page * size)), n: n(total) })}</span>
      {left}
      <div className="table-bar-end">
        <label>
          {t(lang, "rowsPerPageLabel")}
          <select value={size} onChange={(e) => (setSize(Number(e.target.value)), onPage(1))}>
            {SIZES.map((x) => <option key={x} value={x}>{x === ALL_ROWS ? t(lang, "allStatus") : n(x)}</option>)}
          </select>
        </label>
        <div className="table-pages">
          <button type="button" className="sc-btn" disabled={page <= 1} onClick={() => go(1)} aria-label={t(lang, "tb_first")}>«</button>
          <button type="button" className="sc-btn" disabled={page <= 1} onClick={() => go(page - 1)} aria-label={t(lang, "a_prev")}>‹</button>
          <input
            key={`${page}-${lang}`}
            inputMode="numeric"
            defaultValue={n(page)}
            disabled={pages === 1}
            aria-label={t(lang, "goToPageLabel")}
            onKeyDown={(e) => e.key === "Enter" && go(Number(latinDigits(e.currentTarget.value)) || page)}
            onBlur={(e) => go(Number(latinDigits(e.currentTarget.value)) || page)}
          />
          <span>/ {n(pages)}</span>
          <button type="button" className="sc-btn" disabled={page >= pages} onClick={() => go(page + 1)} aria-label={t(lang, "a_next")}>›</button>
          <button type="button" className="sc-btn" disabled={page >= pages} onClick={() => go(pages)} aria-label={t(lang, "tb_last")}>»</button>
        </div>
      </div>
    </div>
  );
}

/** Sorting and paging over rows the page already holds, for lists where the page must know what is on screen (tick boxes). */
export function useTableRows<T>(rows: T[], columns: Record<string, (row: T) => string | number | null | undefined>) {
  const [size] = usePageSize();
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState<SortState | null>(null);
  const cols = useRef(columns);
  cols.current = columns;
  const sorted = useMemo(() => {
    const read = sort && cols.current[sort.key];
    if (!read) return rows;
    return rows
      .map((row) => ({ row, v: sortValue(String(read(row) ?? "")) }))
      .sort((a, b) => compareSort(a.v, b.v, sort.dir))
      .map((x) => x.row);
  }, [rows, sort]);
  const safe = Math.min(page, Math.max(1, Math.ceil(rows.length / size)));
  return {
    shown: useMemo(() => sorted.slice((safe - 1) * size, safe * size), [sorted, safe, size]),
    setPage,
    pager: { page: safe, total: rows.length, onPage: setPage },
    sort: { value: sort, onSort: (next: SortState | null) => (setSort(next), setPage(1)) },
  };
}

/* ───────── The table ───────── */

type El = ReactElement<{ children?: ReactNode; hidden?: boolean; colSpan?: number; [k: string]: unknown }>;
const kids = (node: ReactNode) => Children.toArray(node).filter((x): x is El => isValidElement(x));
const textOf = (node: ReactNode): string =>
  Children.toArray(node).map((x) => (typeof x === "string" || typeof x === "number" ? String(x) : isValidElement(x) ? textOf((x as El).props.children) : "")).join("");

/** Rows of one entry: a plain row, or a fragment holding a row and its open details. */
const rowsIn = (unit: El): El[] => (unit.type === Fragment ? kids(unit.props.children).flatMap(rowsIn) : [unit]);
const hide = (unit: El): El =>
  unit.type === Fragment
    ? cloneElement(unit, {}, ...kids(unit.props.children).map(hide))
    : unit.type === "tr" ? cloneElement(unit, { hidden: true }) : unit;
/** "No data" and total rows span columns; they stay at the bottom and are never sorted or paged. */
const isPinned = (unit: El) => {
  const first = rowsIn(unit)[0];
  return first?.type === "tr" && kids(first.props.children).some((cell) => (cell.props.colSpan ?? 1) > 1);
};

/** The first line a cell shows, so a name with a small note under it sorts by the name. */
function cellText(cell: HTMLTableCellElement | undefined): string {
  if (!cell) return "";
  if (cell.dataset.sort !== undefined) return cell.dataset.sort;
  const walk = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    let node: Node | null = walk.currentNode;
    if (!node.textContent?.trim()) continue;
    let out = "";
    for (; node && node.nodeType === Node.TEXT_NODE; node = node.nextSibling) out += node.textContent;
    return out;
  }
  return "";
}

function SortMark({ dir }: { dir: SortDir | null }) {
  return (
    <svg className="sort-mark" width="9" height="13" viewBox="0 0 9 13" aria-hidden="true">
      <path d="M4.5 1 8 5H1z" className={dir === "asc" ? "on" : ""} />
      <path d="M4.5 12 1 8h7z" className={dir === "desc" ? "on" : ""} />
    </svg>
  );
}

/**
 * The one table of the app. Wrap a plain <table> in it and it gets sortable headers and, once the list is long,
 * the page bar on top. A list paged by the server passes `pager`, and `sort` with a `data-key` on each header it can sort.
 * `data-nosort` on a header, or `sortable={false}`, switches sorting off.
 */
export function TableBox({ children, className, style, pager, sort, left, sortable = true }: {
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  pager?: PagerProps;
  sort?: SortProps;
  left?: ReactNode;
  sortable?: boolean;
}) {
  const { lang } = useAppShell();
  const box = useRef<HTMLDivElement>(null);
  const [size] = usePageSize();
  const [page, setPage] = useState(1);
  const [own, setOwn] = useState<SortState | null>(null);
  const [order, setOrder] = useState<string[]>([]);
  // A list paged by the server cannot be sorted here: that would only reorder the page on screen.
  const local = !pager && !sort && sortable;
  const active = local ? own : null;

  const table = kids(children).find((x) => x.type === "table");
  const parts = kids(table?.props.children);
  const units = kids(parts.find((x) => x.type === "tbody")?.props.children);
  const data = units.filter((u) => !isPinned(u));
  const pinned = units.filter(isPinned);

  let listed = data;
  if (active && order.length > 0) {
    const place = new Map(order.map((key, i) => [key, i]));
    const at = (u: El) => place.get(String(u.key)) ?? order.length;
    listed = [...data].sort((a, b) => at(a) - at(b));
  }
  const safe = Math.min(page, Math.max(1, Math.ceil(data.length / size)));
  const onPage = (_: El, i: number) => i >= (safe - 1) * size && i < safe * size;
  // Sorting reads what the cells show, so every row must exist while a sort is on; the other pages are only hidden.
  const body = pager ? listed : active ? listed.map((u, i) => (onPage(u, i) ? u : hide(u))) : listed.filter(onPage);

  useLayoutEffect(() => {
    if (!active) return;
    const rows = box.current?.querySelector<HTMLTableSectionElement>(":scope > table > tbody")?.rows;
    if (!rows) return;
    const original = new Map(data.map((u, i) => [String(u.key), i]));
    let at = 0;
    const read = listed.map((u) => {
      const v = sortValue(cellText(rows[at]?.cells[Number(active.key)]));
      at += rowsIn(u).length;
      return { key: String(u.key), v };
    });
    const want = read
      .sort((a, b) => compareSort(a.v, b.v, active.dir) || original.get(a.key)! - original.get(b.key)!)
      .map((x) => x.key);
    if (want.length !== order.length || want.some((key, i) => key !== order[i])) setOrder(want);
  });

  if (!table) return <div className={`table-wrap ${className ?? ""}`} style={style}>{children}</div>;

  const now = sort ? sort.value : active;
  const setNow = sort ? sort.onSort : setOwn;
  const actionLabels = [t(lang, "actionsCol"), t(lang, "actionCol"), t(lang, "alertActionsCol")];
  const head = (th: El, i: number) => {
    const key = sort ? (th.props["data-key"] as string | undefined) : String(i);
    const label = textOf(th.props.children).trim();
    if (!sortable || (pager && !sort) || !key || !label || th.type !== "th" || "data-nosort" in th.props || actionLabels.includes(label)) return th;
    const dir = now?.key === key ? now.dir : null;
    return cloneElement(
      th,
      { "aria-sort": dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none" },
      <button type="button" className="th-sort" onClick={() => (setNow(nextSort(now, key)), setPage(1))}>
        <span>{th.props.children}</span>
        <SortMark dir={dir} />
      </button>,
    );
  };

  const { marginTop, marginBottom, ...inner } = style ?? {};
  const bar = pager ?? (data.length > 10 ? { page: safe, total: data.length, onPage: setPage } : null);
  return (
    <div style={{ marginTop, marginBottom }}>
      {bar && <TableBar {...bar} left={left} />}
      <div className={`table-wrap${className ? ` ${className}` : ""}`} style={inner} ref={box}>
        {cloneElement(table, {}, ...parts.map((part) => {
          if (part.type === "tbody") return cloneElement(part, {}, ...body, ...pinned);
          if (part.type !== "thead") return part;
          return cloneElement(part, {}, ...kids(part.props.children).map((tr) => cloneElement(tr, {}, ...kids(tr.props.children).map(head))));
        }))}
      </div>
    </div>
  );
}
