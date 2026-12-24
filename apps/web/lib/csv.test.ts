import assert from "node:assert/strict";
import { test } from "node:test";
import { csvText } from "./csv.ts";

test("quotes cells, keeps numbers, and never lets a name run as a formula", () => {
  assert.equal(csvText([["রহিম \"R\"", 500, null], ["=1+1", "+8801711000001", "-25.5"]]), '"রহিম ""R""","500",""\r\n"\'=1+1","+8801711000001","-25.5"');
});
