import { formatNum } from "./format";
import { t, type DictKey, type Lang } from "./i18n";

export function localizedType(alertType: string, lang: Lang): string {
  const key = `alertType_${alertType}`;
  const val = t(lang, key as DictKey);
  return val === key ? alertType : val;
}

export function localizedReason(a: { reasonKey: string; reasonText: string; details?: Record<string, unknown> }, lang: Lang): string {
  if (a.reasonKey === "auto_heal_restore" && a.details?.pppoeUsername) {
    return `${t(lang, "alertReason_auto_heal_restore")} (${String(a.details.pppoeUsername)})`;
  }
  const key = `alertReason_${a.reasonKey}`;
  const mapped = t(lang, key as DictKey);
  if (mapped !== key) return mapped;
  return lang === "bn" ? formatNum(a.reasonText, lang) : a.reasonText;
}
