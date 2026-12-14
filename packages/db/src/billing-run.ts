import { expiryDate, isBillDay, type DateStr } from "@isp/domain";
import { appendActivity, enqueue } from "./ledger.js";
import type { Sql, Tx } from "./tenant.js";
import { tenantTx } from "./tenant.js";

async function nextNumber(tx: Tx, tenantId: string, name: string): Promise<number> {
  const [r] = await tx<{ value: string }[]>`
    INSERT INTO counters (tenant_id, name, value) VALUES (${tenantId}, ${name}, 1)
    ON CONFLICT (tenant_id, name) DO UPDATE SET value = counters.value + 1 RETURNING value`;
  return Number(r!.value);
}

async function acct(tx: Tx, tenantId: string, code: string, name: string, kind: string): Promise<string> {
  const [r] = await tx<{ id: string }[]>`
    INSERT INTO ledger_accounts (tenant_id, code, name, kind) VALUES (${tenantId}, ${code}, ${name}, ${kind})
    ON CONFLICT (tenant_id, code) DO UPDATE SET name = ledger_accounts.name RETURNING id`;
  return r!.id;
}

export interface BillingRunResult {
  created: number;
  skipped: number;
  advanceAppliedPaisa: number;
}

/**
 * Nightly fixed-day billing for one tenant. Idempotent: UNIQUE(client_id, period) means a re-run
 * (or a crash halfway) never double-bills. Late payments never move the bill day.
 *
 * Invoice = package fee − permanent discount. Earlier unpaid invoices stay open (FIFO allocation),
 * so the "carried due" is represented by those invoices and is never counted twice.
 */
export async function runBilling(tx: Tx, tenantId: string, today: DateStr): Promise<BillingRunResult> {
  const [mp] = await tx<{ vat_enabled: boolean; vat_percent: string }[]>`
    SELECT COALESCE(vat_enabled, false) AS vat_enabled, COALESCE(vat_percent, 0)::text AS vat_percent
    FROM merchant_profiles WHERE tenant_id = ${tenantId} LIMIT 1`;
  const vatEnabled = Boolean(mp?.vat_enabled);
  const vatPercent = vatEnabled && Number(mp?.vat_percent ?? 0) > 0 ? Number(mp!.vat_percent) : 0;

  const candidates = await tx<{
    id: string; bill_day: number; discount_paisa: string; advance_paisa: string; grace_days: number;
    price_paisa: string; promise_until: string | null;
  }[]>`
    SELECT c.id, c.bill_day, c.discount_paisa, c.advance_paisa, c.grace_days, p.price_paisa,
           to_char(c.promise_until, 'YYYY-MM-DD') AS promise_until,
           to_char(c.expires_on, 'YYYY-MM-DD') AS expires_on
    FROM clients c JOIN packages p ON p.id = c.package_id
    WHERE c.deleted_at IS NULL
      AND COALESCE(c.is_blocked, false) = false
      AND COALESCE(c.is_inactive, false) = false
      AND COALESCE(c.no_expire, false) = false
      AND c.client_type IN ('regular', 'vip')
      AND c.status IN ('active', 'due', 'expired')`;

  const result: BillingRunResult = { created: 0, skipped: 0, advanceAppliedPaisa: 0 };
  const ym = today.slice(0, 7).replace("-", "");

  for (const c of candidates) {
    if (!isBillDay(c.bill_day, today)) continue;
    const isFree = false;
    void isFree;
    const subtotal = Math.max(0, Number(c.price_paisa) - Number(c.discount_paisa));
    const vatPaisa = vatPercent > 0 ? Math.round((subtotal * vatPercent) / 100) : 0;
    const total = subtotal + vatPaisa;
    const advance = Math.min(total, Number(c.advance_paisa));
    const payable = total - advance;

    const no = `INV-${ym}-${String(await nextNumber(tx, tenantId, `invoice_${ym}`)).padStart(5, "0")}`;
    const ins = await tx<{ id: string }[]>`
      INSERT INTO invoices (tenant_id, client_id, invoice_no, period, total_paisa, subtotal_paisa, vat_percent, vat_paisa, due_paisa, status)
      VALUES (${tenantId}, ${c.id}, ${no}, ${today}, ${total}, ${subtotal}, ${vatPercent}, ${vatPaisa}, ${payable}, ${payable === 0 ? "paid" : "open"})
      ON CONFLICT (client_id, period) DO NOTHING RETURNING id`;
    if (ins.length === 0) {
      result.skipped++;
      continue;
    }

    // Dr receivable / Cr revenue (invoice) and, if advance is used, Dr advance / Cr receivable. One balanced entry.
    const [e] = await tx<{ id: string }[]>`
      INSERT INTO journal_entries (tenant_id, memo, ref_type, ref_id) VALUES (${tenantId}, ${`invoice ${no}`}, 'invoice', ${ins[0]!.id}) RETURNING id`;
    if (total > 0) {
      const recv = await acct(tx, tenantId, "receivable", "Client receivable", "asset");
      const rev = await acct(tx, tenantId, "revenue", "Subscription revenue", "revenue");
      await tx`INSERT INTO journal_lines (tenant_id, entry_id, account_id, client_id, debit) VALUES (${tenantId}, ${e!.id}, ${recv}, ${c.id}, ${total})`;
      await tx`INSERT INTO journal_lines (tenant_id, entry_id, account_id, client_id, credit) VALUES (${tenantId}, ${e!.id}, ${rev}, ${c.id}, ${total})`;
      if (advance > 0) {
        const adv = await acct(tx, tenantId, "client_advance", "Client advance", "liability");
        await tx`INSERT INTO journal_lines (tenant_id, entry_id, account_id, client_id, debit) VALUES (${tenantId}, ${e!.id}, ${adv}, ${c.id}, ${advance})`;
        await tx`INSERT INTO journal_lines (tenant_id, entry_id, account_id, client_id, credit) VALUES (${tenantId}, ${e!.id}, ${recv}, ${c.id}, ${advance})`;
      }
    }

    const expires = (c as { expires_on?: string | null }).expires_on
      ?? expiryDate(c.bill_day, today, c.grace_days, c.promise_until);
    await tx`
      UPDATE clients SET due_paisa = due_paisa + ${payable}, advance_paisa = advance_paisa - ${advance},
        expires_on = ${expires}, version = version + 1
      WHERE id = ${c.id}`;
    await enqueue(tx, tenantId, "notify.sms", { template: "bill_reminder", clientId: c.id, invoiceId: ins[0]!.id });
    result.created++;
    result.advanceAppliedPaisa += advance;
  }

  await appendActivity(tx, tenantId, { action: "billing.run", entity: "billing", entityId: today, diff: result });
  return result;
}

