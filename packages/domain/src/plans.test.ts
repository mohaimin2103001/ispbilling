import { describe, expect, it } from "vitest";
import { detectOltVendorProfile } from "./olt.js";
import { creditDays, isValidSlug, normalizeBdMobile, planCyclePaisa, planMonthlyPaisa, slidingCapacity, slugFromName } from "./plans.js";

describe("plans", () => {
  it("prices each kind of plan", () => {
    expect(planMonthlyPaisa({ pricing: "free", pricePaisa: 0 }, null)).toBe(0);
    expect(planMonthlyPaisa({ pricing: "flat", pricePaisa: 150_000 }, 200)).toBe(150_000);
    expect(planMonthlyPaisa({ pricing: "sliding", pricePaisa: 250_000 }, 1000)).toBe(250_000);
    expect(planMonthlyPaisa({ pricing: "sliding", pricePaisa: 250_000 }, 10)).toBe(250_000);
    expect(planMonthlyPaisa({ pricing: "sliding", pricePaisa: 250_000 }, 5000)).toBe(1_000_000);
    expect(planMonthlyPaisa({ pricing: "custom", pricePaisa: 0 }, 9000)).toBeNull();
    expect(planCyclePaisa(150_000, "yearly")).toBe(1_500_000);
  });

  it("a bigger capacity never costs less", () => {
    let last = 0;
    for (let n = 1000; n <= 50_000; n += 100) {
      const p = planMonthlyPaisa({ pricing: "sliding", pricePaisa: 250_000 }, n)!;
      expect(p).toBeGreaterThanOrEqual(last);
      last = p;
    }
  });

  it("rounds capacity and keeps the value of unused days", () => {
    expect(slidingCapacity(1)).toBe(1000);
    expect(slidingCapacity(1001)).toBe(1100);
    expect(slidingCapacity(9e9)).toBe(50_000);
    expect(creditDays(20, 150_000, 250_000)).toBe(12);
    expect(creditDays(20, 0, 250_000)).toBe(0);
    expect(creditDays(-3, 150_000, 250_000)).toBe(0);
  });

  it("checks sub-addresses and phone numbers", () => {
    expect(slugFromName("Rajshahi Net & Co.")).toBe("rajshahi-net-co");
    expect(slugFromName("রাজশাহী নেট")).toBe("");
    for (const bad of ["ab", "-abc", "abc-", "a--b", "admin", "Abc", "a b"]) expect(isValidSlug(bad)).toBe(false);
    expect(isValidSlug("net-24")).toBe(true);
    expect(normalizeBdMobile("০১৭১২-৩৪৫৬৭৮")).toBe("+8801712345678");
    expect(normalizeBdMobile("+8801912345678")).toBe("+8801912345678");
    for (const bad of ["01212345678", "0171234567", "+14155550100", ""]) expect(normalizeBdMobile(bad)).toBeNull();
  });
});

describe("OLT maker from its id", () => {
  it("compares whole numbers and prefers the longest match", () => {
    expect(detectOltVendorProfile("1.3.6.1.4.1.3320.1.216").key).toBe("bdcom_epon");
    expect(detectOltVendorProfile("1.3.6.1.4.1.3320.1.2.9").key).toBe("bdcom_gpon");
    expect(detectOltVendorProfile(".1.3.6.1.4.1.25355.1.1").key).toBe("corelink_epon");
    expect(detectOltVendorProfile("1.3.6.1.4.1.34592.1.3").key).toBe("cdata_epon");
    expect(detectOltVendorProfile("1.3.6.1.4.1.33201.1").key).toBe("generic_if_mib");
    expect(detectOltVendorProfile(null).key).toBe("generic_if_mib");
  });
});
