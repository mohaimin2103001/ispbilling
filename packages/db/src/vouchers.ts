import { createHash, randomInt } from "node:crypto";
import { dhakaToday } from "@isp/domain";
import { appendActivity } from "./ledger.js";
import type { Tx } from "./tenant.js";

// Ambiguity-free alphabet (excludes O/0 and I/1 -> 32^6 = 1.07B combinations)
const VOUCHER_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const DIGITS = "23456789";

export function generateVoucherCode6(): string {
  // Always guarantees both letters + numbers in 6 characters
  const chars = [
    LETTERS[randomInt(0, LETTERS.length)]!,
    DIGITS[randomInt(0, DIGITS.length)]!,
  ];
  for (let i = 2; i < 6; i++) {
    chars.push(VOUCHER_ALPHABET[randomInt(0, VOUCHER_ALPHABET.length)]!);
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    const tmp = chars[i]!;
    chars[i] = chars[j]!;
    chars[j] = tmp;
  }
  return chars.join("");
}

export async function listWinBackClients(tx: Tx, tenantId: string) {
  const today = dhakaToday();
  return tx<{
    clientId: string;
    code: string;
    name: string;
    pppoeUsername: string;
    phone: string;
    packageName: string;
    status: string;
    expiresOn: string | null;
    lastSeenAt: string | null;
    daysAgo: number;
    duePaisa: string;
  }[]>`
    SELECT c.id AS "clientId", c.code, c.name, c.pppoe_username::text AS "pppoeUsername",
           c.phone, p.name AS "packageName", c.status,
           to_char(c.expires_on, 'YYYY-MM-DD') AS "expiresOn",
           c.last_seen_at::text AS "lastSeenAt",
           (${today}::date - COALESCE(c.expires_on, (c.last_seen_at AT TIME ZONE 'Asia/Dhaka')::date))::int AS "daysAgo",
           c.due_paisa::text AS "duePaisa"
    FROM clients c
    JOIN packages p ON p.id = c.package_id
    WHERE c.tenant_id = ${tenantId}
      AND c.deleted_at IS NULL
      AND c.client_type <> 'free'
      AND (c.status = 'expired' OR c.status = 'inactive' OR (c.is_online = false AND COALESCE(c.expires_on, (c.last_seen_at AT TIME ZONE 'Asia/Dhaka')::date) IS NOT NULL))
      AND COALESCE(c.expires_on, (c.last_seen_at AT TIME ZONE 'Asia/Dhaka')::date) BETWEEN (${today}::date - interval '92 days')::date AND (${today}::date - interval '60 days')::date
    ORDER BY c.expires_on DESC NULLS LAST, c.last_seen_at DESC NULLS LAST
    LIMIT 5000`;
}

export function hashVoucherCode(rawCode: string): string {
  return createHash("sha256").update(rawCode.trim().toUpperCase()).digest("hex");
}

export interface ClientRankRow {
  clientId: string;
  code: string;
  name: string;
  pppoeUsername: string;
  packageName: string;
  score: number | null;
  band: "good" | "medium" | "risk" | "insufficient_data";
  paymentTimingScore: number;
  bandwidthScore: number;
  referralScore: number;
  offerHistoryScore: number;
  tickets90d: number;
  highTicketFlag: boolean;
  monthsActive: number;
}

/**
 * §10.2 Hidden Client Ranking (0–100):
 * - Bill timing (40), Bandwidth vs package median (30), Referrals (20), Offer history (10)
 * - < 2 months active -> "insufficient_data" (score = null)
 * - Tickets excluded from score; >= 4 tickets in 90d sets highTicketFlag for Merchant service check
 */
