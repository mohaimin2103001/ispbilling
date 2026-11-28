import { describe, expect, it } from "vitest";
import {
  addDays,
  allocatePayment,
  classifyDownCause,
  clampBillDay,
  computeInvoice,
  dhakaToday,
  expiryDate,
  formatBDT,
  isBillDay,
  matchTransfer,
  nextBillDate,
  normalizeBdPhone,
  planReconcile,
  renderTemplate,
  slaStatus,
  smsInfo,
  vendorMonthlyBill,
} from "./index.js";

describe("money", () => {
  it("formats with lakh grouping", () => {
    expect(formatBDT(123_456_700)).toBe("৳12,34,567");
    expect(formatBDT(150_000)).toBe("৳1,500");
    expect(formatBDT(99, { decimals: true })).toBe("৳0.99");
  });
});

describe("fixed-day billing", () => {
  it("clamps bill day in short months", () => {
    expect(clampBillDay(31, 2026, 4)).toBe(30);
    expect(clampBillDay(31, 2026, 2)).toBe(28);
    expect(clampBillDay(31, 2028, 2)).toBe(29);
  });
  it("next bill date rolls over month and year", () => {
    expect(nextBillDate(10, "2026-11-28")).toBe("2026-12-10");
    expect(nextBillDate(10, "2026-12-28")).toBe("2027-01-10");
    expect(nextBillDate(31, "2026-03-31")).toBe("2026-04-30");
  });
  it("detects bill day with clamping", () => {
    expect(isBillDay(31, "2026-04-30")).toBe(true);
    expect(isBillDay(31, "2026-04-29")).toBe(false);
  });
  it("paying late does not move the date; promise date extends expiry", () => {
    expect(expiryDate(10, "2026-11-10", 2)).toBe("2026-12-12");
    expect(expiryDate(10, "2026-11-10", 2, "2026-12-20")).toBe("2026-12-20");
    expect(expiryDate(10, "2026-11-10", 2, "2026-12-01")).toBe("2026-12-12");
  });
  it("dhakaToday uses UTC+6, so 18:00 UTC is already tomorrow in Dhaka", () => {
    expect(dhakaToday(new Date("2026-12-09T17:59:00Z"))).toBe("2026-12-09");
    expect(dhakaToday(new Date("2026-12-09T18:00:00Z"))).toBe("2026-12-10");
    expect(dhakaToday(new Date("2026-12-31T20:00:00Z"))).toBe("2027-01-01");
  });
  it("addDays crosses boundaries", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });
  it("invoice applies discount, connection fee, carried due and advance", () => {
    const t = computeInvoice({
      packageFee: 80_000,
      permanentDiscount: 10_000,
      connectionFee: 50_000,
      carriedDue: 20_000,
      advanceBalance: 30_000,
    });
    expect(t).toEqual({ gross: 140_000, advanceApplied: 30_000, payable: 110_000 });
  });
  it("allocates payments FIFO, remainder is advance", () => {
    const r = allocatePayment(250, [
      { id: "b", duePaisa: 100, period: "2026-11-10" },
      { id: "a", duePaisa: 100, period: "2026-10-10" },
    ]);
    expect(r.allocations).toEqual([
      { invoiceId: "a", amount: 100 },
      { invoiceId: "b", amount: 100 },
    ]);
    expect(r.advance).toBe(50);
  });
});

describe("vendor pricing", () => {
  const taka = (p: number) => p / 100;
  it("matches the spec reference points", () => {
    expect(taka(vendorMonthlyBill(1))).toBe(1500);
    expect(taka(vendorMonthlyBill(500))).toBe(1500);
    expect(taka(vendorMonthlyBill(510))).toBe(1530);
    expect(taka(vendorMonthlyBill(1000))).toBe(2500);
    expect(taka(vendorMonthlyBill(3000))).toBe(6300);
    expect(taka(vendorMonthlyBill(5000))).toBe(10_000);
  });
  it("uses ৳2 until 10k, then ৳1 only for the extra clients", () => {
    expect(taka(vendorMonthlyBill(7500))).toBe(15_000);
    expect(taka(vendorMonthlyBill(10_000))).toBe(20_000);
    expect(taka(vendorMonthlyBill(12_000))).toBe(22_000);
    expect(taka(vendorMonthlyBill(20_000))).toBe(30_000);
  });
  it("the bill never falls as clients grow (1..50,000)", () => {
    let prev = 0;
    for (let n = 1; n <= 50_000; n++) {
      const b = vendorMonthlyBill(n);
      expect(b).toBeGreaterThanOrEqual(prev);
      prev = b;
    }
  });
});

