import { matchByReference } from "@isp/domain";
import { autoCreditHold } from "./auto-credit.js";
import { collectPayment } from "./ledger.js";
import { closeClaimForPayment, normalizeTrxId, settleClaimForTransfer } from "./portal-claims.js";
import type { Tx } from "./tenant.js";

export interface TransferInput {
  provider: "bkash" | "nagad";
  trxId: string;
  senderMsisdn?: string | null;
  reference?: string | null;
  amountPaisa: number;
}

export type IngestResult =
  | { status: "duplicate" }
  | { status: "matched"; by: "username" | "mobile" | "amount" | "trx_id"; clientId: string; paymentId: string }
  | { status: "unmatched"; reason: string; transferId: string };

/**
 * Incoming send-money: a TrxID the subscriber already submitted in the portal wins; then the reference (PPPoE username / Client ID), never the phone or amount. A match within 3x the monthly bill pays the bill
 * (and reactivates an expired line via collectPayment); anything else lands in Unmatched Payments.
 * Replays are harmless: UNIQUE(tenant, provider, trx_id).
 */
export async function ingestTransfer(tx: Tx, tenantId: string, input: TransferInput): Promise<IngestResult> {
  const t = { ...input, trxId: normalizeTrxId(input.trxId) };
  const [seen] = await tx`
    SELECT 1 FROM incoming_transfers WHERE tenant_id = ${tenantId} AND provider = ${t.provider} AND upper(trx_id) = ${t.trxId}`;
  if (seen) return { status: "duplicate" };
  const ins = await tx<{ id: string }[]>`
    INSERT INTO incoming_transfers (tenant_id, provider, trx_id, sender_msisdn, reference, amount_paisa, status)
    VALUES (${tenantId}, ${t.provider}, ${t.trxId}, ${t.senderMsisdn ?? null}, ${t.reference ?? null}, ${t.amountPaisa}, 'unmatched')
    ON CONFLICT (tenant_id, provider, trx_id) DO NOTHING RETURNING id`;
  if (ins.length === 0) return { status: "duplicate" };
  const transferId = ins[0]!.id;

  const claimed = await settleClaimForTransfer(tx, tenantId, { transferId, provider: t.provider, trxId: t.trxId, amountPaisa: t.amountPaisa });
  if (claimed) return { status: "matched", by: "trx_id", clientId: claimed.clientId, paymentId: claimed.paymentId };

  const candidates = await tx<{ clientId: string; pppoeUsername: string | null; code: string | null }[]>`
    SELECT id AS "clientId", pppoe_username::text AS "pppoeUsername", code
    FROM clients WHERE tenant_id = ${tenantId} AND deleted_at IS NULL`;
  const m = matchByReference(t.reference, candidates);
  const hold = m.kind === "unmatched" ? m.reason : await autoCreditHold(tx, tenantId, m.clientId, t.amountPaisa);
  if (m.kind === "unmatched" || hold) {
    await tx`UPDATE incoming_transfers SET hold_reason_key = COALESCE(hold_reason_key, ${hold}) WHERE id = ${transferId}`;
    return { status: "unmatched", reason: m.kind === "unmatched" ? `${m.reason}@${m.step}` : hold!, transferId };
  }

  const pay = await collectPayment(tx, {
    tenantId,
    clientId: m.clientId,
    amountPaisa: t.amountPaisa,
    method: t.provider,
    trxId: t.trxId,
    idempotencyKey: `transfer:${t.provider}:${t.trxId}`,
  });
  await tx`
    UPDATE incoming_transfers SET status = 'matched', matched_by = ${m.by}, client_id = ${m.clientId}, payment_id = ${pay.paymentId}
    WHERE id = ${transferId}`;
  await closeClaimForPayment(tx, tenantId, t.provider, t.trxId, pay.paymentId, null);
  return { status: "matched", by: m.by, clientId: m.clientId, paymentId: pay.paymentId };
}

/** Staff manually assign an unmatched transfer to a client. */
export async function assignTransfer(tx: Tx, tenantId: string, actorId: string, transferId: string, clientId: string) {
  const [t] = await tx<{ provider: "bkash" | "nagad"; trx_id: string; amount_paisa: string; status: string }[]>`
    SELECT provider, trx_id, amount_paisa, status FROM incoming_transfers WHERE id = ${transferId} FOR UPDATE`;
  if (!t) throw new Error("transfer not found");
  if (t.status !== "unmatched") throw new Error("transfer already assigned");
  const pay = await collectPayment(tx, {
    tenantId,
    clientId,
    amountPaisa: Number(t.amount_paisa),
    method: t.provider,
    trxId: t.trx_id,
    collectorId: actorId,
    idempotencyKey: `transfer:${t.provider}:${t.trx_id}`,
  });
  await tx`
    UPDATE incoming_transfers SET status = 'assigned', matched_by = 'manual', client_id = ${clientId}, payment_id = ${pay.paymentId}
    WHERE id = ${transferId}`;
  await closeClaimForPayment(tx, tenantId, t.provider, t.trx_id, pay.paymentId, actorId);
  return pay;
}
