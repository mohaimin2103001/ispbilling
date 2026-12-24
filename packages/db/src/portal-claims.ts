import { dhakaToday } from "@isp/domain";
import type postgres from "postgres";
import { autoCreditHold } from "./auto-credit.js";
import { collectPaymentV2, rechargeClientV2 } from "./billing-v2.js";
import { appendActivity } from "./ledger.js";
import type { Tx } from "./tenant.js";

export type ClaimProvider = "bkash" | "nagad";
export type ClaimPayMode = "recharge" | "due";

const MAX_PENDING_PER_CLIENT = 3;

export class ClaimError extends Error {
  constructor(public code: "duplicate" | "too_many" | "not_found" | "closed" | "settle_failed", message: string) {
    super(message);
  }
}

interface ClaimRow {
  id: string;
  client_id: string;
  pay_mode: ClaimPayMode;
  provider: ClaimProvider;
  trx_id: string;
  sender_number: string | null;
  claimed_amount_paisa: string;
  status: string;
}

export interface SettledClaim {
  claimId: string;
  clientId: string;
  paymentId: string;
  amountPaidPaisa: number;
  newExpiresOn: string | null;
  newDuePaisa: number;
  reactivated: boolean;
}

export const normalizeTrxId = (s: string) => s.trim().toUpperCase();

/** Payments collected without a staff member are recorded under the merchant owner's name. */
async function ownerId(tx: Tx, tenantId: string): Promise<string> {
  const [o] = await tx<{ id: string }[]>`
    SELECT id FROM users WHERE tenant_id = ${tenantId} AND role = 'merchant' AND active ORDER BY created_at LIMIT 1`;
  if (!o) throw new Error("merchant owner not configured");
  return o.id;
}

/** Money is confirmed: write the payment and close the claim. Throws when the billing rules refuse it. */
async function settle(
  tx: Tx,
  tenantId: string,
  c: ClaimRow,
  amountPaisa: number,
  o: { status: "approved" | "matched"; actorId: string | null },
): Promise<SettledClaim> {
  const collectorId = o.actorId ?? (await ownerId(tx, tenantId));
  const today = dhakaToday();
  const key = `portal-claim:${c.id}`;
  let out: Omit<SettledClaim, "claimId" | "clientId" | "amountPaidPaisa">;
  if (c.pay_mode === "due") {
    const r = await collectPaymentV2(tx, {
      tenantId,
      clientId: c.client_id,
      amountPaisa,
      method: c.provider,
      channel: "pay_system",
      collectorId,
      trxId: c.trx_id,
      paymentDate: today,
      idempotencyKey: key,
      mode: "due",
    });
    out = { paymentId: r.paymentId, newExpiresOn: r.newExpiresOn, newDuePaisa: r.remainingDuePaisa, reactivated: r.reactivated };
  } else {
    const r = (await rechargeClientV2(tx, {
      tenantId,
      clientId: c.client_id,
      collectorId,
      billingMonth: today.slice(0, 7),
      paymentMethodUi: c.provider === "nagad" ? "nagad_personal" : "bkash_personal",
      paidAmountPaisa: amountPaisa,
      trxId: c.trx_id,
      senderNumber: c.sender_number,
      paymentDate: today,
      idempotencyKey: key,
    })) as { paymentId: string; newExpiresOn: string | null; newDuePaisa: number; reactivated: boolean };
    out = { paymentId: r.paymentId, newExpiresOn: r.newExpiresOn, newDuePaisa: r.newDuePaisa, reactivated: Boolean(r.reactivated) };
  }
  await tx`
    UPDATE portal_payment_claims
    SET status = ${o.status}, payment_id = ${out.paymentId}, reviewed_by = ${o.actorId}, reviewed_at = now()
    WHERE id = ${c.id}`;
  await appendActivity(tx, tenantId, {
    actorId: o.actorId,
    action: `portal_claim.${o.status}`,
    entity: "client",
    entityId: c.client_id,
    diff: { claimId: c.id, trxId: c.trx_id, provider: c.provider, amountPaisa, claimedPaisa: Number(c.claimed_amount_paisa) },
  });
  return { claimId: c.id, clientId: c.client_id, amountPaidPaisa: amountPaisa, ...out };
}

