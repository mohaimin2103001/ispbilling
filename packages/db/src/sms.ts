import { normalizeBdPhone, renderTemplate, smsInfo } from "@isp/domain";
import { appendActivity, enqueue } from "./ledger.js";
import { callGateway, openConfig, sendVars } from "./message-gateway.js";
import { unwrapDekFromMaster } from "./seed-helpers.js";
import { tenantTx, type Sql, type Tx } from "./tenant.js";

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

export const DEFAULT_SMS_RATE_PAISA = 40;
export const DEFAULT_VOICE_RATE_PAISA = 60;

/* ───────── Which gateway a message leaves by, and what it costs ───────── */

export interface MessageRoute {
  /** "platform": our gateway, paid from the balance. "own": the merchant's gateway, nothing to do with our balance. */
  source: "platform" | "own";
  gatewayId: string | null;
  name: string | null;
  /** False when our gateway has not been set up yet. */
  ready: boolean;
  /** Per SMS part, or per voice pulse. */
  ratePaisa: number;
  pulseSec: number;
}

export async function messageRoute(tx: Tx, tenantId: string, channel: "sms" | "voice"): Promise<MessageRoute> {
  const [r] = await tx<{ gateway_id: string | null; own_name: string | null; our_name: string | null; sms_rate: number; voice_rate: number; pulse: number }[]>`
    SELECT r.gateway_id, g.name AS own_name, pg.name AS our_name, p.sms_rate_paisa AS sms_rate, p.voice_rate_paisa AS voice_rate, p.voice_pulse_sec AS pulse
    FROM platform_message_prices p
    LEFT JOIN message_routes r ON r.tenant_id = ${tenantId} AND r.channel = ${channel}
    LEFT JOIN message_gateways g ON g.id = r.gateway_id
    LEFT JOIN platform_message_gateways pg ON pg.channel = ${channel} AND pg.enabled`;
  const own = Boolean(r!.gateway_id);
  return {
    source: own ? "own" : "platform",
    gatewayId: r!.gateway_id,
    name: own ? r!.own_name : r!.our_name,
    ready: own || r!.our_name !== null,
    ratePaisa: own ? 0 : channel === "sms" ? r!.sms_rate : r!.voice_rate,
    pulseSec: r!.pulse,
  };
}

export async function walletBalance(tx: Tx): Promise<{
  balancePaisa: number;
  ratePaisa: number;
  voiceRatePaisa: number;
  voicePulseSec: number;
  voiceEnabled: boolean;
  textSpentPaisa: number;
  voiceSpentPaisa: number;
}> {
  const [w] = await tx<{ balance_paisa: string }[]>`SELECT balance_paisa FROM sms_wallets`;
  const [price] = await tx<{ sms: number; voice: number; pulse: number }[]>`
    SELECT sms_rate_paisa AS sms, voice_rate_paisa AS voice, voice_pulse_sec AS pulse FROM platform_message_prices`;
  const [vc] = await tx<{ voice_enabled: boolean }[]>`SELECT voice_enabled FROM sms_voice_configs`;
  const [spent] = await tx<{ text_spent: string; voice_spent: string }[]>`
    SELECT COALESCE(SUM(CASE WHEN reason IN ('sms_sent', 'refund_failed') THEN -delta_paisa ELSE 0 END), 0)::text AS text_spent,
           COALESCE(SUM(CASE WHEN reason IN ('voice_sent', 'refund_voice') THEN -delta_paisa ELSE 0 END), 0)::text AS voice_spent
    FROM sms_wallet_txns`;
  return {
    balancePaisa: Number(w?.balance_paisa ?? 0),
    ratePaisa: price!.sms,
    voiceRatePaisa: price!.voice,
    voicePulseSec: price!.pulse,
    voiceEnabled: Boolean(vc?.voice_enabled),
    textSpentPaisa: Math.max(0, Number(spent?.text_spent ?? 0)),
    voiceSpentPaisa: Math.max(0, Number(spent?.voice_spent ?? 0)),
  };
}

