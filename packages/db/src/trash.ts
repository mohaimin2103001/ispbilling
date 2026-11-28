import { appendActivity, enqueue } from "./ledger.js";
import type { Tx } from "./tenant.js";

export async function listTrashedClients(tx: Tx) {
  return tx`SELECT id, code, name, phone, pppoe_username AS "pppoeUsername", deleted_at AS "deletedAt"
            FROM clients WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC`;
}

export async function restoreClient(tx: Tx, tenantId: string, actorId: string | null, clientId: string): Promise<boolean> {
  const r = await tx`UPDATE clients SET deleted_at = NULL, version = version + 1 WHERE id = ${clientId} AND deleted_at IS NOT NULL`;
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
         + (SELECT COUNT(*) FROM tickets WHERE client_id = ${clientId}) AS n`;
  if (Number(h!.n) > 0) return "has_history";
  await tx`DELETE FROM client_secrets WHERE client_id = ${clientId}`;
  await tx`DELETE FROM clients WHERE id = ${clientId}`;
  await appendActivity(tx, tenantId, { actorId, action: "client.purged", entity: "client", entityId: clientId });
  return "purged";
}