/** Same, but a refusal (over the 3x-bill limit, blocked line, amount too small…) rolls back only this step and returns null. */
async function trySettle(tx: Tx, ...args: [string, ClaimRow, number, string]): Promise<SettledClaim | null> {
  const [tenantId, claim, amountPaisa, transferId] = args;
  const hold = await autoCreditHold(tx, tenantId, claim.client_id, amountPaisa);
  if (hold) {
    await tx`UPDATE incoming_transfers SET hold_reason_key = ${hold} WHERE id = ${transferId}`;
    return null;
  }
  try {
    return (await (tx as unknown as postgres.TransactionSql).savepoint((sp) =>
      settle(sp as unknown as Tx, tenantId, claim, amountPaisa, { status: "matched", actorId: null }),
    )) as SettledClaim;
  } catch {
    return null;
  }
}

/**
 * Subscriber says "I sent money, here is my TrxID". Recharges at once only if that TrxID has already
 * arrived as real incoming money; otherwise it waits for the webhook or for staff.
 */
export async function submitPortalClaim(
  tx: Tx,
  p: {
    tenantId: string;
    clientId: string;
    provider: ClaimProvider;
    trxId: string;
    senderNumber?: string | null;
    payMode: ClaimPayMode;
    amountPaisa: number;
  },
): Promise<{ status: "paid"; payment: SettledClaim } | { status: "pending"; claimId: string }> {
  const trxId = normalizeTrxId(p.trxId);
  // Serialises claims, webhooks and staff approvals of the same TrxID.
  await lockTrx(tx, p.tenantId, p.provider, trxId);

  const [used] = await tx`
    SELECT 1 FROM payments WHERE tenant_id = ${p.tenantId} AND method = ${p.provider} AND upper(trx_id) = ${trxId}`;
  if (used) throw new ClaimError("duplicate", "This TrxID has already been used");
  const [live] = await tx<{ id: string; client_id: string }[]>`
    SELECT id, client_id FROM portal_payment_claims
    WHERE provider = ${p.provider} AND upper(trx_id) = ${trxId} AND status <> 'rejected'`;
  if (live) {
    if (live.client_id === p.clientId) return { status: "pending", claimId: live.id };
    throw new ClaimError("duplicate", "This TrxID has already been used");
  }
  const [cnt] = await tx<{ n: number }[]>`
    SELECT COUNT(*)::int AS n FROM portal_payment_claims WHERE client_id = ${p.clientId} AND status = 'pending'`;
  if ((cnt?.n ?? 0) >= MAX_PENDING_PER_CLIENT) {
    throw new ClaimError("too_many", "Your earlier payments are still being checked. Please contact support");
  }

  const [claim] = await tx<ClaimRow[]>`
    INSERT INTO portal_payment_claims (tenant_id, client_id, pay_mode, provider, trx_id, sender_number, claimed_amount_paisa)
    VALUES (${p.tenantId}, ${p.clientId}, ${p.payMode}, ${p.provider}, ${trxId}, ${p.senderNumber?.trim() || null}, ${p.amountPaisa})
    RETURNING id, client_id, pay_mode, provider, trx_id, sender_number, claimed_amount_paisa, status`;
  await appendActivity(tx, p.tenantId, {
    actorId: null,
    action: "portal_claim.submitted",
    entity: "client",
    entityId: p.clientId,
    diff: { claimId: claim!.id, trxId, provider: p.provider, payMode: p.payMode, claimedPaisa: p.amountPaisa },
  });

  const [transfer] = await tx<{ id: string; amount_paisa: string }[]>`
    SELECT id, amount_paisa FROM incoming_transfers
    WHERE provider = ${p.provider} AND upper(trx_id) = ${trxId} AND status = 'unmatched' FOR UPDATE`;
  if (transfer) {
    const paid = await trySettle(tx, p.tenantId, claim!, Number(transfer.amount_paisa), transfer.id);
    if (paid) {
      await linkTransfer(tx, transfer.id, paid);
      return { status: "paid", payment: paid };
    }
  }
  return { status: "pending", claimId: claim!.id };
}