/** Takes the price of a message from the balance (nothing for the merchant's own gateway). Refuses rather than going below zero. */
async function charge(tx: Tx, tenantId: string, route: MessageRoute, cost: number, reason: "sms_sent" | "voice_sent"): Promise<{ balance: number; low: boolean; book: (refId: string) => Promise<void> }> {
  const what = reason === "sms_sent" ? "SMS" : "voice";
  if (!route.ready) throw new MessageError("sms_not_ready", `the ${what} gateway is not set up yet`);
  if (route.source === "own") return { balance: (await walletRow(tx, tenantId)).balance, low: false, book: async () => {} };
  const w = await walletRow(tx, tenantId, true);
  if (w.balance < cost || w.balance <= 0) throw new MessageError("sms_no_balance", `insufficient ${what} balance`);
  const balance = w.balance - cost;
  await tx`UPDATE sms_wallets SET balance_paisa = ${balance} WHERE tenant_id = ${tenantId}`;
  return {
    balance,
    low: balance <= w.low && w.balance > w.low,
    book: async (refId) => { await tx`INSERT INTO sms_wallet_txns (tenant_id, delta_paisa, reason, ref_id) VALUES (${tenantId}, ${-cost}, ${reason}, ${refId})`; },
  };
}

async function walletRow(tx: Tx, tenantId: string, lock = false): Promise<{ balance: number; low: number }> {
  const [w] = await tx<{ balance_paisa: string; low_balance_paisa: string }[]>`
    SELECT balance_paisa, low_balance_paisa FROM sms_wallets WHERE tenant_id = ${tenantId} ${lock ? tx`FOR UPDATE` : tx``}`;
  return { balance: Number(w?.balance_paisa ?? 0), low: Number(w?.low_balance_paisa ?? 0) };
}

/** A refusal the screens can translate by its code. */
export class MessageError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export interface SendSms {
  to: string;
  body: string;
  clientId?: string | null;
  createdBy?: string | null;
}

/**
 * Queue an SMS and debit the wallet in the same transaction. Cost = exact segments (Bangla = UCS-2,
 * 70/67 chars) × the platform's price; nothing when the merchant's own gateway is used.
 */
export async function queueSms(tx: Tx, tenantId: string, m: SendSms) {
  const phone = normalizeBdPhone(m.to);
  if (!phone) throw new MessageError("sms_bad_number", "invalid Bangladeshi mobile number");
  const info = smsInfo(m.body);
  if (info.segments === 0) throw new MessageError("sms_empty", "empty message");
  const route = await messageRoute(tx, tenantId, "sms");
  const cost = info.segments * route.ratePaisa;
  const paid = await charge(tx, tenantId, route, cost, "sms_sent");
  const [msg] = await tx<{ id: string }[]>`
    INSERT INTO sms_messages (tenant_id, client_id, to_phone, body, encoding, segments, cost_paisa, gateway_source, gateway_id, created_by)
    VALUES (${tenantId}, ${m.clientId ?? null}, ${phone}, ${m.body}, ${info.encoding}, ${info.segments}, ${cost}, ${route.source}, ${route.gatewayId}, ${m.createdBy ?? null}) RETURNING id`;
  await paid.book(msg!.id);
  if (paid.low) await enqueue(tx, tenantId, "notify.telegram", { event: "sms_low_balance", balancePaisa: paid.balance });
  return { id: msg!.id, segments: info.segments, encoding: info.encoding, costPaisa: cost, balancePaisa: paid.balance, lowBalance: paid.low, source: route.source };
}

export interface BulkSms { clientId: string; phone: string; body: string }

