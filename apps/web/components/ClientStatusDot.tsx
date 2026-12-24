"use client";

import { formatStatusLabel } from "../lib/format";
import { t } from "../lib/i18n";

export function ClientStatusDot({
  online,
  lang = "en",
}: {
  online?: boolean | null;
  lang?: "bn" | "en";
}) {
  if (online === undefined) return null;
  // null: the MikroTik does not answer, so nobody knows.
  const state = online === null ? "unknown" : online ? "online" : "offline";
  const label = state === "unknown" ? t(lang, "noLiveDataMsg") : formatStatusLabel(state, lang);
  return (
    <span
      className={`status-dot ${state}`}
      title={label}
      aria-label={label}
    />
  );
}
