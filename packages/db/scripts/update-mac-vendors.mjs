/**
 * Rebuilds data/mac-vendors.tsv, the list that turns a MAC address into its maker's name.
 * Source: the IEEE registry as published by Wireshark for automated download (updated weekly; do not fetch more often).
 *
 *   node packages/db/scripts/update-mac-vendors.mjs            fetch the current list
 *   node packages/db/scripts/update-mac-vendors.mjs manuf.txt  use a copy already on disk
 *
 * migrate() loads the file into the mac_vendors table whenever it has changed.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE = "https://www.wireshark.org/download/automated/data/manuf";
const out = join(dirname(fileURLToPath(import.meta.url)), "..", "data", "mac-vendors.tsv");

const text = process.argv[2]
  ? readFileSync(process.argv[2], "utf8")
  : await fetch(SOURCE).then((r) => {
      if (!r.ok) throw new Error(`${SOURCE}: HTTP ${r.status}`);
      return r.text();
    });

const names = new Map();
for (const line of text.split(/\r?\n/)) {
  if (!line || line.startsWith("#")) continue;
  const [block, , full] = line.split("\t").map((x) => x.trim());
  const [mac, bits = "24"] = (block ?? "").split("/");
  // IEEE gives out blocks of 24, 28 and 36 bits. "Private" owners asked not to be named.
  if (!["24", "28", "36"].includes(bits) || !full || /^private$/i.test(full)) continue;
  const prefix = mac.replace(/[^0-9a-f]/gi, "").toUpperCase().slice(0, Number(bits) / 4);
  if (prefix.length === Number(bits) / 4) names.set(prefix, full.replace(/\s+/g, " "));
}
if (names.size < 30_000) throw new Error(`Only ${names.size} makers found: the source format has changed, nothing was written`);

const rows = [...names].sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, n]) => `${p}\t${n}`);
writeFileSync(out, `# MAC address blocks and their owners (IEEE registry, via ${SOURCE})\n${rows.join("\n")}\n`);
console.log(`${names.size} makers written to ${out}`);
