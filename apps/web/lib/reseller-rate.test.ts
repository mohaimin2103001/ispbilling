import assert from "node:assert/strict";
import { test } from "node:test";
import { splitPrice } from "./reseller-rate.ts";

test("The merchant's share of one month: fixed, percent, for all packages, or of the collection", () => {
  assert.deepEqual(splitPrice(52_500, "package", 0, { type: "fixed", value: 120 }), { above: 12_000, reseller: 40_500 });
  assert.deepEqual(splitPrice(52_500, "package", 0, { type: "percent", value: 35 }), { above: 18_375, reseller: 34_125 });
  assert.deepEqual(splitPrice(52_500, "global", 40), { above: 21_000, reseller: 31_500 });
  assert.deepEqual(splitPrice(52_500, "collection", 45), { above: 23_625, reseller: 28_875 });
  assert.deepEqual(splitPrice(52_500, "none", 45, { type: "fixed", value: 120 }), { above: 0, reseller: 52_500 });
});

test("A rate above the price shows the loss instead of hiding it", () => {
  assert.deepEqual(splitPrice(10_000, "package", 0, { type: "fixed", value: 120 }), { above: 12_000, reseller: -2_000 });
});
