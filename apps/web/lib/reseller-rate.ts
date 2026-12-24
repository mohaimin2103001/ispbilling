/** How the level above is paid for a reseller's clients. The same rules run in the database (migration 0042). */
export type ShareMode = "none" | "package" | "global" | "collection";
export interface Rate {
  type: "fixed" | "percent";
  value: number;
}

/** What the level above keeps when a client pays one full month of a package, and what is left for the reseller. */
export function splitPrice(pricePaisa: number, mode: ShareMode, percent: number, rate?: Rate): { above: number; reseller: number } {
  const share = (p: number) => Math.round((pricePaisa * p) / 100);
  const above = mode === "none" ? 0
    : mode === "package" ? (rate?.type === "percent" ? share(rate.value) : Math.round((rate?.value ?? 0) * 100))
      : share(percent);
  return { above, reseller: pricePaisa - above };
}
