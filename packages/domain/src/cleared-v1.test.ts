import { describe, expect, it } from "vitest";
import {
  allocatePaymentWithMode,
  buildResellerBaseSeries,
  computeCycleChangeGap,
  computeDateToDateRenewal,
  computeFixedDateRenewal,
  computeProRataFirstBill,
  consumeAdvanceMonths,
  convertOpticalPower,
  detectOltVendorProfile,
  diagnoseOltDownCause,
  formatClientIdFromBase,
  generateResellerPrefix,
  isWeakOpticalSignal,
  verifyBalanceChain,
} from "./index.js";

describe("Cleared Modules v1 — Money & Billing Rules", () => {
  it("computes pro-rata first bill using real month length", () => {
    // Joining Feb 15, 2026 (28-day month), billDay = 1 (next bill March 1 = 14 days)
    const pr = computeProRataFirstBill(56_000, "2026-02-15", 1);
    expect(pr.monthDays).toBe(28);
    expect(pr.days).toBe(14);
    expect(pr.amountPaisa).toBe(28_000);
    expect(pr.nextBillDate).toBe("2026-03-01");
  });

  it("Fixed-Date: late payment does NOT move bill day; early payment adds remaining days + 1 calendar month", () => {
    // Late: billDay 5, expired 2026-03-05, paid 2026-03-06 -> next disconnect 2026-04-05
    expect(computeFixedDateRenewal(5, "2026-03-06", "2026-03-05", 1)).toBe("2026-04-05");

    // Early: billDay 5, expires 2026-03-05, paid early on 2026-03-01 -> 2026-03-05 + 31 days (March) = 2026-04-05
    expect(computeFixedDateRenewal(5, "2026-03-01", "2026-03-05", 1)).toBe("2026-04-05");

    // Early in Feb (28 days): expires 2026-02-10, paid 2026-02-01 -> +28 days = 2026-03-10
    expect(computeFixedDateRenewal(10, "2026-02-01", "2026-02-10", 1)).toBe("2026-03-10");

    // 2026-12-09 Part 4: active early payment preserves cycle day; expired recharge gives full next cycle (>= 28 days, never +16 days)
    expect(computeFixedDateRenewal(5, "2026-12-20", "2026-12-30", 1)).toBe("2027-01-05");
    expect(computeFixedDateRenewal(5, "2027-01-02", "2026-12-30", 1)).toBe("2027-02-05");
    expect(computeFixedDateRenewal(5, "2026-12-20", "2026-12-10", 1)).toBe("2027-02-05");
    expect(computeFixedDateRenewal(31, "2026-01-20", "2026-01-31", 1)).toBe("2026-02-28");
    expect(computeDateToDateRenewal("2026-12-15", "2026-12-20", 1)).toBe("2027-01-20");
  });

  it("Client ID pattern formatting and reseller prefix uniqueness (Part 2)", () => {
    expect(formatClientIdFromBase("100", 1)).toBe("1001");
    expect(formatClientIdFromBase("100", 10)).toBe("1010");
    expect(formatClientIdFromBase("ANQ", 1)).toBe("ANQ1");
    expect(formatClientIdFromBase("ANQ", 10)).toBe("ANQ10");
    expect(formatClientIdFromBase("890@", 1)).toBe("890@1");
    expect(formatClientIdFromBase("890@", 2)).toBe("890@2");
    expect(formatClientIdFromBase("FM00", 1)).toBe("FM001");
    expect(formatClientIdFromBase("FM00", 10)).toBe("FM010");
    expect(formatClientIdFromBase("FM00", 100)).toBe("FM100");
    expect(formatClientIdFromBase("FM00", 1000)).toBe("FM1000");

    const taken = new Set<string>();
    const p1 = generateResellerPrefix("Himel", taken);
    expect(p1).toBe("H");
    taken.add(p1);
    const p2 = generateResellerPrefix("Hasan", taken);
    expect(p2).toBe("HS");
    expect(buildResellerBaseSeries(p1)).toBe("H100");
    expect(formatClientIdFromBase(buildResellerBaseSeries(p1), 1)).toBe("H1001");
  });

  it("Advance consumes only whole months; partial Advance never extends validity", () => {
    // Monthly bill 500 (50000 paisa), advance 550 (55000 paisa) -> consumes 500, 1 month, 50 remains
    const full = consumeAdvanceMonths(55_000, 50_000);
    expect(full).toEqual({ monthsExtended: 1, consumedPaisa: 50_000, remainingAdvancePaisa: 5_000 });

    // Partial advance 499 -> 0 months extended, 499 remains
    const partial = consumeAdvanceMonths(49_900, 50_000);
    expect(partial).toEqual({ monthsExtended: 0, consumedPaisa: 0, remainingAdvancePaisa: 49_900 });
  });

  it("Due Mode 1 clears oldest Due first; Mode 2 keeps Due separate when paying exact monthly bill", () => {
    // Prior Due = 50 (5000), Current Bill = 500 (50000), Payment = 500 (50000)
    const mode1 = allocatePaymentWithMode({
      amountPaisa: 50_000,
      dueMode: 1,
      priorDuePaisa: 5_000,
      currentMonthBillPaisa: 50_000,
      monthlyBillPaisa: 50_000,
      existingAdvancePaisa: 0,
    });
    expect(mode1.paidPriorDuePaisa).toBe(5_000);
    expect(mode1.paidCurrentBillPaisa).toBe(45_000);
    expect(mode1.remainingCurrentBillPaisa).toBe(5_000);
    expect(mode1.monthsExtendedFromBill).toBe(0);

    const mode2Exact = allocatePaymentWithMode({
      amountPaisa: 50_000,
      dueMode: 2,
      priorDuePaisa: 5_000,
      currentMonthBillPaisa: 50_000,
      monthlyBillPaisa: 50_000,
      existingAdvancePaisa: 0,
    });
    expect(mode2Exact.paidCurrentBillPaisa).toBe(50_000);
    expect(mode2Exact.paidPriorDuePaisa).toBe(0);
    expect(mode2Exact.remainingPriorDuePaisa).toBe(5_000);
    expect(mode2Exact.monthsExtendedFromBill).toBe(1);

    // Mode 2 paying bill + Due together (550) settles both
    const mode2Both = allocatePaymentWithMode({
      amountPaisa: 55_000,
      dueMode: 2,
      priorDuePaisa: 5_000,
      currentMonthBillPaisa: 50_000,
      monthlyBillPaisa: 50_000,
      existingAdvancePaisa: 0,
    });
    expect(mode2Both.remainingPriorDuePaisa).toBe(0);
    expect(mode2Both.remainingCurrentBillPaisa).toBe(0);
    expect(mode2Both.monthsExtendedFromBill).toBe(1);
  });

  it("Cycle-change gap charge (20th -> 1st) and Merchant waiver", () => {
    // April has 30 days. 20th -> 1st = 11 days gap in April (30 - 20 + 1)
    const charged = computeCycleChangeGap(60_000, 20, 1, 2026, 4, false);
    expect(charged.gapDays).toBe(11);
    expect(charged.gapChargePaisa).toBe(22_000);
    expect(charged.waived).toBe(false);

    const waived = computeCycleChangeGap(60_000, 20, 1, 2026, 4, true);
    expect(waived.gapChargePaisa).toBe(0);
    expect(waived.waived).toBe(true);
  });
});

