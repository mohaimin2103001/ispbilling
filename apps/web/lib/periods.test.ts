import assert from "node:assert/strict";
import { test } from "node:test";
import { reportPeriods } from "./periods.ts";

test("Quarters end on their real last day and go back over the year", () => {
  const q = reportPeriods("quarter", "en", "2026-12-24");
  assert.equal(q.length, 8);
  assert.deepEqual(q[0], { key: "2026-Q4", to: "2026-12-31", label: "Q4 2026 (Oct–Dec)" });
  assert.equal(q[1]!.to, "2026-09-30");
  assert.equal(q[4]!.key, "2025-Q4");
});

test("Months know February, and Bangla uses Bangla numbers", () => {
  const m = reportPeriods("month", "en", "2028-02-10");
  assert.deepEqual([m[0]!.to, m[1]!.key, m[2]!.key], ["2028-02-29", "2028-01", "2027-12"]);
  assert.match(reportPeriods("month", "bn", "2026-12-24")[0]!.label, /২০২৬/);
  assert.deepEqual(reportPeriods("all", "en"), []);
});