/** The same rule as one SMS, for many people at once: all of them or none. A batch id counts once. */
export async function queueSmsBatch(tx: Tx, tenantId: string, batchId: string, createdBy: string | null, list: BulkSms[]) {
  const [seen] = await tx`SELECT 1 FROM sms_messages WHERE batch_id = ${batchId} LIMIT 1`;
  if (seen) throw new MessageError("sms_already_sent", "this bulk SMS was already sent");
  const route = await messageRoute(tx, tenantId, "sms");
  const rows = list.map((m) => {
    const info = smsInfo(m.body);
    return { client_id: m.clientId, to_phone: m.phone, body: m.body, encoding: info.encoding, segments: info.segments, cost_paisa: info.segments * route.ratePaisa };
  });
  const cost = rows.reduce((a, r) => a + r.cost_paisa, 0);
  const paid = await charge(tx, tenantId, route, cost, "sms_sent");
  await tx`
    INSERT INTO sms_messages (tenant_id, client_id, to_phone, body, encoding, segments, cost_paisa, gateway_source, gateway_id, created_by, batch_id)
    SELECT ${tenantId}, r.client_id, r.to_phone, r.body, r.encoding, r.segments, r.cost_paisa, ${route.source}, ${route.gatewayId}, ${createdBy}, ${batchId}
    FROM jsonb_to_recordset(${tx.json(rows as never)}) AS r(client_id uuid, to_phone text, body text, encoding text, segments int, cost_paisa bigint)`;
  await paid.book(batchId);
  if (paid.low) await enqueue(tx, tenantId, "notify.telegram", { event: "sms_low_balance", balancePaisa: paid.balance });
  return { people: rows.length, segments: rows.reduce((a, r) => a + r.segments, 0), costPaisa: cost, balancePaisa: paid.balance, source: route.source };
}

export interface VoiceQuote { route: MessageRoute; audioUrl: string | null; audioName: string; durationSec: number; pulses: number; costPaisa: number; problem: "voice_off" | "voice_no_audio" | "sms_not_ready" | null }

/** What one voice message would cost with the recording that is saved now. */
export async function quoteVoice(tx: Tx, tenantId: string): Promise<VoiceQuote> {
  const route = await messageRoute(tx, tenantId, "voice");
  const [vc] = await tx<{ voice_enabled: boolean; audio_mode: string; audio_filename: string | null; audio_duration_sec: number | null; audio_token: string | null; audio_base: string | null; audio_ref: string | null }[]>`
    SELECT voice_enabled, audio_mode, audio_filename, audio_duration_sec, audio_token, audio_base, audio_ref FROM sms_voice_configs WHERE tenant_id = ${tenantId}`;
  const uploaded = vc?.audio_mode === "uploaded" && vc.audio_token && vc.audio_base;
  // A link cannot be measured, so it is only for the merchant's own gateway, where we charge nothing.
  const linked = vc?.audio_mode === "link" && route.source === "own" && vc.audio_ref;
  const audioUrl = uploaded ? `${vc.audio_base}/v1/public/voice-audio/${vc.audio_token}` : linked ? vc.audio_ref : null;
  const durationSec = uploaded ? vc.audio_duration_sec ?? 0 : 0;
  const pulses = durationSec ? Math.ceil(durationSec / route.pulseSec) : 0;
  return {
    route, audioUrl, durationSec, pulses,
    audioName: uploaded ? vc.audio_filename ?? "" : vc?.audio_ref ?? "",
    costPaisa: pulses * route.ratePaisa,
    problem: !vc?.voice_enabled ? "voice_off" : !route.ready ? "sms_not_ready" : !audioUrl || (route.source === "platform" && !durationSec) ? "voice_no_audio" : null,
  };
}