export async function computeClientRankings(tx: Tx, tenantId: string): Promise<ClientRankRow[]> {
  const today = dhakaToday();
  const clients = await tx<{
    id: string;
    code: string;
    name: string;
    pppoe_username: string;
    package_id: string;
    package_name: string;
    due_paisa: string;
    bill_day: number;
    created_at: string;
    months_active: string;
  }[]>`
    SELECT c.id, c.code, c.name, c.pppoe_username::text, c.package_id, p.name AS package_name,
           c.due_paisa::text, c.bill_day, c.created_at::text,
           EXTRACT(EPOCH FROM (now() - COALESCE(c.connection_date::timestamptz, c.created_at))) / (86400 * 30.0) AS months_active
    FROM clients c
    JOIN packages p ON p.id = c.package_id
    WHERE c.tenant_id = ${tenantId}
      AND c.deleted_at IS NULL
      AND c.client_type <> 'free'
      AND c.is_blocked = false
      AND c.is_inactive = false
      AND c.status NOT IN ('blocked', 'inactive', 'expired', 'left')`;

  // Median bandwidth this month per package
  const bwRows = await tx<{ client_id: string; package_id: string; total_bytes: string }[]>`
    SELECT c.id AS client_id, c.package_id, COALESCE(SUM(b.upload_bytes + b.download_bytes), 0)::text AS total_bytes
    FROM clients c
    LEFT JOIN bandwidth_daily_aggregates b
      ON b.client_id = c.id AND b.day >= (${today}::date - interval '30 days')
    WHERE c.tenant_id = ${tenantId} AND c.deleted_at IS NULL
    GROUP BY c.id, c.package_id`;
  const byPkgBytes = new Map<string, number[]>();
  const clientBytes = new Map<string, number>();
  for (const row of bwRows) {
    const val = Number(row.total_bytes);
    clientBytes.set(row.client_id, val);
    const arr = byPkgBytes.get(row.package_id) ?? [];
    arr.push(val);
    byPkgBytes.set(row.package_id, arr);
  }
  const pkgMedian = new Map<string, number>();
  for (const [pid, arr] of byPkgBytes.entries()) {
    arr.sort((a, b) => a - b);
    const mid = arr[Math.floor(arr.length / 2)] ?? 0;
    pkgMedian.set(pid, mid);
  }

  // Referrals (successful line-up credited within 12m)
  const refRows = await tx<{ referrer_client_id: string; cnt: string }[]>`
    SELECT referrer_client_id, COUNT(*)::text AS cnt
    FROM referral_links
    WHERE tenant_id = ${tenantId} AND status = 'credited' AND credited_at >= now() - interval '12 months'
    GROUP BY referrer_client_id`;
  const refMap = new Map(refRows.map((r) => [r.referrer_client_id, Number(r.cnt)]));

  // Offer history last 6m
  const offerRows = await tx<{ cid: string; cnt: string }[]>`
    SELECT COALESCE(redeemed_by_client_id, client_id) AS cid, COUNT(*)::text AS cnt
    FROM offer_vouchers
    WHERE tenant_id = ${tenantId} AND status = 'redeemed' AND redeemed_at >= now() - interval '6 months'
    GROUP BY COALESCE(redeemed_by_client_id, client_id)`;
  const offerMap = new Map(offerRows.map((r) => [r.cid, Number(r.cnt)]));

  // Ticket counts 90d
  const tkRows = await tx<{ client_id: string; cnt: string }[]>`
    SELECT client_id, COUNT(*)::text AS cnt
    FROM tickets
    WHERE tenant_id = ${tenantId} AND client_id IS NOT NULL AND created_at >= now() - interval '90 days'
    GROUP BY client_id`;
  const tkMap = new Map(tkRows.map((r) => [r.client_id, Number(r.cnt)]));

  // Payment timing last 3 months
  const payRows = await tx<{ client_id: string; day_of_month: string }[]>`
    SELECT client_id, EXTRACT(DAY FROM received_at AT TIME ZONE 'Asia/Dhaka')::text AS day_of_month
    FROM payments
    WHERE tenant_id = ${tenantId} AND is_reversed = false AND received_at >= now() - interval '3 months'`;
  const payDaysMap = new Map<string, number[]>();
  for (const p of payRows) {
    const arr = payDaysMap.get(p.client_id) ?? [];
    arr.push(Number(p.day_of_month));
    payDaysMap.set(p.client_id, arr);
  }

  const out: ClientRankRow[] = clients.map((c) => {
    const months = Number(c.months_active ?? 0);
    const tickets90d = tkMap.get(c.id) ?? 0;
    const highTicketFlag = tickets90d >= 4;

    if (months < 2) {
      return {
        clientId: c.id,
        code: c.code,
        name: c.name,
        pppoeUsername: c.pppoe_username,
        packageName: c.package_name,
        score: null,
        band: "insufficient_data",
        paymentTimingScore: 0,
        bandwidthScore: 0,
        referralScore: 0,
        offerHistoryScore: 0,
        tickets90d,
        highTicketFlag,
        monthsActive: Math.round(months * 10) / 10,
      };
    }

    // 1. Bill timing (40)
    let timingScore = 0;
    if (Number(c.due_paisa) === 0) {
      const days = payDaysMap.get(c.id);
      if (!days || days.length === 0) {
        timingScore = 30;
      } else {
        const avgDiff = days.reduce((s, d) => s + (d - c.bill_day), 0) / days.length; // negative = early
        if (avgDiff <= -5) timingScore = 40;
        else if (avgDiff <= 0) timingScore = 30 + Math.round(((-avgDiff) / 5) * 10);
        else if (avgDiff <= 3) timingScore = 30 - Math.round((avgDiff / 3) * 10);
        else if (avgDiff <= 7) timingScore = 20 - Math.round(((avgDiff - 3) / 4) * 10);
        else timingScore = 0;
      }
    }

    // 2. Bandwidth vs median (30)
    const med = pkgMedian.get(c.package_id) ?? 0;
    const myBytes = clientBytes.get(c.id) ?? 0;
    let bwScore = 15;
    if (med > 0) {
      const ratio = myBytes / med;
      if (ratio <= 0.5) bwScore = 30;
      else if (ratio <= 1) bwScore = Math.round(30 - ((ratio - 0.5) / 0.5) * 15);
      else if (ratio < 2) bwScore = Math.round(15 - (ratio - 1) * 15);
      else bwScore = 0;
    }

    // 3. Referrals (20)
    const refCnt = refMap.get(c.id) ?? 0;
    const referralScore = Math.min(20, refCnt * 4);

    // 4. Offer history (10)
    const offCnt = offerMap.get(c.id) ?? 0;
    const offerHistoryScore = Math.max(0, 10 - offCnt * 5);

    const score = timingScore + bwScore + referralScore + offerHistoryScore;
    const band = score >= 70 ? "good" : score >= 40 ? "medium" : "risk";

    return {
      clientId: c.id,
      code: c.code,
      name: c.name,
      pppoeUsername: c.pppoe_username,
      packageName: c.package_name,
      score,
      band,
      paymentTimingScore: timingScore,
      bandwidthScore: bwScore,
      referralScore,
      offerHistoryScore,
      tickets90d,
      highTicketFlag,
      monthsActive: Math.round(months * 10) / 10,
    };
  });

  out.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  return out;
}

