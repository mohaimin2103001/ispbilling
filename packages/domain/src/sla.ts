export type SlaState = "ok" | "warning" | "breached";

export interface SlaStatus {
  state: SlaState;
  /** 0..1+, fraction of the SLA window consumed */
  consumed: number;
  remainingMs: number;
}

/** 75% consumed → reminder; past due → breached (auto-escalate). */
export function slaStatus(createdAtMs: number, slaHours: number, nowMs: number): SlaStatus {
  if (!(slaHours > 0)) throw new RangeError("SLA hours is mandatory and must be > 0");
  const total = slaHours * 3_600_000;
  const elapsed = nowMs - createdAtMs;
  const consumed = elapsed / total;
  const state: SlaState = consumed >= 1 ? "breached" : consumed >= 0.75 ? "warning" : "ok";
  return { state, consumed, remainingMs: total - elapsed };
}