export async function queueVoiceSms(
  tx: Tx,
  tenantId: string,
  actorId: string | null,
  v: {
    to: string;
    recipientName?: string | null;
    clientId?: string | null;
    resellerId?: string | null;
    triggerType: "manual" | "before_expiry" | "after_expiry" | "due_voice" | "reseller_voice";
  },
) {
  const phone = normalizeBdPhone(v.to);
  if (!phone) throw new MessageError("sms_bad_number", "invalid Bangladeshi mobile number");
  const q = await quoteVoice(tx, tenantId);
  if (q.problem) throw new MessageError(q.problem, q.problem === "voice_off" ? "voice SMS is disabled" : q.problem === "voice_no_audio" ? "save a recording first" : "the voice gateway is not set up yet");
  const paid = await charge(tx, tenantId, q.route, q.costPaisa, "voice_sent");
  const [log] = await tx<{ id: string }[]>`
    INSERT INTO sms_voice_logs (tenant_id, client_id, reseller_id, to_phone, recipient_name, trigger_type, audio_source, duration_sec, pulses, cost_paisa, status, gateway_source, gateway_id, audio_url)
    VALUES (${tenantId}, ${v.clientId ?? null}, ${v.resellerId ?? null}, ${phone}, ${v.recipientName ?? null}, ${v.triggerType}, ${q.audioName}, ${q.durationSec}, ${q.pulses}, ${q.costPaisa}, 'queued',
            ${q.route.source}, ${q.route.gatewayId}, ${q.audioUrl})
    RETURNING id`;
  await paid.book(log!.id);
  await appendActivity(tx, tenantId, {
    actorId,
    action: "sms.voice_queued",
    entity: "voice_sms",
    entityId: log!.id,
    diff: { to: phone, triggerType: v.triggerType, costPaisa: q.costPaisa, gateway: q.route.source },
  });
  return { id: log!.id, costPaisa: q.costPaisa, balancePaisa: paid.balance, audioSource: q.audioName, source: q.route.source };
}

/* ───────── Delivery ───────── */

const TABLES = {
  sms: { table: "sms_messages", refund: "refund_failed", spent: "sms_sent" },
  voice: { table: "sms_voice_logs", refund: "refund_voice", spent: "voice_sent" },
} as const;
const MAX_TRIES = 4;

/**
 * Hands waiting messages of one merchant to their gateway. The row is marked "sending" and committed first, and the call
 * runs outside any transaction, so a slow company never holds a lock. A message that may have reached the company
 * is never sent a second time; one that surely did not is tried again, then refunded.
 */
export async function deliverMessages(sql: Sql, tenantId: string, kek: Buffer, limit = 20): Promise<{ sent: number; failed: number; retried: number }> {
  const out = { sent: 0, failed: 0, retried: 0 };
  for (const channel of ["sms", "voice"] as const) {
    const tb = TABLES[channel];
    const work = await tenantTx(sql, { tenantId }, async (tx) => {
      const lost = await tx<{ id: string }[]>`
        SELECT id FROM ${tx(tb.table)} WHERE tenant_id = ${tenantId} AND status = 'sending' AND gateway_source IS NOT NULL AND next_try_at < now() - interval '5 minutes' LIMIT 100`;
      for (const l of lost) await failMessage(tx, tenantId, channel, l.id, "stopped while sending");
      const rows = await tx<{ id: string; to_phone: string; text: string; unicode: boolean; gateway_source: "platform" | "own"; gateway_id: string | null; attempts: number }[]>`
        UPDATE ${tx(tb.table)} m SET status = 'sending', attempts = attempts + 1, next_try_at = now()
        WHERE id IN (SELECT id FROM ${tx(tb.table)} WHERE tenant_id = ${tenantId} AND status = 'queued' AND gateway_source IS NOT NULL AND next_try_at <= now()
                     ORDER BY created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
        RETURNING id, to_phone, ${channel === "sms" ? tx`body AS text, encoding = 'UCS-2' AS unicode` : tx`audio_url AS text, false AS unicode`}, gateway_source, gateway_id, attempts`;
      if (!rows.length) return null;
      const own = [...new Set(rows.flatMap((r) => (r.gateway_id ? [r.gateway_id] : [])))];
      const gateways = await tx<{ id: string; config_enc: Buffer }[]>`SELECT id, config_enc FROM message_gateways WHERE id = ANY(${own}::uuid[])`;
      const [ours] = await tx<{ config_enc: Buffer }[]>`SELECT config_enc FROM platform_message_gateways WHERE channel = ${channel} AND enabled`;
      return { rows, gateways, ours, dek: own.length ? await unwrapDekFromMaster(tx, tenantId, kek) : null };
    });
    if (!work) continue;
    for (const r of work.rows) {
      const blob = r.gateway_source === "own" ? work.gateways.find((g) => g.id === r.gateway_id)?.config_enc : work.ours?.config_enc;
      let answer = { ok: false, note: "the gateway was removed", notReached: false };
      if (blob) {
        try {
          const cfg = openConfig(blob, r.gateway_source === "own" ? work.dek! : kek);
          answer = await callGateway(cfg, sendVars(r.to_phone, channel === "sms" ? { message: r.text, unicode8: r.unicode ? "8" : "", id: r.id } : { audio: r.text, id: r.id }));
        } catch {
          answer = { ok: false, note: "the gateway settings cannot be read", notReached: false };
        }
      }
      await tenantTx(sql, { tenantId }, async (tx) => {
        if (answer.ok) {
          await tx`UPDATE ${tx(tb.table)} SET status = 'sent', sent_at = now(), fail_reason = NULL WHERE id = ${r.id} AND status = 'sending'`;
          out.sent++;
        } else if (answer.notReached && r.attempts < MAX_TRIES) {
          await tx`UPDATE ${tx(tb.table)} SET status = 'queued', fail_reason = ${answer.note}, next_try_at = now() + make_interval(secs => ${30 * 2 ** r.attempts}) WHERE id = ${r.id} AND status = 'sending'`;
          out.retried++;
        } else {
          // Our own gateway's answer is not the merchant's business; it is kept short.
          await failMessage(tx, tenantId, channel, r.id, r.gateway_source === "own" ? answer.note : "the gateway did not accept it");
          out.failed++;
        }
      });
    }
  }
  return out;
}