/**
 * Safety sweep after past grace period: respects Promise Days (grace_days) and skips MAC-only clients (Part 11).
 */
export async function runExpirySweep(tx: Tx, tenantId: string, today: DateStr): Promise<number> {
  const rows = await tx<{ id: string }[]>`
    UPDATE clients c SET status = 'expired', version = c.version + 1
    WHERE c.tenant_id = ${tenantId}
      AND c.deleted_at IS NULL
      AND c.status = 'active'
      AND c.client_type = 'regular'
      AND COALESCE(c.is_blocked, false) = false
      AND COALESCE(c.is_inactive, false) = false
      AND COALESCE(c.no_expire, false) = false
      AND NOT (COALESCE(c.is_mac_user, false) AND c.router_id IS NULL)
      AND c.due_paisa > 0
      AND c.expires_on IS NOT NULL
      AND (c.expires_on + COALESCE(c.grace_days, 0)) < ${today}::date
    RETURNING c.id`;
  for (const r of rows) {
    await enqueue(tx, tenantId, "net.disable", { clientId: r.id, reason: "expired" });
    await enqueue(tx, tenantId, "notify.sms", { template: "expire_notice", clientId: r.id });
  }
  if (rows.length) await appendActivity(tx, tenantId, { action: "clients.expired", entity: "billing", entityId: today, diff: { count: rows.length } });
  return rows.length;
}

/** Promise date: keep the line on until `until`; the next sweep after that date expires it again. */
export async function setPromiseDate(tx: Tx, tenantId: string, actorId: string | null, clientId: string, until: DateStr) {
  const [c] = await tx<{ status: string }[]>`
    SELECT status FROM clients WHERE id = ${clientId} AND deleted_at IS NULL FOR UPDATE`;
  if (!c) throw new Error("client not found");
  const reactivate = c.status === "expired";
  await tx`
    UPDATE clients SET promise_until = ${until}, expires_on = GREATEST(COALESCE(expires_on, ${until}::date), ${until}::date),
      status = ${reactivate ? "active" : c.status}, version = version + 1
    WHERE id = ${clientId}`;
  if (reactivate) await enqueue(tx, tenantId, "net.enable", { clientId, reason: "promise_date" });
  await appendActivity(tx, tenantId, { actorId, action: "client.promise_date", entity: "client", entityId: clientId, diff: { until } });
  return { reactivated: reactivate };
}

/** Cron entry point: run billing + expiry for every active tenant, each in its own transaction. */
export async function runNightly(sql: Sql, today: DateStr): Promise<{ tenants: number; created: number; expired: number }> {
  const tenants = await sql<{ id: string }[]>`SELECT id FROM list_active_tenants()`;
  let created = 0;
  let expired = 0;
  for (const t of tenants) {
    await tenantTx(sql, { tenantId: t.id }, async (tx) => {
      created += (await runBilling(tx, t.id, today)).created;
      expired += await runExpirySweep(tx, t.id, today);
    });
  }
  return { tenants: tenants.length, created, expired };
}
