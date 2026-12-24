import type postgres from "postgres";
import { appendActivity } from "./ledger.js";
import type { Tx } from "./tenant.js";

/**
 * One trash for every section. `keepDeleted` is called just before a DELETE and stores the full rows;
 * `restoreDeleted` puts them back with the same ids, so everything that pointed at them fits again.
 */
export const TRASH_TABLES = [
  "packages", "router_ppp_profiles", "routers", "reseller_packages", "olts", "olt_onus",
  "pops", "zones", "areas", "splitter_boxes",
  "tickets", "field_schedules",
  "assets", "asset_movements", "asset_maintenance", "asset_categories",
  "users", "employee_roles",
  "expenses", "expense_categories", "bank_transactions", "cash_entries",
  "coupons", "hotspot_packages", "portal_offers", "portal_bulletins", "agent_extensions", "ai_kb_entries", "send_money_numbers",
  "item_types", "inventory_categories", "store_products",
  "sms_templates", "message_gateways", "pbx_settings", "payment_gateways",
] as const;
export type TrashTable = (typeof TRASH_TABLES)[number];

export type TrashSection =
  | "packages" | "mikrotik" | "olt" | "places" | "tickets" | "schedule" | "assets" | "inventory"
  | "employees" | "accounts" | "hotspot" | "sms" | "callcenter" | "app" | "vouchers" | "settings";

type Piece = { table: TrashTable; row: Record<string, unknown> } | { table: TrashTable; id: string; reset: Record<string, unknown> };

const known = new Set<string>(TRASH_TABLES);
const ident = (name: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`bad identifier: ${name}`);
  return `"${name}"`;
};
const tableName = (name: string) => {
  if (!known.has(name)) throw new Error(`${name} has no trash`);
  return ident(name);
};

export interface KeepDeleted {
  section: TrashSection;
  table: TrashTable;
  id: string;
  name: string;
  /** rows that go away with it: every row of `table` whose `column` is this id */
  children?: { table: TrashTable; column: string }[];
  /** other single rows that go away with it */
  also?: { table: TrashTable; ids: string[] }[];
  /** set when the row is only hidden, not deleted: what to write to show it again */
  reset?: Record<string, unknown>;
}

export async function keepDeleted(tx: Tx, tenantId: string, actorId: string | null, k: KeepDeleted): Promise<string> {
  const content: Piece[] = [];
  const add = async (table: TrashTable, column: string, ids: string[]) => {
    const rows = await tx.unsafe<{ row: Record<string, unknown> }[]>(
      `SELECT to_jsonb(t) AS row FROM ${tableName(table)} t WHERE t.${ident(column)} = ANY($1::uuid[])`, [ids]);
    for (const r of rows) content.push({ table, row: r.row });
  };
  if (k.reset) content.push({ table: k.table, id: k.id, reset: k.reset });
  // What the row points at comes first, then the row itself, then what points at it.
  for (const a of k.also ?? []) await add(a.table, "id", a.ids);
  if (!k.reset) await add(k.table, "id", [k.id]);
  for (const c of k.children ?? []) await add(c.table, c.column, [k.id]);
  const [r] = await tx<{ id: string }[]>`
    INSERT INTO deleted_records (tenant_id, section, kind, record_id, name, content, deleted_by)
    VALUES (${tenantId}, ${k.section}, ${k.table}, ${k.id}, ${k.name}, ${tx.json(content as never)}, ${actorId})
    RETURNING id`;
  return r!.id;
}

export interface DeletedItem {
  id: string;
  section: TrashSection;
  kind: string;
  name: string;
  deletedAt: string;
  deletedByName: string | null;
}

export function listDeleted(tx: Tx, sections: TrashSection[], onlyBy: string | null = null) {
  return tx<DeletedItem[]>`
    SELECT d.id, d.section, d.kind, d.name, d.deleted_at AS "deletedAt", u.name AS "deletedByName"
    FROM deleted_records d LEFT JOIN users u ON u.id = d.deleted_by
    WHERE d.section = ANY(${sections}) AND (${onlyBy}::uuid IS NULL OR d.deleted_by = ${onlyBy}::uuid)
    ORDER BY d.deleted_at DESC LIMIT 2000`;
}

export type RestoreResult = "ok" | "not_found" | "taken" | "parent_gone";

/** Run inside its own transaction: on "taken" or "parent_gone" nothing was changed. */
export async function restoreDeleted(tx: Tx, tenantId: string, actorId: string, id: string): Promise<RestoreResult> {
  const [d] = await tx<{ section: string; kind: string; record_id: string; name: string; content: Piece[] }[]>`
    SELECT section, kind, record_id, name, content FROM deleted_records WHERE id = ${id} FOR UPDATE`;
  if (!d) return "not_found";
  try {
    await (tx as unknown as postgres.TransactionSql).savepoint(async (sp) => {
      for (const p of d.content) {
        const table = tableName(p.table);
        if ("reset" in p) {
          const cols = Object.keys(p.reset);
          const r = await sp.unsafe(
            `UPDATE ${table} t SET ${cols.map((c) => `${ident(c)} = r.${ident(c)}`).join(", ")}
             FROM jsonb_populate_record(NULL::${table}, $1::text::jsonb) r WHERE t.id = $2::uuid`,
            [JSON.stringify(p.reset), p.id]);
          if (!r.count) throw Object.assign(new Error("gone"), { code: "23503" });
        } else {
          const cols = Object.keys(p.row).map(ident).join(", ");
          await sp.unsafe(
            `INSERT INTO ${table} (${cols}) SELECT ${cols} FROM jsonb_populate_record(NULL::${table}, $1::text::jsonb)`,
            [JSON.stringify(p.row)]);
        }
      }
    });
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "23505") return "taken";
    if (code === "23503") return "parent_gone";
    throw e;
  }
  await tx`DELETE FROM deleted_records WHERE id = ${id}`;
  await appendActivity(tx, tenantId, { actorId, action: "trash.restored", entity: d.kind, entityId: d.record_id, diff: { name: d.name, section: d.section } });
  return "ok";
}

export async function purgeDeleted(tx: Tx, tenantId: string, actorId: string, id: string): Promise<boolean> {
  const [d] = await tx<{ kind: string; record_id: string; name: string }[]>`
    DELETE FROM deleted_records WHERE id = ${id} RETURNING kind, record_id, name`;
  if (!d) return false;
  await appendActivity(tx, tenantId, { actorId, action: "trash.purged", entity: d.kind, entityId: d.record_id, diff: { name: d.name } });
  return true;
}