async function failMessage(tx: Tx, tenantId: string, channel: "sms" | "voice", id: string, reason: string | null): Promise<boolean> {
  const tb = TABLES[channel];
  const [m] = await tx<{ cost_paisa: string; status: string }[]>`SELECT cost_paisa, status FROM ${tx(tb.table)} WHERE id = ${id} FOR UPDATE`;
  if (!m || m.status === "failed") return false;
  await tx`UPDATE ${tx(tb.table)} SET status = 'failed', fail_reason = ${reason} WHERE id = ${id}`;
  if (Number(m.cost_paisa) > 0) {
    await tx`UPDATE sms_wallets SET balance_paisa = balance_paisa + ${m.cost_paisa} WHERE tenant_id = ${tenantId}`;
    await tx`INSERT INTO sms_wallet_txns (tenant_id, delta_paisa, reason, ref_id) VALUES (${tenantId}, ${m.cost_paisa}, ${tb.refund}, ${id})`;
  }
  return true;
}

/** Delivery report says failed → refund the cost exactly once. */
export const markSmsFailed = (tx: Tx, tenantId: string, messageId: string): Promise<boolean> => failMessage(tx, tenantId, "sms", messageId, null);

export async function markSmsSent(tx: Tx, messageId: string) {
  await tx`UPDATE sms_messages SET status = 'sent' WHERE id = ${messageId} AND status = 'queued'`;
}

export const DEFAULT_SMS_TEMPLATES: Record<string, string> = {
  bill_reminder: "প্রিয় {name}, আপনার মাসিক বিল {monthly_bill} টাকা এবং বকেয়া {due_amount} টাকা। মেয়াদ {expiry}। ধন্যবাদ।",
  expire_notice: "প্রিয় {name}, আপনার লাইনের মেয়াদ শেষ হয়েছে। বকেয়া {due_amount} টাকা পরিশোধ করে সংযোগ চালু করুন।",
  payment_confirmation: "প্রিয় {name}, পরিশোধিত {paid_amount} টাকা পেয়েছি। বর্তমান বকেয়া {due_amount} টাকা। ধন্যবাদ।",
};

