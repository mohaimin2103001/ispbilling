import { t, type Lang } from "./i18n";

/** A PPPoE user whose router the OLT sees behind an ONU. */
export interface OnuUser {
  clientId: string | null;
  clientName: string | null;
  clientCode: string | null;
  pppoeUsername: string | null;
  ipAddress: string | null;
  routerMac: string | null;
  routerVendor: string | null;
  online: boolean;
}

/** The MikroTik's own word for why a login ended, and what it means. */
export function disconnectReasonText(reason: string | null | undefined, lang: Lang): string {
  if (!reason) return "—";
  const meaning = reason === "peer-request" ? "net_peer" : reason === "hung-up" ? "net_hungup" : reason === "nas-request" ? "net_nas" : null;
  return meaning ? `${reason} (${t(lang, meaning)})` : reason;
}

export function rxGradeInfo(rx: number | null, lang: Lang): { cls: string; label: string } | null {
  if (rx === null || rx === 0 || rx <= -45 || rx >= 10) return null;
  if (rx > -12) return { cls: "amber", label: t(lang, "rxTooStrongLabel") };
  if (rx >= -24) return { cls: "green", label: t(lang, "rxGoodLabel") };
  if (rx >= -27) return { cls: "amber", label: t(lang, "rxWeakLabel") };
  return { cls: "red", label: t(lang, "rxBadLabel") };
}

export function downCauseText(cause: string | null, lang: Lang): string {
  if (!cause) return "—";
  if (cause === "power_off") return t(lang, "cause_power_off");
  if (cause === "fiber_cut" || cause === "fiber_cut_or_onu_fault") return t(lang, "cause_fiber_cut");
  if (cause === "olt_pop_down") return t(lang, "cause_olt_pop_down");
  return t(lang, "cause_unknown");
}

/** The reason saved with an ONU: one of our own keys, or the OLT's own wording. */
export function offlineReasonText(reason: string | null | undefined, cause: string | null, lang: Lang): string {
  if (!reason) return downCauseText(cause, lang);
  if (reason === "not_on_olt") return t(lang, "cause_not_on_olt");
  if (reason === "unauthorised") return t(lang, "cause_unauthorised");
  if (["power_off", "fiber_cut", "fiber_cut_or_onu_fault", "olt_pop_down", "unknown"].includes(reason)) return downCauseText(reason, lang);
  return reason;
}
