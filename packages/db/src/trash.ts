import { appendActivity, enqueue } from "./ledger.js";
import type { Tx } from "./tenant.js";

/** ownerIds: a reseller sees only the clients of these accounts. null = everybody. */
export async function listTrashedClients(tx: Tx, ownerIds: string[] | null = null) {
  return tx`SELECT c.id, c.code, c.name, c.phone, c.pppoe_username AS "pppoeUsername", c.deleted_at AS "deletedAt",
                   COALESCE(s.name, r.name) AS "ownerName"
            FROM clients c LEFT JOIN users r ON r.id = c.reseller_id LEFT JOIN users s ON s.id = c.sub_reseller_id
            WHERE c.deleted_at IS NOT NULL
              AND (${ownerIds}::uuid[] IS NULL OR c.reseller_id = ANY(${ownerIds}::uuid[]) OR c.sub_reseller_id = ANY(${ownerIds}::uuid[]))
            ORDER BY c.deleted_at DESC`;
}

export async function restoreClient(tx: Tx, tenantId: string, actorId: string | null, clientId: string, ownerIds: string[] | null = null): Promise<boolean> {
  const r = await tx`
    UPDATE clients SET deleted_at = NULL, version = version + 1 WHERE id = ${clientId} AND deleted_at IS NOT NULL
      AND (${ownerIds}::uuid[] IS NULL OR reseller_id = ANY(${ownerIds}::uuid[]) OR sub_reseller_id = ANY(${ownerIds}::uuid[]))`;
  if (!r.count) return false;
  await appendActivity(tx, tenantId, { actorId, action: "client.restored", entity: "client", entityId: clientId });
  await enqueue(tx, tenantId, "net.create", { clientId, reason: "restored" });
  return true;
}

/**
 * Permanent delete is allowed only when the client has no financial history. Money records are never
 * destroyed — such clients stay in Trash (hidden everywhere else).
 */
export async function purgeClient(tx: Tx, tenantId: string, actorId: string | null, clientId: string): Promise<"purged" | "has_history" | "not_found"> {
  const [c] = await tx<{ id: string }[]>`SELECT id FROM clients WHERE id = ${clientId} AND deleted_at IS NOT NULL FOR UPDATE`;
  if (!c) return "not_found";
  const [h] = await tx<{ n: number }[]>`
    SELECT (SELECT COUNT(*) FROM payments WHERE client_id = ${clientId})
         + (SELECT COUNT(*) FROM invoices WHERE client_id = ${clientId})
         + (SELECT COUNT(*) FROM journal_lines WHERE client_id = ${clientId})
         + (SELECT COUNT(*) FROM tickets WHERE client_id = ${clientId})
         + (SELECT COUNT(*) FROM stock_ledger WHERE client_id = ${clientId}) AS n`;
  if (Number(h!.n) > 0) return "has_history";
  await tx`DELETE FROM client_secrets WHERE client_id = ${clientId}`;
  await tx`DELETE FROM clients WHERE id = ${clientId}`;
  await appendActivity(tx, tenantId, { actorId, action: "client.purged", entity: "client", entityId: clientId });
  return "purged";
}
