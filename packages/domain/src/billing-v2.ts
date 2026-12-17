import { addDays, billDateInMonth, clampBillDay, daysInMonth, fmt, parseDate, type DateStr } from "./billing.js";

export type DueMode = 1 | 2;
export type BillingSystem = "fixed_date" | "date_to_date";
export const MAX_PROMISE_DAYS = 5;

export function clampPromiseDays(days: number): number {
  if (!Number.isFinite(days)) return 0;
  return Math.max(0, Math.min(MAX_PROMISE_DAYS, Math.trunc(days)));
}

/**
 * Pro-rata first bill for a client joining mid-month.
 * Calculates remaining days from `joinDate` (inclusive) to the next bill date,
 * using the actual length of the current month (28/29/30/31).
 */
export function computeProRataFirstBill(
  monthlyPricePaisa: number,
  joinDate: DateStr,
  billDay: number,
): { days: number; monthDays: number; amountPaisa: number; nextBillDate: DateStr } {
  if (monthlyPricePaisa <= 0) return { days: 0, monthDays: 30, amountPaisa: 0, nextBillDate: joinDate };
  const { y, m, d } = parseDate(joinDate);
  const monthDays = daysInMonth(y, m);
  const clampedThisMonth = clampBillDay(billDay, y, m);

  let targetDate: DateStr;
  if (clampedThisMonth > d) {
    targetDate = fmt(y, m, clampedThisMonth);
  } else {
    const ny = m === 12 ? y + 1 : y;
    const nm = m === 12 ? 1 : m + 1;
    targetDate = fmt(ny, nm, clampBillDay(billDay, ny, nm));
  }

  const startMs = Date.UTC(y, m - 1, d);
  const t = parseDate(targetDate);
  const endMs = Date.UTC(t.y, t.m - 1, t.d);
  const days = Math.max(0, Math.round((endMs - startMs) / 86_400_000));
  const amountPaisa = Math.round((monthlyPricePaisa * days) / monthDays);
  return { days, monthDays, amountPaisa, nextBillDate: targetDate };
}

/**
 * Fixed-Date renewal rule (Module 8.1 & 2026-12-09 Part 4):
 * - Cycle Date is the anchor day (e.g. 5th).
 * - On recharge, new Expire Date is the NEXT cycle date strictly after `currentExpiresOn`
 *   (or after `paymentDate` if `currentExpiresOn` is absent / further in the past than 1 cycle),
 *   no matter which day in the current cycle the client pays.
 * - Example: cycle 5, current expire 30-12-2026 -> next expire is 05-01-2027.
 */
export function computeFixedDateRenewal(
  billDay: number,
  paymentDate: DateStr,
  currentExpiresOn: DateStr | null,
  monthsToExtend = 1,
): DateStr {
  if (monthsToExtend <= 0) return currentExpiresOn ?? paymentDate;

  function nextCycleAfter(ref: DateStr): DateStr {
    const { y, m } = parseDate(ref);
    const sameMonthCandidate = billDateInMonth(billDay, y, m);
    if (sameMonthCandidate > ref) {
      return sameMonthCandidate;
    }
    const ny = m === 12 ? y + 1 : y;
    const nm = m === 12 ? 1 : m + 1;
    return billDateInMonth(billDay, ny, nm);
  }

  const daysBetween = (a: DateStr, b: DateStr): number => {
    const pa = parseDate(a);
    const pb = parseDate(b);
    return Math.round((Date.UTC(pb.y, pb.m - 1, pb.d) - Date.UTC(pa.y, pa.m - 1, pa.d)) / 86_400_000);
  };

  let result: DateStr;
  if (currentExpiresOn && currentExpiresOn < paymentDate) {
    // Expired client recharging: guarantee at least a full cycle (>= 28 days) from paymentDate
    result = nextCycleAfter(paymentDate);
    if (daysBetween(paymentDate, result) < 28) {
      result = nextCycleAfter(result);
    }
  } else {
    let anchor: DateStr;
    if (currentExpiresOn) {
      const fromCurrent = nextCycleAfter(currentExpiresOn);
      anchor = fromCurrent >= paymentDate ? currentExpiresOn : paymentDate;
    } else {
      anchor = paymentDate;
    }
    // Jump to first cycle date strictly after anchor
    result = nextCycleAfter(anchor);
  }
  // Advance remaining months
  for (let i = 1; i < monthsToExtend; i++) {
    const { y, m } = parseDate(result);
    const ny = m === 12 ? y + 1 : y;
    const nm = m === 12 ? 1 : m + 1;
    result = billDateInMonth(billDay, ny, nm);
  }
  return result;
}

/**
 * Date-to-Date renewal rule: adds whole calendar months preserving anchor day.
 */
export function computeDateToDateRenewal(
  paymentDate: DateStr,
  currentExpiresOn: DateStr | null,
  monthsToExtend = 1,
): DateStr {
  if (monthsToExtend <= 0) return currentExpiresOn ?? paymentDate;
  const base = currentExpiresOn && currentExpiresOn > paymentDate ? currentExpiresOn : paymentDate;
  const { y, m, d } = parseDate(base);
  const totalMonths = y * 12 + (m - 1) + monthsToExtend;
  const ny = Math.floor(totalMonths / 12);
  const nm = (totalMonths % 12) + 1;
  return billDateInMonth(d, ny, nm);
}

/**
 * Advance whole-month consumption (Module 8.2):
 * Advance extends validity ONLY in whole months. A partial Advance (< monthlyBillPaisa)
 * never extends validity and stays in the Advance bucket.
 */