/**
 * §10.1 / §10.3 Issue PPPoE Offer Vouchers or Printed Bearer Vouchers (6-char, masked in DB after print).
 */
export async function issueOfferVouchers(
  tx: Tx,
  input: {
    tenantId: string;
    actorId: string;
    kind: "pppoe_offer" | "printed";
    title: string;
    offerText?: string | null;
    discountType: "fixed" | "percent";
    discountValue: number;
    validityDays?: number;
    clientIds?: string[];
    quantity?: number;
  },
) {
  const validity = input.kind === "printed" ? 365 : (input.validityDays ?? 15);
  const expiresAt = new Date(Date.now() + validity * 86_400_000);
  const now = new Date();
  const ymStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const prevMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const yearStart = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));

  const targetList = input.kind === "printed" ? Array.from({ length: Math.min(500, Math.max(1, input.quantity ?? 1)) }, () => null) : (input.clientIds ?? []);
  if (targetList.length === 0) throw new Error("At least one client or quantity required");

  const [batch] = await tx<{ id: string }[]>`
    INSERT INTO voucher_batches (tenant_id, kind, title, offer_text, discount_type, discount_value, validity_days, quantity, created_by)
    VALUES (${input.tenantId}, ${input.kind}, ${input.title}, ${input.offerText ?? null}, ${input.discountType}, ${input.discountValue}, ${validity}, ${targetList.length}, ${input.actorId})
    RETURNING id`;

  const created: { id: string; clientId: string | null; plainCodeOnce: string; maskedCode: string; expiresAt: string }[] = [];
  const skippedRotation: string[] = [];

  for (const cid of targetList) {
    if (cid) {
      // Rotation check: excluded if received last month or this month, AND <= 4/year cap
      const [recent] = await tx<{ id: string }[]>`
        SELECT id FROM offer_vouchers
        WHERE tenant_id = ${input.tenantId} AND client_id = ${cid} AND kind = 'pppoe_offer'
          AND sent_at >= ${prevMonthStart}
        LIMIT 1`;
      if (recent) {
        skippedRotation.push(cid);
        continue;
      }
      const [yr] = await tx<{ cnt: string }[]>`
        SELECT COUNT(*)::text AS cnt FROM offer_vouchers
        WHERE tenant_id = ${input.tenantId} AND client_id = ${cid} AND kind = 'pppoe_offer'
          AND sent_at >= ${yearStart}`;
      if (Number(yr?.cnt ?? 0) >= 4) {
        skippedRotation.push(cid);
        continue;
      }
    }

    const code = generateVoucherCode6();
    const hash = hashVoucherCode(code);
    const last2 = code.slice(-2);
    const [v] = await tx<{ id: string }[]>`
      INSERT INTO offer_vouchers (
        tenant_id, batch_id, kind, code_hash, code_last2, client_id, is_bearer,
        offer_text, discount_type, discount_value, status, sent_at, expires_at
      )
      VALUES (
        ${input.tenantId}, ${batch!.id}, ${input.kind}, ${hash}, ${last2}, ${cid}, ${input.kind === "printed"},
        ${input.offerText ?? null}, ${input.discountType}, ${input.discountValue}, 'active', now(), ${expiresAt}
      )
      RETURNING id`;
    created.push({
      id: v!.id,
      clientId: cid,
      plainCodeOnce: code,
      maskedCode: `****${last2}`,
      expiresAt: expiresAt.toISOString(),
    });
  }

  await appendActivity(tx, input.tenantId, {
    actorId: input.actorId,
    action: "vouchers.issued",
    entity: "voucher_batch",
    entityId: batch!.id,
    diff: { kind: input.kind, issuedCount: created.length, skippedRotationCount: skippedRotation.length, discountType: input.discountType, discountValue: input.discountValue },
  });

  void ymStart;
  return { batchId: batch!.id, issuedCount: created.length, skippedRotation, vouchers: created };
}

