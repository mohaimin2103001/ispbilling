import { appendActivity } from "./ledger.js";
import { createItemType, StockError, type ItemCategoryKind, type Unit } from "./inventory.js";
import type { Tx } from "./tenant.js";

interface CatalogSub {
  key: string;
  name: string;
  unit?: Unit;
  tjPorts?: 2 | 4 | 8 | 10 | 12;
  splitterRatio?: "1:2" | "1:4" | "1:8" | "1:16";
}
interface CatalogCategory {
  key: string;
  name: string;
  unit: Unit;
  kind: ItemCategoryKind;
  subs: CatalogSub[];
}

const subs = (category: string, names: string[], unit?: Unit): CatalogSub[] =>
  names.map((name) => ({ key: `${category}.${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, name, ...(unit ? { unit } : {}) }));

/** What a small ISP keeps in its store room. Names only: no price and no stock, the merchant buys those in. */
export const ISP_CATALOG: CatalogCategory[] = [
  { key: "fiber", name: "Fiber Cable", unit: "meter", kind: "fiber", subs: subs("fiber", ["2 Core", "4 Core", "8 Core"]) },
  { key: "onu", name: "ONU", unit: "pcs", kind: "onu", subs: subs("onu", ["V-SOL", "BDCOM", "Huawei", "ZTE", "C-Data", "TP-Link"]) },
  { key: "patch-cord", name: "Patch Cord", unit: "pcs", kind: "general", subs: subs("patch-cord", ["SC-SC", "SC-LC", "LC-LC"]) },
  {
    key: "splitter", name: "Splitter", unit: "pcs", kind: "splitter",
    subs: (["1:2", "1:4", "1:8", "1:16"] as const).map((r) => ({ key: `splitter.${r.replace(":", "-")}`, name: r, splitterRatio: r })),
  },
  { key: "sleeve", name: "Splice Sleeve", unit: "packet", kind: "general", subs: subs("sleeve", ["40 mm", "60 mm"]) },
  {
    key: "tj-box", name: "TJ Box", unit: "pcs", kind: "tj_box",
    subs: ([2, 4, 8, 10, 12] as const).map((n) => ({ key: `tj-box.${n}`, name: `${n} Port`, tjPorts: n })),
  },
  { key: "utp", name: "UTP Cable", unit: "meter", kind: "general", subs: subs("utp", ["Cat5e", "Cat6"]) },
  { key: "connector", name: "Connector", unit: "pcs", kind: "general", subs: subs("connector", ["RJ45", "Fast Connector"]) },
  { key: "router", name: "Router", unit: "pcs", kind: "router", subs: subs("router", ["TP-Link", "Tenda", "Netis"]) },
  { key: "alcohol-pad", name: "Alcohol Pad", unit: "packet", kind: "general", subs: [] },
  { key: "fixing", name: "Fixing Material", unit: "packet", kind: "general", subs: [...subs("fixing", ["Cable Tie", "Cable Clip"]), ...subs("fixing", ["Tape"], "roll")] },
  { key: "office", name: "Office Supplies", unit: "packet", kind: "general", subs: [...subs("office", ["Tissue", "Paper"]), ...subs("office", ["Pen", "Money Receipt Book"], "pcs")] },
];

export async function catalogWithState(tx: Tx) {
  const have = new Set((await tx<{ key: string }[]>`SELECT catalog_key AS key FROM item_types WHERE catalog_key IS NOT NULL AND archived_at IS NULL`).map((r) => r.key));
  return ISP_CATALOG.map((c) => ({
    key: c.key, name: c.name, unit: c.unit, added: have.has(c.key),
    subs: c.subs.map((s) => ({ key: s.key, name: s.name, unit: s.unit ?? c.unit, added: have.has(s.key) })),
  }));
}

/** Adds the chosen lines of the ready list. An item of the same name the merchant already has is used, not doubled. */
export async function addFromCatalog(tx: Tx, tenantId: string, actorId: string | null, keys: string[]): Promise<{ added: number }> {
  const want = new Set(keys);
  const known = new Set(ISP_CATALOG.flatMap((c) => [c.key, ...c.subs.map((s) => s.key)]));
  if ([...want].some((k) => !known.has(k))) throw new StockError("catalog_line_unknown", "That line is not in the ready list", 422);
  const names: string[] = [];
  const ensure = async (key: string, name: string, parentId: string | null, make: Omit<Parameters<typeof createItemType>[2], "name" | "parentId" | "catalogKey">) => {
    const [old] = await tx<{ id: string; catalog_key: string | null; archived_at: Date | null }[]>`
      SELECT id, catalog_key, archived_at FROM item_types
      WHERE catalog_key = ${key} OR (catalog_key IS NULL AND parent_id IS NOT DISTINCT FROM ${parentId}::uuid AND lower(name) = lower(${name}))
      ORDER BY (catalog_key IS NOT NULL) DESC LIMIT 1`;
    if (old) {
      if (!old.catalog_key || old.archived_at) {
        await tx`UPDATE item_types SET catalog_key = ${key}, archived_at = NULL WHERE id = ${old.id}`;
        if (old.archived_at) {
          await tx`DELETE FROM deleted_records WHERE record_id = ${old.id}`;
          names.push(name);
        }
      }
      return old.id;
    }
    names.push(name);
    return createItemType(tx, tenantId, { ...make, name, parentId, catalogKey: key });
  };
  for (const c of ISP_CATALOG) {
    const picked = c.subs.filter((s) => want.has(s.key));
    if (!want.has(c.key) && !picked.length) continue;
    const parentId = await ensure(c.key, c.name, null, { unit: c.unit, categoryKind: c.kind });
    for (const s of picked) {
      await ensure(s.key, s.name, parentId, {
        unit: s.unit ?? c.unit, categoryKind: c.kind, tjPorts: s.tjPorts ?? null, splitterRatio: s.splitterRatio ?? null,
      });
    }
  }
  if (names.length) await appendActivity(tx, tenantId, { actorId, action: "inventory.ready_list_added", entity: "item_type", diff: { added: names } });
  return { added: names.length };
}