export function consumeAdvanceMonths(
  advancePaisa: number,
  monthlyBillPaisa: number,
): { monthsExtended: number; consumedPaisa: number; remainingAdvancePaisa: number } {
  if (monthlyBillPaisa <= 0 || advancePaisa < monthlyBillPaisa) {
    return { monthsExtended: 0, consumedPaisa: 0, remainingAdvancePaisa: Math.max(0, advancePaisa) };
  }
  const monthsExtended = Math.floor(advancePaisa / monthlyBillPaisa);
  const consumedPaisa = monthsExtended * monthlyBillPaisa;
  const remainingAdvancePaisa = advancePaisa - consumedPaisa;
  return { monthsExtended, consumedPaisa, remainingAdvancePaisa };
}

export interface BucketPaymentInput {
  amountPaisa: number;
  dueMode: DueMode;
  /** Unpaid persistent Due from earlier months */
  priorDuePaisa: number;
  /** Current month's unpaid bill */
  currentMonthBillPaisa: number;
  /** Effective monthly package price (after permanent discount) for Advance whole-month consumption */
  monthlyBillPaisa: number;
  /** Existing Advance balance before this payment */
  existingAdvancePaisa: number;
}

export interface BucketPaymentResult {
  paidPriorDuePaisa: number;
  paidCurrentBillPaisa: number;
  addedToAdvancePaisa: number;
  remainingPriorDuePaisa: number;
  remainingCurrentBillPaisa: number;
  monthsExtendedFromBill: number;
  monthsExtendedFromAdvance: number;
  finalAdvancePaisa: number;
}

/**
 * Module 8.2: Three separate money buckets + Two Due modes selectable by Merchant.
 * Mode 1: Payment first clears oldest Due, remainder goes to Monthly Bill / Advance.
 * Mode 2: Due stays separate — paying exact monthly bill pays ONLY that bill and grants 1 month
 *         validity while Due remains; paying bill + Due together settles both.
 */
export function allocatePaymentWithMode(input: BucketPaymentInput): BucketPaymentResult {
  let left = input.amountPaisa;
  let paidPriorDuePaisa = 0;
  let paidCurrentBillPaisa = 0;

  if (input.dueMode === 1) {
    paidPriorDuePaisa = Math.min(left, input.priorDuePaisa);
    left -= paidPriorDuePaisa;

    paidCurrentBillPaisa = Math.min(left, input.currentMonthBillPaisa);
    left -= paidCurrentBillPaisa;
  } else {
    // Mode 2: Due stays separate when payment equals currentMonthBillPaisa (or less)
    if (input.currentMonthBillPaisa > 0 && left <= input.currentMonthBillPaisa) {
      paidCurrentBillPaisa = left;
      left = 0;
    } else {
      // Covers current month bill + Due (or no current month bill)
      paidCurrentBillPaisa = Math.min(left, input.currentMonthBillPaisa);
      left -= paidCurrentBillPaisa;

      paidPriorDuePaisa = Math.min(left, input.priorDuePaisa);
      left -= paidPriorDuePaisa;
    }
  }

  const remainingPriorDuePaisa = Math.max(0, input.priorDuePaisa - paidPriorDuePaisa);
  const remainingCurrentBillPaisa = Math.max(0, input.currentMonthBillPaisa - paidCurrentBillPaisa);

  const monthsExtendedFromBill =
    input.currentMonthBillPaisa > 0 && remainingCurrentBillPaisa === 0 ? 1 : 0;

  const totalAdvancePool = input.existingAdvancePaisa + left;
  const adv = consumeAdvanceMonths(totalAdvancePool, input.monthlyBillPaisa);

  return {
    paidPriorDuePaisa,
    paidCurrentBillPaisa,
    addedToAdvancePaisa: left,
    remainingPriorDuePaisa,
    remainingCurrentBillPaisa,
    monthsExtendedFromBill,
    monthsExtendedFromAdvance: adv.monthsExtended,
    finalAdvancePaisa: adv.remainingAdvancePaisa,
  };
}

/**
 * Module 8.4: Billing-cycle change gap charge.
 * Changing from oldBillDay (e.g. 20th) to newBillDay (e.g. 1st) requires paying pro-rata
 * for the gap days, unless waived by the Merchant.
 */
export function computeCycleChangeGap(
  monthlyPricePaisa: number,
  oldBillDay: number,
  newBillDay: number,
  refYear: number,
  refMonth: number,
  waive = false,
): { gapDays: number; gapChargePaisa: number; waived: boolean } {
  const mDays = daysInMonth(refYear, refMonth);
  const oldClamped = clampBillDay(oldBillDay, refYear, refMonth);
  const newClamped = clampBillDay(newBillDay, refYear, refMonth);

  let gapDays = newClamped - oldClamped;
  if (gapDays < 0) gapDays += mDays;

  const gapChargePaisa = waive ? 0 : Math.round((monthlyPricePaisa * gapDays) / mDays);
  return { gapDays, gapChargePaisa, waived: waive };
}

/**
 * Module 8.3: Daily auto-expire job runs at 11:59 Asia/Dhaka (UTC+6).
 */
export function isDhakaAutoExpireTime(now: Date = new Date()): boolean {
  const dhaka = new Date(now.getTime() + 6 * 3_600_000);
  const h = dhaka.getUTCHours();
  const m = dhaka.getUTCMinutes();
  return h > 11 || (h === 11 && m >= 59);
}
