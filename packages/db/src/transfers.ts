import { matchTransfer, type MatchCandidate } from "@isp/domain";
import { collectPayment } from "./ledger.js";
import { closeClaimForPayment, settleClaimForTransfer } from "./portal-claims.js";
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
 * Incoming send-money: a TrxID the subscriber already submitted in the portal wins; then reference username → mobile → amount. A unique match pays the bill
 * (and reactivates an expired line via collectPayment); anything else lands in Unmatched Payments.
 * Replays are harmless: UNIQUE(tenant, provider, trx_id).
 */
export async function ingestTransfer(tx: Tx, tenantId: string, t: TransferInput): Promise<IngestResult> {
  const ins = await tx<{ id: string }[]>`
    INSERT INTO incoming_transfers (tenant_id, provider, trx_id, sender_msisdn, reference, amount_paisa, status)
    VALUES (${tenantId}, ${t.provider}, ${t.trxId}, ${t.senderMsisdn ?? null}, ${t.reference ?? null}, ${t.amountPaisa}, 'unmatched')
    ON CONFLICT (tenant_id, provider, trx_id) DO NOTHING RETURNING id`;
  if (ins.length === 0) return { status: "duplicate" };
  const transferId = ins[0]!.id;

  const claimed = await settleClaimForTransfer(tx, tenantId, { transferId, provider: t.provider, trxId: t.trxId, amountPaisa: t.amountPaisa });
  if (claimed) return { status: "matched", by: "trx_id", clientId: claimed.clientId, paymentId: claimed.paymentId };

  const rows = await tx<{ id: string; pppoe_username: string; phone: string; due_paisa: string }[]>`
    SELECT id, pppoe_username::text, phone, due_paisa FROM clients WHERE deleted_at IS NULL`;
  const candidates: MatchCandidate[] = rows.map((r) => ({
    clientId: r.id,
    pppoeUsername: r.pppoe_username,
    phone: r.phone,
    duePaisa: Number(r.due_paisa),
  }));

  const m = matchTransfer(
    { reference: t.reference ?? null, senderMsisdn: t.senderMsisdn ?? null, amountPaisa: t.amountPaisa },
    candidates,
  );
  if (m.kind === "unmatched") return { status: "unmatched", reason: `${m.reason}@${m.step}`, transferId };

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
