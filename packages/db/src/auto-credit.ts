import { exceedsAutoCreditLimit } from "@isp/domain";
import type { Tx } from "./tenant.js";

export type AutoCreditHold = "amount_over_3x_bill" | "client_not_found";

/**
 * Guard for every path that credits Send Money without a staff member. Returns why the money must wait
 * in Unmatched Payments, or null when it may be credited. Locks the client so parallel SMS cannot slip past.
 */
export async function autoCreditHold(tx: Tx, tenantId: string, clientId: string, amountPaisa: number): Promise<AutoCreditHold | null> {
  const [c] = await tx<{ bill: string }[]>`
    SELECT GREATEST(0, p.price_paisa - c.discount_paisa) AS bill
    FROM clients c JOIN packages p ON p.id = c.package_id
    WHERE c.id = ${clientId} AND c.tenant_id = ${tenantId} AND c.deleted_at IS NULL
    FOR UPDATE OF c`;
  if (!c) return "client_not_found";
  const [recent] = await tx<{ total: string }[]>`
    SELECT COALESCE(SUM(amount_paisa), 0) AS total FROM incoming_transfers
    WHERE tenant_id = ${tenantId} AND client_id = ${clientId} AND status = 'matched'
      AND created_at > now() - interval '24 hours'`;
  return exceedsAutoCreditLimit(amountPaisa, Number(c.bill), Number(recent!.total)) ? "amount_over_3x_bill" : null;
}