export const SMS_TEMPLATE_VARIABLES = [
  { key: "name", sample: "রহিম উদ্দিন", labelBn: "ক্লায়েন্টের নাম", labelEn: "Client Name" },
  { key: "paid_amount", sample: "৮০০", labelBn: "পরিশোধিত টাকা", labelEn: "Paid Amount" },
  { key: "monthly_bill", sample: "৮০০", labelBn: "মাসিক বিল", labelEn: "Monthly Bill" },
  { key: "due_amount", sample: "২০০", labelBn: "বর্তমান বকেয়া", labelEn: "Current Due" },
  { key: "expiry", sample: "১০ জানু ২০২৭", labelBn: "মেয়াদ শেষের তারিখ", labelEn: "Expire Date" },
] as const;

/* ───────── Templates with a client's values ───────── */

export interface SmsClient {
  id: string;
  name: string;
  phone: string;
  due_paisa: string;
  monthly_paisa: string;
  paid_paisa: string | null;
  expires_on: string | null;
}

/** Who to write to, with what the templates need. `where` narrows it. */
export const smsClients = (tx: Tx, where: ReturnType<Tx>) => tx<SmsClient[]>`
  SELECT c.id, c.name, c.phone, c.due_paisa, GREATEST(0, COALESCE(pk.price_paisa, 0) - COALESCE(c.discount_paisa, 0)) AS monthly_paisa,
         (SELECT p.amount_paisa FROM payments p WHERE p.client_id = c.id ORDER BY p.created_at DESC LIMIT 1) AS paid_paisa,
         to_char(c.expires_on, 'YYYY-MM-DD') AS expires_on
  FROM clients c LEFT JOIN packages pk ON pk.id = c.package_id
  WHERE c.deleted_at IS NULL AND ${where}
  ORDER BY c.id`;

const BN_MONTHS = ["জানুয়ারি", "ফেব্রুয়ারি", "মার্চ", "এপ্রিল", "মে", "জুন", "জুলাই", "আগস্ট", "সেপ্টেম্বর", "অক্টোবর", "নভেম্বর", "ডিসেম্বর"];
const EN_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const bnDigits = (s: string) => s.replace(/\d/g, (d) => "০১২৩৪৫৬৭৮৯"[Number(d)]!);

/** Fills a template for one client. Numbers follow the language of the template itself. */
export function smsForClient(body: string, c: SmsClient, extra: Record<string, string | number> = {}): string {
  const bn = /[\u0980-\u09FF]/.test(body);
  const num = (s: string) => (bn ? bnDigits(s) : s);
  const taka = (paisa: string | number | null) => (paisa === null ? "" : num(String(Math.round(Number(paisa)) / 100)));
  const [y, m, d] = (c.expires_on ?? "").split("-").map(Number);
  return renderTemplate(body, {
    name: c.name,
    due_amount: extra["due"] ?? taka(c.due_paisa),
    due: taka(c.due_paisa),
    paid_amount: extra["amount"] ?? taka(c.paid_paisa),
    monthly_bill: taka(c.monthly_paisa),
    expiry: y ? num(`${d} ${(bn ? BN_MONTHS : EN_MONTHS)[m! - 1]} ${y}`) : "",
    ...extra,
  });
}

export async function sendTemplated(tx: Tx, tenantId: string, key: string, clientId: string, vars: Record<string, string | number>, createdBy: string | null = null) {
  const [t] = await tx<{ body: string }[]>`SELECT body FROM sms_templates WHERE key = ${key}`;
  const [c] = await smsClients(tx, tx`c.id = ${clientId}`);
  if (!c) throw new Error("client not found");
  const body = t?.body ?? DEFAULT_SMS_TEMPLATES[key];
  if (!body) throw new Error("template not found");
  const r = await queueSms(tx, tenantId, { to: c.phone, body: smsForClient(body, c, vars), clientId, createdBy });
  await appendActivity(tx, tenantId, { actorId: createdBy, action: "sms.queued", entity: "client", entityId: clientId, diff: { key, segments: r.segments, costPaisa: r.costPaisa } });
  return r;
}
