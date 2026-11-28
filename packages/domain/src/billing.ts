/**
 * Fixed-Day billing (Phase 1). Business dates are 'YYYY-MM-DD' strings in Asia/Dhaka.
 * A late payment never moves the bill day.
 */
export type DateStr = string;

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate(); // month is 1..12
}

/** Short months clamp: bill day 31 in April → 30, in Feb → 28/29. */
export function clampBillDay(billDay: number, year: number, month: number): number {
  if (!Number.isInteger(billDay) || billDay < 1 || billDay > 31) {
    throw new RangeError(`bill day must be 1..31, got ${billDay}`);
  }
  return Math.min(billDay, daysInMonth(year, month));
}

const pad = (n: number) => String(n).padStart(2, "0");
export const fmt = (y: number, m: number, d: number): DateStr => `${y}-${pad(m)}-${pad(d)}`;

/** Today's calendar date in Asia/Dhaka (UTC+6, no DST). */
export function dhakaToday(now: Date = new Date()): DateStr {
  const t = new Date(now.getTime() + 6 * 3_600_000);
  return fmt(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

export function parseDate(d: DateStr): { y: number; m: number; d: number } {
  const [y, m, day] = d.split("-").map(Number);
  if (!y || !m || !day) throw new RangeError(`bad date ${d}`);
  return { y, m, d: day };
}

/** The bill date of the month containing `ref` (e.g. bill day 31 → 2026-04-30 in April). */
export function billDateInMonth(billDay: number, year: number, month: number): DateStr {
  return fmt(year, month, clampBillDay(billDay, year, month));
}

/** Next bill date strictly after `from`. */
export function nextBillDate(billDay: number, from: DateStr): DateStr {
  const { y, m, d } = parseDate(from);
  const thisMonth = clampBillDay(billDay, y, m);
  if (thisMonth > d) return fmt(y, m, thisMonth);
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return fmt(ny, nm, clampBillDay(billDay, ny, nm));
}

export function addDays(date: DateStr, days: number): DateStr {
  const { y, m, d } = parseDate(date);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return fmt(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

/** True when today is this client's bill date (drives the nightly billing run). */
export function isBillDay(billDay: number, today: DateStr): boolean {
  const { y, m, d } = parseDate(today);
  return clampBillDay(billDay, y, m) === d;
}

/**
 * Last day the line stays active (inclusive) = next bill date + grace days.
 * A promise date, if later, overrides it.
 */
export function expiryDate(
  billDay: number,
  lastBilled: DateStr,
  graceDays: number,
  promiseDate?: DateStr | null,
): DateStr {
  const base = addDays(nextBillDate(billDay, lastBilled), graceDays);
  return promiseDate && promiseDate > base ? promiseDate : base;
}

export interface InvoiceInput {
  packageFee: number; // paisa
  permanentDiscount: number; // paisa
  connectionFee: number; // paisa (first invoice only)
  carriedDue: number; // paisa
  advanceBalance: number; // paisa, >= 0
}

export interface InvoiceTotals {
  gross: number;
  advanceApplied: number;
  payable: number;
}

export function computeInvoice(i: InvoiceInput): InvoiceTotals {
  const gross = Math.max(0, i.packageFee - i.permanentDiscount) + i.connectionFee + i.carriedDue;
  const advanceApplied = Math.min(gross, Math.max(0, i.advanceBalance));
  return { gross, advanceApplied, payable: gross - advanceApplied };
}

export interface OpenInvoice {
  id: string;
  duePaisa: number;
  period: DateStr;
}

/** FIFO allocation of a payment across open invoices; remainder becomes advance. */
export function allocatePayment(amount: number, open: OpenInvoice[]) {
  let left = amount;
  const allocations: { invoiceId: string; amount: number }[] = [];
  for (const inv of [...open].sort((a, b) => a.period.localeCompare(b.period))) {
    if (left <= 0) break;
    const take = Math.min(left, inv.duePaisa);
    if (take > 0) allocations.push({ invoiceId: inv.id, amount: take });
    left -= take;
  }
  return { allocations, advance: left };
}
