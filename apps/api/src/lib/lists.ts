/** Most rows one page of any list may carry. "All" in the page-size box asks for this many. */
export const PAGE_MAX = 10_000;

export function pageSizeOf(raw: string | undefined, fallback: number): number {
  return Math.min(PAGE_MAX, Math.max(1, Math.floor(Number(raw)) || fallback));
}

/**
 * ORDER BY text for a list. Only the listed columns can be asked for, so nothing from the request reaches
 * the SQL; anything else keeps the list's own order. Empty values always go last.
 */
export function orderBy(
  columns: Record<string, string | string[]>,
  sort: string | undefined,
  dir: string | undefined,
  fallback: string,
): string {
  const picked = sort && Object.hasOwn(columns, sort) ? columns[sort]! : null;
  if (!picked) return fallback;
  const way = dir === "desc" ? "DESC" : "ASC";
  return [...[picked].flat().map((x) => `${x} ${way} NULLS LAST`), fallback].join(", ");
}

/** Sorts IDs such as 2, 10, CUST-9, CUST-10 the way people count. */
export const naturalOrder = (col: string): string[] => [
  `lower(regexp_replace(${col}, '[0-9]+$', ''))`,
  `NULLIF(substring(${col} from '[0-9]+$'), '')::numeric`,
];
