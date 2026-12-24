import type { DateStr } from "@isp/domain";

/** Order & headers for Part 1 26-column Full Client CSV (mandatory marked with *). */
export const BULK_CSV_HEADERS = [
  "Client ID",
  "PPPoE Username*",
  "PPPoE Password*",
  "Package ID*",
  "Expire Date*",
  "Billing Cycle Date*",
  "POP ID*",
  "Zone ID",
  "Area ID",
  "Box",
  "Reseller ID",
  "Sub-Reseller ID",
  "Client Name",
  "Mobile",
  "Address",
  "NID Number",
  "Division",
  "District",
  "Thana",
  "Latitude",
  "Longitude",
  "Connection Type",
  "Connection Date*",
  "Connection Fee",
  "Billing Type",
  "Client Type",
] as const;

export const BULK_CSV_REJECTED_HEADERS = [...BULK_CSV_HEADERS, "Reject Reason"] as const;

/** Minimal RFC-4180 CSV parser handling quotes, escaped double-quotes, CRLF & LF. */
export function parseCsvMatrix(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  const s = csvText.replace(/^\uFEFF/, "");

  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(cell.trim());
      cell = "";
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell.trim());
    if (row.some((c) => c !== "")) rows.push(row);
  }
  return rows;
}

export function serializeCsvRow(cells: (string | number | null | undefined)[]): string {
  return cells
    .map((val) => {
      const s = val == null ? "" : String(val);
      if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
      return s;
    })
    .join(",");
}

export function serializeCsvDocument(headers: readonly string[], rows: (string | number | null | undefined)[][]): string {
  return [serializeCsvRow([...headers]), ...rows.map(serializeCsvRow)].join("\r\n");
}

function isValidCalendarDate(y: number, m: number, d: number): boolean {
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Parses YYYY-MM-DD, DD-MM-YYYY, or DD/MM/YYYY into YYYY-MM-DD. Rejects invalid calendar dates. */
export function parseBulkDate(raw: string): DateStr | null {
  const s = raw.trim();
  if (!s) return null;
  const ymd = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (ymd) {
    const y = Number(ymd[1]);
    const m = Number(ymd[2]);
    const d = Number(ymd[3]);
    if (!isValidCalendarDate(y, m, d)) return null;
    return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` as DateStr;
  }
  const dmy = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
  if (dmy) {
    const d = Number(dmy[1]);
    const m = Number(dmy[2]);
    const y = Number(dmy[3]);
    if (!isValidCalendarDate(y, m, d)) return null;
    return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` as DateStr;
  }
  return null;
}

/**
 * Normalizes BD Mobile (Part 1.8):
 * - 11 digits starting 01 -> valid as-is
 * - 10 digits (dropped leading 0, e.g. 1777777777) -> prepends 0 -> 01777777777
 * - Anything else when non-blank -> null (rejected)
 */
export function normalizeBulkMobile(raw: string): string | null {
  const s = raw.trim().replace(/[\s\-+]/g, "");
  if (!s) return "";
  const digits = s.startsWith("880") && s.length === 13 ? s.slice(2) : s;
  if (/^01\d{9}$/.test(digits)) return digits;
  if (/^1\d{9}$/.test(digits)) return `0${digits}`;
  return null;
}

export function isUuidLike(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s.trim());
}