describe("payment matcher", () => {
  const c = [
    { clientId: "1", pppoeUsername: "rahim01", phone: "+8801711111111", duePaisa: 80_000 },
    { clientId: "2", pppoeUsername: "karim02", phone: "+8801722222222", duePaisa: 80_000 },
  ];
  it("normalizes BD phone formats", () => {
    expect(normalizeBdPhone("01711111111")).toBe("+8801711111111");
    expect(normalizeBdPhone("+880 1711-111111")).toBe("+8801711111111");
    expect(normalizeBdPhone("12345")).toBeNull();
  });
  it("prefers username, then mobile, then amount", () => {
    expect(matchTransfer({ reference: "RAHIM01", amountPaisa: 1 }, c)).toMatchObject({ by: "username", clientId: "1" });
    expect(matchTransfer({ senderMsisdn: "01722222222", amountPaisa: 1 }, c)).toMatchObject({ by: "mobile", clientId: "2" });
  });
  it("never guesses on ambiguous amount", () => {
    expect(matchTransfer({ amountPaisa: 80_000 }, c)).toEqual({ kind: "unmatched", reason: "ambiguous", step: "amount" });
    expect(matchTransfer({ amountPaisa: 5 }, c)).toMatchObject({ kind: "unmatched", reason: "no_candidate" });
  });
});

describe("reconcile planner", () => {
  const managed = (u: string, profile = "p10", disabled = false) => ({ username: u, profile, disabled, comment: `isp:${u}:1` });
  it("creates new users and auto-heals missing ones", () => {
    const plan = planReconcile(
      [
        { username: "new", profile: "p10", disabled: false, everSynced: false },
        { username: "gone", profile: "p10", disabled: false, everSynced: true },
      ],
      [],
      { autoHeal: true },
    );
    expect(plan.ops).toEqual([
      { type: "create", username: "new", autoHeal: false },
      { type: "create", username: "gone", autoHeal: true },
    ]);
  });
  it("does not heal when auto-heal is off", () => {
    const plan = planReconcile([{ username: "gone", profile: "p", disabled: false, everSynced: true }], [], { autoHeal: false });
    expect(plan.ops).toEqual([]);
    expect(plan.missingNotHealed).toEqual(["gone"]);
  });
  it("never touches unmanaged secrets", () => {
    const plan = planReconcile([], [{ username: "legacy", profile: "x", disabled: false, comment: "" }], { autoHeal: true });
    expect(plan.ops).toEqual([]);
    expect(plan.unmanaged).toEqual(["legacy"]);
  });
  it("syncs profile and disabled state", () => {
    const plan = planReconcile(
      [
        { username: "a", profile: "p20", disabled: true, everSynced: true },
        { username: "b", profile: "p10", disabled: false, everSynced: true },
      ],
      [managed("a", "p10"), managed("b", "p10", true)],
      { autoHeal: true },
    );
    expect(plan.ops).toEqual([
      { type: "set_profile", username: "a", from: "p10", to: "p20" },
      { type: "disable", username: "a" },
      { type: "enable", username: "b" },
    ]);
  });
  it("trips the circuit breaker on a mass disable", () => {
    const desired = Array.from({ length: 100 }, (_, i) => ({ username: `u${i}`, profile: "p", disabled: true, everSynced: true }));
    const actual = desired.map((d) => managed(d.username, "p"));
    const plan = planReconcile(desired, actual, { autoHeal: true });
    expect(plan.breaker.tripped).toBe(true);
  });
});

describe("sms segments", () => {
  it("counts GSM-7", () => {
    expect(smsInfo("a".repeat(160))).toMatchObject({ encoding: "GSM-7", segments: 1 });
    expect(smsInfo("a".repeat(161))).toMatchObject({ segments: 2 });
  });
  it("counts Bangla as UCS-2 (70/67)", () => {
    expect(smsInfo("আপনার বিল বাকি")).toMatchObject({ encoding: "UCS-2", segments: 1 });
    expect(smsInfo("ক".repeat(70)).segments).toBe(1);
    expect(smsInfo("ক".repeat(71)).segments).toBe(2);
    expect(smsInfo("ক".repeat(135)).segments).toBe(3);
  });
  it("renders templates and leaves unknown vars visible", () => {
    expect(renderTemplate("Hi {name}, due {due} {oops}", { name: "Rahim", due: 800 })).toBe("Hi Rahim, due 800 {oops}");
  });
});

describe("down cause and SLA", () => {
  it("classifies", () => {
    const base = { onuState: "los" as const, ponPortUp: true, pppoeUp: false, ponLosCount: 0 };
    expect(classifyDownCause({ ...base, ponPortUp: false })).toBe("olt_port_down");
    expect(classifyDownCause({ ...base, onuState: "dying_gasp" })).toBe("onu_power_off");
    expect(classifyDownCause({ ...base, ponLosCount: 5 })).toBe("fiber_cut_los");
    expect(classifyDownCause(base)).toBe("drop_fiber_los");
    expect(classifyDownCause({ ...base, onuState: "online" })).toBe("cable_unplugged");
  });
  it("tracks SLA state and requires hours", () => {
    const h = 3_600_000;
    expect(slaStatus(0, 4, 1 * h).state).toBe("ok");
    expect(slaStatus(0, 4, 3 * h).state).toBe("warning");
    expect(slaStatus(0, 4, 5 * h).state).toBe("breached");
    expect(() => slaStatus(0, 0, 0)).toThrow();
  });
});
