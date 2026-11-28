import type { Paisa } from "./money.js";

/**
 * Vendor SaaS pricing (decided 2026-11-28).
 *  - 1..500 active clients: flat ৳1,500
 *  - 500..5,000: per-client rate slides linearly between anchors, applied to the WHOLE base
 *  - 5,000..10,000: flat ৳2.00/client on the whole base
 *  - >10,000: ৳20,000 + ৳1 per client beyond 10,000
 * Tiers are data so they can be tuned without code changes.
 */
export interface PricingConfig {
  flatMaxClients: number;
  flatPricePaisa: Paisa;
  /** ascending by clients; rate in paisa per client */
  anchors: { clients: number; ratePaisa: number }[];
  flatRateUntil: number;
  flatRatePaisa: number;
  beyondRatePaisa: number;
}

export const DEFAULT_PRICING: PricingConfig = {
  flatMaxClients: 500,
  flatPricePaisa: 150_000,
  anchors: [
    { clients: 500, ratePaisa: 300 },
    { clients: 510, ratePaisa: 300 },
    { clients: 1000, ratePaisa: 250 },
    { clients: 3000, ratePaisa: 210 },
    { clients: 5000, ratePaisa: 200 },
  ],
  flatRateUntil: 10_000,
  flatRatePaisa: 200,
  beyondRatePaisa: 100,
};

function interpolatedRate(n: number, a: PricingConfig["anchors"]): number {
  for (let i = 1; i < a.length; i++) {
    const lo = a[i - 1]!;
    const hi = a[i]!;
    if (n <= hi.clients) {
      const t = (n - lo.clients) / (hi.clients - lo.clients);
      return lo.ratePaisa + t * (hi.ratePaisa - lo.ratePaisa);
    }
  }
  return a[a.length - 1]!.ratePaisa;
}

export function vendorMonthlyBill(activeClients: number, cfg: PricingConfig = DEFAULT_PRICING): Paisa {
  const n = Math.max(0, Math.floor(activeClients));
  if (n <= cfg.flatMaxClients) return cfg.flatPricePaisa;
  const lastAnchor = cfg.anchors[cfg.anchors.length - 1]!;
  if (n <= lastAnchor.clients) return Math.round(n * interpolatedRate(n, cfg.anchors));
  if (n <= cfg.flatRateUntil) return n * cfg.flatRatePaisa;
  return cfg.flatRateUntil * cfg.flatRatePaisa + (n - cfg.flatRateUntil) * cfg.beyondRatePaisa;
}
