import { matchTransfer, verifyBalanceChain, type DateStr } from "@isp/domain";
import { collectPaymentV2, type PaymentMethodV2 } from "./billing-v2.js";
import { appendActivity, enqueue } from "./ledger.js";
import { settleClaimForTransfer } from "./portal-claims.js";
import type { Tx } from "./tenant.js";

export interface PaySystemSmsInput {
  tenantId: string;
  provider: "bkash" | "nagad" | "rocket" | "upay" | "bank";
  accountNumber: string;
  senderId: string;
  trxId: string;
  amountPaisa: number;
  statedNewBalancePaisa?: number | null;
  senderMsisdn?: string | null;
  reference?: string | null;
  paymentDate: DateStr;
  rawPayload?: unknown;
}

/**
 * Module 8.5: Unified intake with Balance Chain fake-SMS defence.
 * Auto-activation happens ONLY when ALL pass:
 * 1. Correct sender ID
 * 2. Balance chain matches (prev_balance + amount == new_balance)
 * 3. TrxID never seen before
 * 4. Confident client match
 * Otherwise:
 * - Failed security/balance check -> "suspicious" hold (staff approve/reject in 1 click).
 * - Passed security, no confident match -> "unmatched" list (staff assign in 1 click).
 */
export async function ingestPaySystemSms(tx: Tx, input: PaySystemSmsInput) {
  // Check duplicate TrxID across incoming_transfers and payments
  const [dupTrx] = await tx<{ id: string }[]>`
    SELECT id FROM incoming_transfers WHERE tenant_id = ${input.tenantId} AND provider = ${input.provider} AND trx_id = ${input.trxId}`;
  if (dupTrx) {
    return { status: "duplicate" as const, transferId: dupTrx.id, reasonKey: "duplicate_trx_id" };
  }
  const [dupPay] = await tx<{ id: string }[]>`
    SELECT id FROM payments WHERE tenant_id = ${input.tenantId} AND method = ${input.provider} AND trx_id = ${input.trxId}`;
  if (dupPay) {
    return { status: "duplicate" as const, reasonKey: "duplicate_trx_id" };
  }

  // Balance Chain check
  const [acct] = await tx<{ id: string; sender_id: string; last_balance_paisa: string }[]>`
    SELECT id, sender_id, last_balance_paisa FROM collection_accounts
    WHERE tenant_id = ${input.tenantId} AND provider = ${input.provider} AND account_number = ${input.accountNumber}
    FOR UPDATE`;

  let securityOk = false;
  let holdReasonKey: string | null = null;
  const prevBalance = acct ? Number(acct.last_balance_paisa) : 0;

  if (!acct) {
    holdReasonKey = "unknown_collection_account";
  } else {
    const chain = verifyBalanceChain({
      expectedSenderId: acct.sender_id,
      actualSenderId: input.senderId,
      direction: "in",
      previousBalancePaisa: prevBalance,
      amountPaisa: input.amountPaisa,
      statedNewBalancePaisa: input.statedNewBalancePaisa,
    });
    if (chain.valid) {
      securityOk = true;
    } else {
      holdReasonKey = chain.reasonKey;
    }
  }

  if (!securityOk) {
    const [ins] = await tx<{ id: string }[]>`
      INSERT INTO incoming_transfers (
        tenant_id, provider, trx_id, amount_paisa, sender_msisdn, reference, status,
        channel, balance_before_paisa, balance_after_paisa, sender_id, hold_reason_key, raw_payload
      )
      VALUES (
        ${input.tenantId}, ${input.provider}, ${input.trxId}, ${input.amountPaisa},
        ${input.senderMsisdn ?? null}, ${input.reference ?? null}, 'suspicious',
        'pay_system', ${prevBalance}, ${input.statedNewBalancePaisa ?? null}, ${input.senderId},
        ${holdReasonKey}, ${tx.json((input.rawPayload ?? {}) as never)}
      )
      RETURNING id`;

    await appendActivity(tx, input.tenantId, {
      action: "payment.suspicious_hold",
      entity: "incoming_transfer",
      entityId: ins!.id,
      diff: { provider: input.provider, trxId: input.trxId, holdReasonKey },
    });

    return { status: "suspicious" as const, transferId: ins!.id, reasonKey: holdReasonKey };
  }

  // Advance balance chain
  await tx`
    UPDATE collection_accounts
    SET last_balance_paisa = ${input.statedNewBalancePaisa!}, updated_at = now()
    WHERE id = ${acct!.id}`;

  // The subscriber already submitted this TrxID in the portal: strongest possible match.
  if (input.provider === "bkash" || input.provider === "nagad") {
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO incoming_transfers (
        tenant_id, provider, trx_id, amount_paisa, sender_msisdn, reference, status,
        channel, balance_before_paisa, balance_after_paisa, sender_id, hold_reason_key, raw_payload
      )
      SELECT ${input.tenantId}, ${input.provider}, ${input.trxId}, ${input.amountPaisa},
             ${input.senderMsisdn ?? null}, ${input.reference ?? null}, 'unmatched',
             'pay_system', ${prevBalance}, ${input.statedNewBalancePaisa!}, ${input.senderId},
             NULL, ${tx.json((input.rawPayload ?? {}) as never)}
      WHERE EXISTS (
        SELECT 1 FROM portal_payment_claims
        WHERE tenant_id = ${input.tenantId} AND provider = ${input.provider}
          AND upper(trx_id) = upper(${input.trxId}) AND status = 'pending'
      )
      RETURNING id`;
    if (row) {
      const claimed = await settleClaimForTransfer(tx, input.tenantId, {
        transferId: row.id,
        provider: input.provider,
        trxId: input.trxId,
        amountPaisa: input.amountPaisa,
      });
      if (claimed) {
        await enqueue(tx, input.tenantId, "notify.sms", {
          template: "payment_confirmation",
          clientId: claimed.clientId,
          paymentId: claimed.paymentId,
        });
        return {
          status: "matched" as const,
          transferId: row.id,
          clientId: claimed.clientId,
          matchedBy: "trx_id" as const,
          paymentId: claimed.paymentId,
          reactivated: claimed.reactivated,
        };
      }
      // The billing rules refused it (blocked line, wrong amount): staff decide from the Unmatched list.
      return { status: "unmatched" as const, transferId: row.id, reasonKey: "portal_claim_needs_review" };
    }
  }

  // Matching engine: (1) username/ID in reference, (2) sender mobile, (3) exact due amount
  const candidates = await tx<{ client_id: string; pppoe_username: string; phone: string; due_paisa: string }[]>`
    SELECT id AS client_id, pppoe_username, phone, due_paisa
    FROM clients WHERE tenant_id = ${input.tenantId} AND deleted_at IS NULL`;

  const match = matchTransfer(
    {
      reference: input.reference ?? null,
      senderMsisdn: input.senderMsisdn ?? null,
      amountPaisa: input.amountPaisa,
    },
    candidates.map((c) => ({
      clientId: c.client_id,
      pppoeUsername: c.pppoe_username,
      phone: c.phone,
      duePaisa: Number(c.due_paisa),
    })),
  );

  if (match.kind === "matched") {
    const settled = await collectPaymentV2(tx, {
      tenantId: input.tenantId,
      clientId: match.clientId,
      amountPaisa: input.amountPaisa,
      method: input.provider as PaymentMethodV2,
      channel: "pay_system",
      receivingNumber: input.accountNumber,
      trxId: input.trxId,
      paymentDate: input.paymentDate,
      idempotencyKey: `paysys:${input.provider}:${input.trxId}`,
    });

    const [ins] = await tx<{ id: string }[]>`
      INSERT INTO incoming_transfers (
        tenant_id, provider, trx_id, amount_paisa, sender_msisdn, reference, status,
        client_id, matched_by, payment_id, channel, balance_before_paisa,
        balance_after_paisa, sender_id, raw_payload
      )
      VALUES (
        ${input.tenantId}, ${input.provider}, ${input.trxId}, ${input.amountPaisa},
        ${input.senderMsisdn ?? null}, ${input.reference ?? null}, 'matched',
        ${match.clientId}, ${match.by}, ${settled.paymentId}, 'pay_system',
        ${prevBalance}, ${input.statedNewBalancePaisa!}, ${input.senderId},
        ${tx.json((input.rawPayload ?? {}) as never)}
      )
      RETURNING id`;

    await enqueue(tx, input.tenantId, "notify.sms", {
      template: "payment_confirmation",
      clientId: match.clientId,
      paymentId: settled.paymentId,
    });

    return {
      status: "matched" as const,
      transferId: ins!.id,
      clientId: match.clientId,
      matchedBy: match.by,
      paymentId: settled.paymentId,
      reactivated: settled.reactivated,
    };
  }

  // Unmatched -> staff assigns in 1 click
  const [ins] = await tx<{ id: string }[]>`
    INSERT INTO incoming_transfers (
      tenant_id, provider, trx_id, amount_paisa, sender_msisdn, reference, status,
      channel, balance_before_paisa, balance_after_paisa, sender_id, hold_reason_key, raw_payload
    )
    VALUES (
      ${input.tenantId}, ${input.provider}, ${input.trxId}, ${input.amountPaisa},
      ${input.senderMsisdn ?? null}, ${input.reference ?? null}, 'unmatched',
      'pay_system', ${prevBalance}, ${input.statedNewBalancePaisa!}, ${input.senderId},
      ${match.reason}, ${tx.json((input.rawPayload ?? {}) as never)}
    )
    RETURNING id`;

  return { status: "unmatched" as const, transferId: ins!.id, reasonKey: match.reason };
}
