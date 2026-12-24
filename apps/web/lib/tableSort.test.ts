import assert from "node:assert/strict";
import { test } from "node:test";
import { compareSort, sortValue, type SortDir } from "./tableSort.ts";

const sorted = (list: string[], dir: SortDir = "asc") => [...list].sort((a, b) => compareSort(sortValue(a), sortValue(b), dir));

test("sorts what cells show, in both languages", () => {
  assert.deepEqual(sorted(["10", "9", "1,200", "—"]), ["9", "10", "1,200", "—"]);
  assert.deepEqual(sorted(["৳ ১,২০০", "৳ ৫০০", "৳ ২০"]), ["৳ ২০", "৳ ৫০০", "৳ ১,২০০"]);
  assert.deepEqual(sorted(["2 Feb 2027", "10 Dec 2026, 09:30", "10 Dec 2026, 08:15"]), ["10 Dec 2026, 08:15", "10 Dec 2026, 09:30", "2 Feb 2027"]);
  assert.deepEqual(sorted(["২ ফেব্রু ২০২৭", "১০ ডিসে ২০২৬", "৩ মে ২০২৬"]), ["৩ মে ২০২৬", "১০ ডিসে ২০২৬", "২ ফেব্রু ২০২৭"]);
  assert.deepEqual(sorted(["10 Dec 2026, 1:05 PM", "10 Dec 2026, 12:30 AM", "10 Dec 2026, 11:59 AM"]), ["10 Dec 2026, 12:30 AM", "10 Dec 2026, 11:59 AM", "10 Dec 2026, 1:05 PM"]);
  assert.deepEqual(sorted(["৩:৩৭ PM", "১২:১০ PM", "৯:০০ AM"]), ["৯:০০ AM", "১২:১০ PM", "৩:৩৭ PM"]);
  assert.deepEqual(sorted(["2h 5m", "50m", "1d 0h"]), ["50m", "2h 5m", "1d 0h"]);
  assert.deepEqual(sorted(["১ দিন ০ ঘণ্টা", "২ ঘণ্টা ৫ মি.", "৫০ মিনিট"]), ["৫০ মিনিট", "২ ঘণ্টা ৫ মি.", "১ দিন ০ ঘণ্টা"]);
  assert.deepEqual(sorted(["2 GB", "900 MB", "1.5 TB"]), ["900 MB", "2 GB", "1.5 TB"]);
  assert.deepEqual(sorted(["-27.5 dBm", "-19.2 dBm"]), ["-27.5 dBm", "-19.2 dBm"]);
  assert.deepEqual(sorted(["EPON0/1:10", "EPON0/1:9", "10.0.0.10", "10.0.0.9"]), ["10.0.0.9", "10.0.0.10", "EPON0/1:9", "EPON0/1:10"]);
  assert.deepEqual(sorted(["CUST-10", "CUST-9", "cust-1"]), ["cust-1", "CUST-9", "CUST-10"]);
});

test("empty cells stay last in both directions", () => {
  assert.deepEqual(sorted(["—", "5", "", "7"], "desc"), ["7", "5", "—", ""]);
});
