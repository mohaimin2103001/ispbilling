import { normalizeBdPhone, renderTemplate, smsInfo } from "@isp/domain";
import { appendActivity, enqueue } from "./ledger.js";
import type { Tx } from "./tenant.js";

/** Vendor action: add SMS credit (the vendor sells it). Always an audited, positive amount. */
export async function topUpSmsWallet(tx: Tx, tenantId: string, amountPaisa: number, reason = "topup") {
  if (!Number.isInteger(amountPaisa) || amountPaisa <= 0) throw new RangeError("top-up must be a positive integer (paisa)");
  const [w] = await tx<{ balance_paisa: string }[]>`
    INSERT INTO sms_wallets (tenant_id, balance_paisa) VALUES (${tenantId}, ${amountPaisa})
    ON CONFLICT (tenant_id) DO UPDATE SET balance_paisa = sms_wallets.balance_paisa + ${amountPaisa}
    RETURNING balance_paisa`;
  await tx`INSERT INTO sms_wallet_txns (tenant_id, delta_paisa, reason) VALUES (${tenantId}, ${amountPaisa}, ${reason})`;
  return Number(w!.balance_paisa);
}

export async function walletBalance(tx: Tx): Promise<{ balancePaisa: number; ratePaisa: number }> {
  const [w] = await tx<{ balance_paisa: string; rate_paisa: number }[]>`SELECT balance_paisa, rate_paisa FROM sms_wallets`;
  return { balancePaisa: Number(w?.balance_paisa ?? 0), ratePaisa: w?.rate_paisa ?? 0 };
}

export interface SendSms {
  to: string;
  body: string;
  clientId?: string | null;
}

/**
 * Queue an SMS and debit the wallet in the same transaction. Cost = exact segments (Bangla = UCS-2,
 * 70/67 chars) × rate. Refuses when credit is insufficient; the CHECK constraint is the last line of defence.
 */
export async function queueSms(tx: Tx, tenantId: string, m: SendSms) {
  const phone = normalizeBdPhone(m.to);
  if (!phone) throw new Error("invalid Bangladeshi mobile number");
  const info = smsInfo(m.body);
  if (info.segments === 0) throw new Error("empty message");

  const [w] = await tx<{ balance_paisa: string; rate_paisa: number; low_balance_paisa: string }[]>`
    SELECT balance_paisa, rate_paisa, low_balance_paisa FROM sms_wallets WHERE tenant_id = ${tenantId} FOR UPDATE`;
  if (!w) throw new Error("insufficient SMS balance");
  const cost = info.segments * w.rate_paisa;
  if (Number(w.balance_paisa) < cost) throw new Error("insufficient SMS balance");

  const [msg] = await tx<{ id: string }[]>`
    INSERT INTO sms_messages (tenant_id, client_id, to_phone, body, encoding, segments, cost_paisa)
    VALUES (${tenantId}, ${m.clientId ?? null}, ${phone}, ${m.body}, ${info.encoding}, ${info.segments}, ${cost}) RETURNING id`;
  const newBal = Number(w.balance_paisa) - cost;
  await tx`UPDATE sms_wallets SET balance_paisa = ${newBal} WHERE tenant_id = ${tenantId}`;
  await tx`INSERT INTO sms_wallet_txns (tenant_id, delta_paisa, reason, ref_id) VALUES (${tenantId}, ${-cost}, 'sms_sent', ${msg!.id})`;
  await enqueue(tx, tenantId, "sms.deliver", { messageId: msg!.id });
  const lowNow = newBal <= Number(w.low_balance_paisa) && Number(w.balance_paisa) > Number(w.low_balance_paisa);
  if (lowNow) await enqueue(tx, tenantId, "notify.telegram", { event: "sms_low_balance", balancePaisa: newBal });
  return { id: msg!.id, segments: info.segments, encoding: info.encoding, costPaisa: cost, balancePaisa: newBal, lowBalance: lowNow };
}

/** Delivery report says failed → refund the cost exactly once. */
export async function markSmsFailed(tx: Tx, tenantId: string, messageId: string): Promise<boolean> {
  const [m] = await tx<{ cost_paisa: string; status: string }[]>`SELECT cost_paisa, status FROM sms_messages WHERE id = ${messageId} FOR UPDATE`;
  if (!m || m.status === "failed") return false;
  await tx`UPDATE sms_messages SET status = 'failed' WHERE id = ${messageId}`;
  await tx`UPDATE sms_wallets SET balance_paisa = balance_paisa + ${m.cost_paisa} WHERE tenant_id = ${tenantId}`;
  await tx`INSERT INTO sms_wallet_txns (tenant_id, delta_paisa, reason, ref_id) VALUES (${tenantId}, ${m.cost_paisa}, 'refund_failed', ${messageId})`;
  return true;
}

export async function markSmsSent(tx: Tx, messageId: string) {
  await tx`UPDATE sms_messages SET status = 'sent' WHERE id = ${messageId} AND status = 'queued'`;
}

export const DEFAULT_SMS_TEMPLATES: Record<string, string> = {
  bill_reminder: "প্রিয় {name}, আপনার মাসিক বিল {monthly_bill} টাকা এবং বকেয়া {due_amount} টাকা। মেয়াদ {expiry}। ধন্যবাদ।",
  expire_notice: "প্রিয় {name}, আপনার লাইনের মেয়াদ শেষ হয়েছে। বকেয়া {due_amount} টাকা পরিশোধ করে সংযোগ চালু করুন।",
  payment_confirmation: "প্রিয় {name}, পরিশোধিত {paid_amount} টাকা পেয়েছি। বর্তমান বকেয়া {due_amount} টাকা। ধন্যবাদ।",
};

export const SMS_TEMPLATE_VARIABLES = [
  { key: "name", sample: "রহিম উদ্দিন", bnDesc: "ক্লায়েন্টের নাম" },
  { key: "paid_amount", sample: "৮০০", bnDesc: "ক্লায়েন্ট প্রকৃতপক্ষে যে টাকা পরিশোধ করেছেন (Paid Amount)" },
  { key: "monthly_bill", sample: "৮০০", bnDesc: "প্যাকেজের মাসিক বিল (Monthly Bill)" },
  { key: "due_amount", sample: "২০০", bnDesc: "বর্তমান বকেয়া পরিমাণ (Due Amount)" },
  { key: "expiry", sample: "১০ জানু ২০২৭", bnDesc: "মেয়াদ শেষের তারিখ (Expire Date)" },
] as const;

export async function sendTemplated(tx: Tx, tenantId: string, key: string, clientId: string, vars: Record<string, string | number>) {
  const [t] = await tx<{ body: string }[]>`SELECT body FROM sms_templates WHERE key = ${key}`;
  const [c] = await tx<{ phone: string; name: string; due_paisa: string }[]>`
    SELECT phone, name, due_paisa FROM clients WHERE id = ${clientId}`;
  if (!c) throw new Error("client not found");
  const normalizedVars: Record<string, string | number> = {
    name: c.name,
    due_amount: vars["due_amount"] ?? vars["due"] ?? Math.round(Number(c.due_paisa ?? 0) / 100),
    paid_amount: vars["paid_amount"] ?? vars["amount"] ?? "",
    monthly_bill: vars["monthly_bill"] ?? "",
    ...vars,
  };
  const body = renderTemplate(t?.body ?? DEFAULT_SMS_TEMPLATES[key] ?? key, normalizedVars);
  const r = await queueSms(tx, tenantId, { to: c.phone, body, clientId });
  await appendActivity(tx, tenantId, { action: "sms.queued", entity: "client", entityId: clientId, diff: { key, segments: r.segments } });
  return r;
}