/**
 * §10 Unified 4-door voucher validation & redemption (3 wrong attempts lock Client ID).
 */
export async function redeemOfferVoucher(
  tx: Tx,
  input: {
    tenantId: string;
    clientId: string;
    code: string;
    billPaisa: number;
    door: "client_app" | "portal" | "website" | "office";
    paymentId?: string | null;
    commitRedeem?: boolean;
  },
): Promise<{ ok: true; voucherId: string; discountPaisa: number } | { ok: false; locked: boolean; error: string }> {
  const [lockRow] = await tx<{ failed_attempts: number; locked: boolean }[]>`
    SELECT failed_attempts, locked FROM client_voucher_locks WHERE client_id = ${input.clientId} FOR UPDATE`;
  if (lockRow?.locked) {
    return { ok: false, locked: true, error: "Offer codes are locked for this Client ID after 3 wrong attempts. Contact office to unlock." };
  }

  // Enforce max 1 offer voucher per client per calendar month
  const now = new Date();
  const ymStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const [usedThisMonth] = await tx<{ id: string }[]>`
    SELECT id FROM offer_vouchers
    WHERE tenant_id = ${input.tenantId}
      AND redeemed_by_client_id = ${input.clientId}
      AND status = 'redeemed'
      AND redeemed_at >= ${ymStart}
    LIMIT 1`;
  if (usedThisMonth) {
    return { ok: false, locked: false, error: "Only 1 offer voucher per client per month is allowed" };
  }

  const hash = hashVoucherCode(input.code);
  const [v] = await tx<{
    id: string;
    client_id: string | null;
    is_bearer: boolean;
    discount_type: "fixed" | "percent";
    discount_value: string;
    status: string;
    expires_at: string;
  }[]>`
    SELECT id, client_id, is_bearer, discount_type, discount_value::text, status, expires_at::text
    FROM offer_vouchers
    WHERE tenant_id = ${input.tenantId} AND code_hash = ${hash}
    FOR UPDATE`;

  const recordFail = async (msg: string) => {
    const nextFails = Number(lockRow?.failed_attempts ?? 0) + 1;
    const nowLocked = nextFails >= 3;
    await tx`
      INSERT INTO client_voucher_locks (client_id, tenant_id, failed_attempts, locked, locked_at)
      VALUES (${input.clientId}, ${input.tenantId}, ${nextFails}, ${nowLocked}, ${nowLocked ? new Date() : null})
      ON CONFLICT (client_id) DO UPDATE SET
        failed_attempts = ${nextFails},
        locked = ${nowLocked},
        locked_at = CASE WHEN ${nowLocked} AND client_voucher_locks.locked_at IS NULL THEN now() ELSE client_voucher_locks.locked_at END`;
    await appendActivity(tx, input.tenantId, {
      actorId: null,
      action: nowLocked ? "vouchers.client_locked" : "vouchers.redeem_failed",
      entity: "client",
      entityId: input.clientId,
      diff: { attempts: nextFails, door: input.door, reason: msg },
    });
    return { ok: false as const, locked: nowLocked, error: nowLocked ? "3 wrong attempts: Client ID locked for offer codes" : msg };
  };

  if (!v) return recordFail("Invalid voucher code");
  if (v.status !== "active") return recordFail("Voucher already redeemed or inactive");
  if (new Date(v.expires_at).getTime() < Date.now()) {
    await tx`UPDATE offer_vouchers SET status = 'expired' WHERE id = ${v.id}`;
    return recordFail("Voucher expired");
  }
  if (!v.is_bearer && v.client_id && v.client_id !== input.clientId) {
    return recordFail("This voucher is assigned to another Client ID");
  }

  const val = Number(v.discount_value);
  const rawDiscount =
    v.discount_type === "percent"
      ? Math.round((input.billPaisa * val) / 100)
      : val;
  if (rawDiscount > input.billPaisa || (v.discount_type === "percent" && val > 100)) {
    return {
      ok: false as const,
      locked: false,
      error: "Voucher discount cannot exceed the client's bill",
    };
  }
  const discountPaisa = rawDiscount;

  if (input.commitRedeem) {
    await tx`
      UPDATE offer_vouchers
      SET status = 'redeemed', redeemed_at = now(), redeemed_by_client_id = ${input.clientId},
          redeemed_door = ${input.door}, redeemed_payment_id = ${input.paymentId ?? null}
      WHERE id = ${v.id}`;
    await tx`
      UPDATE client_voucher_locks SET failed_attempts = 0 WHERE client_id = ${input.clientId}`;
    await appendActivity(tx, input.tenantId, {
      actorId: null,
      action: "vouchers.redeemed",
      entity: "offer_voucher",
      entityId: v.id,
      diff: { clientId: input.clientId, door: input.door, discountPaisa },
    });
  }

  return { ok: true, voucherId: v.id, discountPaisa };
}