describe("Cleared Modules v1 — OLT Optical Conversion, Down-Cause & Balance Chain", () => {
  it("auto-detects OLT brand, converts optical power, and filters invalid values", () => {
    const bdcom = detectOltVendorProfile("1.3.6.1.4.1.3320.1.1.1");
    expect(bdcom.brand).toBe("BDCOM EPON");
    expect(convertOpticalPower(-285, bdcom)).toBe(-28.5);
    expect(isWeakOpticalSignal("online", -28.5)).toBe(true);
    expect(convertOpticalPower(-500, bdcom)).toBeNull(); // <= -45 invalid
    expect(convertOpticalPower(0, bdcom)).toBeNull(); // 0 invalid

    const vsol = detectOltVendorProfile("1.3.6.1.4.1.37950.1.1.2");
    expect(vsol.brand).toBe("VSOL EPON");
    expect(convertOpticalPower(10, vsol)).toBe(-20); // 10 uW -> -20 dBm
  });

  it("diagnoses OLT down cause without guessing", () => {
    expect(
      diagnoseOltDownCause({
        oltReachable: true,
        onuStatus: "dying_gasp",
        totalOnusOnPon: 8,
        offlineNoDyingGaspOnPon: 0,
        nearestOfflineDistanceMeters: 200,
      }),
    ).toEqual({ causeKey: "power_off", confidence: "confirmed" });

    expect(
      diagnoseOltDownCause({
        oltReachable: true,
        onuStatus: "los",
        totalOnusOnPon: 6,
        offlineNoDyingGaspOnPon: 4,
        nearestOfflineDistanceMeters: 340,
      }),
    ).toEqual({ causeKey: "fiber_cut", confidence: "confirmed", cutLocationHintMeters: 340 });
  });

  it("verifies Balance Chain for Pay System fake-SMS defence", () => {
    expect(
      verifyBalanceChain({
        expectedSenderId: "bKash",
        actualSenderId: "bKash",
        direction: "in",
        previousBalancePaisa: 100_000,
        amountPaisa: 50_000,
        statedNewBalancePaisa: 150_000,
      }),
    ).toEqual({ valid: true });

    expect(
      verifyBalanceChain({
        expectedSenderId: "bKash",
        actualSenderId: "bKash",
        direction: "in",
        previousBalancePaisa: 100_000,
        amountPaisa: 50_000,
        statedNewBalancePaisa: 999_999,
      }),
    ).toEqual({ valid: false, reasonKey: "balance_chain_mismatch" });
  });
});