const lockTrx = (tx: Tx, tenantId: string, provider: string, trxId: string) =>
  tx`SELECT pg_advisory_xact_lock(hashtextextended(${`trx:${tenantId}:${provider}:${normalizeTrxId(trxId)}`}, 0))`;

async function linkTransfer(tx: Tx, transferId: string, paid: SettledClaim) {
  await tx`
    UPDATE incoming_transfers
    SET status = 'matched', matched_by = 'trx_id', client_id = ${paid.clientId}, payment_id = ${paid.paymentId}
    WHERE id = ${transferId}`;
}

/** Real money arrived. If a subscriber already claimed this TrxID, that is the strongest possible match. */
export async function settleClaimForTransfer(
  tx: Tx,
  tenantId: string,
  t: { transferId: string; provider: string; trxId: string; amountPaisa: number },
): Promise<SettledClaim | null> {
  const claim = await pendingClaimByTrx(tx, tenantId, t.provider, t.trxId);
  if (!claim) return null;
  const paid = await trySettle(tx, tenantId, claim, t.amountPaisa, t.transferId);
  if (paid) await linkTransfer(tx, t.transferId, paid);
  return paid;
}

async function pendingClaimByTrx(tx: Tx, tenantId: string, provider: string, trxId: string) {
  await lockTrx(tx, tenantId, provider, trxId);
  const [claim] = await tx<ClaimRow[]>`
    SELECT id, client_id, pay_mode, provider, trx_id, sender_number, claimed_amount_paisa, status
    FROM portal_payment_claims
    WHERE tenant_id = ${tenantId} AND provider = ${provider} AND upper(trx_id) = ${normalizeTrxId(trxId)} AND status = 'pending'
    FOR UPDATE`;
  return claim ?? null;
}

/** Staff assigned the money by hand, so the waiting claim for the same TrxID is done too. */
export async function closeClaimForPayment(tx: Tx, tenantId: string, provider: string, trxId: string, paymentId: string, actorId: string | null) {
  const claim = await pendingClaimByTrx(tx, tenantId, provider, trxId);
  if (!claim) return;
  await tx`
    UPDATE portal_payment_claims SET status = ${actorId ? "approved" : "matched"}, payment_id = ${paymentId}, reviewed_by = ${actorId}, reviewed_at = now()
    WHERE id = ${claim.id}`;
}

/** Staff checked their bKash/Nagad statement and typed the amount that really arrived. */
export async function approvePortalClaim(tx: Tx, tenantId: string, actorId: string, claimId: string, amountPaisa: number): Promise<SettledClaim> {
  const claim = await openClaim(tx, claimId);
  await lockTrx(tx, tenantId, claim.provider, claim.trx_id);
  const paid = await settle(tx, tenantId, claim, amountPaisa, { status: "approved", actorId });
  await tx`
    UPDATE incoming_transfers SET status = 'assigned', matched_by = 'manual', client_id = ${paid.clientId}, payment_id = ${paid.paymentId}
    WHERE provider = ${claim.provider} AND upper(trx_id) = ${normalizeTrxId(claim.trx_id)} AND status = 'unmatched'`;
  return paid;
}

export async function rejectPortalClaim(tx: Tx, tenantId: string, actorId: string, claimId: string, note: string) {
  const claim = await openClaim(tx, claimId);
  await tx`
    UPDATE portal_payment_claims SET status = 'rejected', reviewed_by = ${actorId}, review_note = ${note}, reviewed_at = now()
    WHERE id = ${claimId}`;
  await appendActivity(tx, tenantId, {
    actorId,
    action: "portal_claim.rejected",
    entity: "client",
    entityId: claim.client_id,
    diff: { claimId, trxId: claim.trx_id, note },
  });
}

async function openClaim(tx: Tx, claimId: string): Promise<ClaimRow> {
  const [claim] = await tx<ClaimRow[]>`
    SELECT id, client_id, pay_mode, provider, trx_id, sender_number, claimed_amount_paisa, status
    FROM portal_payment_claims WHERE id = ${claimId} FOR UPDATE`;
  if (!claim) throw new ClaimError("not_found", "Payment claim not found");
  if (claim.status !== "pending") throw new ClaimError("closed", "This payment claim is already closed");
  return claim;
}