/**
 * §10.4 Referral bonus credit check:
 * Awarded ONLY after referred client paid >= 1 bill AND is active/online within 1 month of link creation.
 * Maximum bonus = referrer's own monthly bill; auto-added to referrer's Advance (no expiry).
 */
export async function checkAndCreditReferralBonus(
  tx: Tx,
  tenantId: string,
  referredClientId: string,
  actorId: string | null,
) {
  const [link] = await tx<{
    id: string;
    referrer_client_id: string;
    requested_bonus_paisa: string;
    status: string;
    created_at: string;
  }[]>`
    SELECT id, referrer_client_id, requested_bonus_paisa::text, status, created_at::text
    FROM referral_links
    WHERE tenant_id = ${tenantId} AND referred_client_id = ${referredClientId} AND status = 'pending'
    FOR UPDATE`;
  if (!link) return { credited: false };

  const daysSince = (Date.now() - new Date(link.created_at).getTime()) / 86_400_000;
  if (daysSince > 31) {
    await tx`UPDATE referral_links SET status = 'expired_window' WHERE id = ${link.id}`;
    return { credited: false, reason: "1-month referral window elapsed" };
  }

  const [refd] = await tx<{ status: string; is_inactive: boolean; has_paid: boolean }[]>`
    SELECT status, is_inactive,
           EXISTS (SELECT 1 FROM payments p WHERE p.client_id = clients.id AND p.is_reversed = false AND p.amount_paisa > 0) AS has_paid
    FROM clients WHERE id = ${referredClientId} AND deleted_at IS NULL`;
  if (!refd || refd.status !== "active" || refd.is_inactive || !refd.has_paid) {
    return { credited: false, reason: "Referred client must have paid and have active line" };
  }

  const [refr] = await tx<{ id: string; bill_paisa: string }[]>`
    SELECT c.id, GREATEST(0, p.price_paisa - c.discount_paisa)::text AS bill_paisa
    FROM clients c JOIN packages p ON p.id = c.package_id
    WHERE c.id = ${link.referrer_client_id} AND c.deleted_at IS NULL
    FOR UPDATE`;
  if (!refr) return { credited: false };

  const maxBill = Number(refr.bill_paisa);
  const bonus = Math.min(maxBill, Number(link.requested_bonus_paisa));
  if (bonus > 0) {
    await tx`UPDATE clients SET advance_paisa = advance_paisa + ${bonus}, version = version + 1 WHERE id = ${refr.id}`;
  }
  await tx`
    UPDATE referral_links
    SET status = 'credited', awarded_bonus_paisa = ${bonus}, credited_at = now()
    WHERE id = ${link.id}`;
  await appendActivity(tx, tenantId, {
    actorId,
    action: "referral.bonus_credited",
    entity: "referral_link",
    entityId: link.id,
    diff: { referrerClientId: refr.id, referredClientId, awardedBonusPaisa: bonus, referrerMaxBillPaisa: maxBill },
  });
  return { credited: true, awardedBonusPaisa: bonus, referrerClientId: refr.id };
}
