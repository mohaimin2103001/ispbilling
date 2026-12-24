import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { activityText, knowsAction } from "./activityText.ts";

const root = join(import.meta.dirname, "..", "..", "..");
const files = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : f.endsWith(".ts") ? [join(d, f)] : []));
/** Records of the AutoNovaQ console, which merchants never see. */
const CONSOLE = /^(admin|announcement|merchant|messaging|plan)\.|^(ticket\.answered|user\.(enabled|disabled))$/;

test("every action the server writes down has a name in both languages", () => {
  const missing = new Set<string>();
  for (const f of [...files(join(root, "apps/api/src")), ...files(join(root, "packages/db/src"))]) {
    for (const m of readFileSync(f, "utf8").matchAll(/action: (?:[^"\n]{1,60}\? )?"([a-z_]+\.[a-z_.0-9]+)"(?: : "([a-z_]+\.[a-z_.0-9]+)")?/g)) {
      for (const a of [m[1], m[2]]) if (a && !CONSOLE.test(a) && !knowsAction(a)) missing.add(a);
    }
  }
  assert.deepEqual([...missing], []);
});

test("one language at a time", () => {
  assert.equal(activityText("client.line_disabled", "en"), "Client: line off");
  assert.equal(activityText("client.line_disabled", "bn"), "ক্লায়েন্ট: লাইন বন্ধ");
});
