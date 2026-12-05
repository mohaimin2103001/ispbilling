const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Format YYYY-MM-DD or ISO timestamp as "10 Dec 2026". */
export function formatDisplayDate(raw: string | null | undefined): string {
  if (!raw) return "—";
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return raw;
  const year = m[1];
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  const mon = MONTHS[monthIdx];
  if (!mon) return raw;
  return `${day} ${mon} ${year}`;
}

export function formatStatusLabel(status: string): string {
  if (status === "blocked") return "Locked";
  if (status === "active") return "Active";
  if (status === "due") return "Due";
  if (status === "expired") return "Expired";
  if (status === "inactive") return "Inactive";
  if (status === "disabled") return "Disabled";
  if (status === "left") return "Left";
  return status;
}
