import type postgres from "postgres";
import { allocatePayment, dhakaToday } from "@isp/domain";
import { chainHash, GENESIS_HASH } from "@isp/crypto";
import type { Tx } from "./tenant.js";

/* ───────── Activity log (hash-chained, one writer at a time per tenant) ───────── */
export async function appendActivity(
  tx: Tx,
  tenantId: string,
  e: { actorId?: string | null; action: string; entity?: string; entityId?: string; diff?: unknown },
): Promise<void> {
  // The counter upsert takes a row lock, serializing chain writers for this tenant.
  const [{ value } = { value: "1" }] = await tx<{ value: string }[]>`
    INSERT INTO counters (tenant_id, name, value) VALUES (${tenantId}, 'activity_seq', 1)
    ON CONFLICT (tenant_id, name) DO UPDATE SET value = counters.value + 1
    RETURNING value`;
  const seq = Number(value);
  const [prev] = await tx<{ hash: string }[]>`
    SELECT hash FROM activity_log WHERE tenant_id = ${tenantId} ORDER BY seq DESC LIMIT 1`;
  const prevHash = prev?.hash ?? GENESIS_HASH;
  const body = { seq, actorId: e.actorId ?? null, action: e.action, entity: e.entity ?? null, entityId: e.entityId ?? null, diff: e.diff ?? null };
  const hash = chainHash(prevHash, body);
  await tx`
    INSERT INTO activity_log (tenant_id, seq, actor_id, action, entity, entity_id, diff, prev_hash, hash)
    VALUES (${tenantId}, ${seq}, ${e.actorId ?? null}, ${e.action}, ${e.entity ?? null}, ${e.entityId ?? null},
            ${tx.json((e.diff ?? null) as postgres.JSONValue)}, ${prevHash}, ${hash})`;
}

export async function enqueue(tx: Tx, tenantId: string, topic: string, payload: unknown): Promise<void> {
  await tx`INSERT INTO outbox (tenant_id, topic, payload) VALUES (${tenantId}, ${topic}, ${tx.json(payload as postgres.JSONValue)})`;
}

async function accountId(tx: Tx, tenantId: string, code: string, name: string, kind: string): Promise<string> {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO ledger_accounts (tenant_id, code, name, kind) VALUES (${tenantId}, ${code}, ${name}, ${kind})
    ON CONFLICT (tenant_id, code) DO UPDATE SET name = ledger_accounts.name
    RETURNING id`;
  return row!.id;
}

export type PayMethod = "cash" | "bkash" | "nagad" | "gateway" | "voucher";

export interface CollectInput {
  tenantId: string;
  clientId: string;
  amountPaisa: number;
  method: PayMethod;
  collectorId?: string | null;
  trxId?: string | null;
  deviceId?: string | null;
  localSeq?: number | null;
  receivedAt?: Date;
  idempotencyKey: string;
  mode?: "recharge" | "due";
}

export interface CollectResult {
  paymentId: string;
  allocated: number;
  advance: number;
  duePaisa: number;
  reactivated: boolean;
}

/**
 * Post a payment: lock the client, allocate FIFO to open invoices, write a balanced journal entry,
 * update projections, reactivate an expired line, and enqueue the follow-up jobs — all in the
 * caller's transaction. Safe to retry with the same idempotency key.
 */
export async function collectPayment(tx: Tx, p: CollectInput): Promise<CollectResult> {
  if (!Number.isInteger(p.amountPaisa) || p.amountPaisa <= 0) throw new RangeError("amount must be a positive integer (paisa)");

  const [seen] = await tx<{ response: CollectResult }[]>`
    SELECT response FROM idempotency_keys WHERE tenant_id = ${p.tenantId} AND key = ${p.idempotencyKey}`;
  if (seen) return seen.response;

  // Row lock: two collectors paying the same client at once are serialized here.
  const [client] = await tx<{ id: string; status: string; due_paisa: string; advance_paisa: string }[]>`
    SELECT id, status, due_paisa, advance_paisa FROM clients
    WHERE id = ${p.clientId} AND tenant_id = ${p.tenantId} AND deleted_at IS NULL FOR UPDATE`;
  if (!client) throw new Error("client not found");

  const open = await tx<{ id: string; due_paisa: string; period: string }[]>`
    SELECT id, due_paisa, to_char(period, 'YYYY-MM-DD') AS period FROM invoices
    WHERE client_id = ${p.clientId} AND status IN ('open','partial') ORDER BY period FOR UPDATE`;
  const { allocations, advance } = allocatePayment(
    p.amountPaisa,
    open.map((o) => ({ id: o.id, duePaisa: Number(o.due_paisa), period: o.period })),
  );
  const allocated = p.amountPaisa - advance;
  // What paid an older month is a due that came in; the rest is this month's bill.
  const thisMonth = `${dhakaToday().slice(0, 7)}-01`;
  const older = new Set(open.filter((o) => o.period < thisMonth).map((o) => o.id));
  const priorDuePaisa = p.mode === "due" ? allocated : allocations.reduce((sum, a) => sum + (older.has(a.invoiceId) ? a.amount : 0), 0);

  const [entry] = await tx<{ id: string }[]>`
    INSERT INTO journal_entries (tenant_id, memo, ref_type) VALUES (${p.tenantId}, ${`payment ${p.method}`}, 'payment') RETURNING id`;
  const cashCode = p.method === "cash" ? "cash_in_hand" : "gateway_clearing";
  const cashAcc = await accountId(tx, p.tenantId, cashCode, p.method === "cash" ? "Collector cash in hand" : "Gateway clearing", "asset");
  await tx`INSERT INTO journal_lines (tenant_id, entry_id, account_id, client_id, debit) VALUES (${p.tenantId}, ${entry!.id}, ${cashAcc}, ${p.clientId}, ${p.amountPaisa})`;
  if (allocated > 0) {
    const recv = await accountId(tx, p.tenantId, "receivable", "Client receivable", "asset");
    await tx`INSERT INTO journal_lines (tenant_id, entry_id, account_id, client_id, credit) VALUES (${p.tenantId}, ${entry!.id}, ${recv}, ${p.clientId}, ${allocated})`;
  }
  if (advance > 0) {
    const adv = await accountId(tx, p.tenantId, "client_advance", "Client advance", "liability");
    await tx`INSERT INTO journal_lines (tenant_id, entry_id, account_id, client_id, credit) VALUES (${p.tenantId}, ${entry!.id}, ${adv}, ${p.clientId}, ${advance})`;
  }

  let recvName: string | null = null;
  let recvRole: string | null = null;
  let recvPanel: string | null = null;
  if (p.collectorId) {
    const [u] = await tx<{ name: string; role: string }[]>`
      SELECT name, role FROM users WHERE id = ${p.collectorId}`;
    if (u) {
      recvName = u.name;
      recvRole = u.role;
      recvPanel = u.role === "reseller" || u.role === "sub_reseller" ? "reseller" : "merchant";
    }
  }

  const [pay] = await tx<{ id: string }[]>`
    INSERT INTO payments (
      tenant_id, client_id, amount_paisa, method, trx_id, collector_id,
      received_by_name, received_by_role, received_by_panel, device_id, local_seq, received_at, journal_entry_id
    )
    VALUES (
      ${p.tenantId}, ${p.clientId}, ${p.amountPaisa}, ${p.method}, ${p.trxId ?? null}, ${p.collectorId ?? null},
      ${recvName}, ${recvRole}, ${recvPanel}, ${p.deviceId ?? null}, ${p.localSeq ?? null}, ${p.receivedAt ?? new Date()}, ${entry!.id}
    )
    RETURNING id`;

  for (const a of allocations) {
    await tx`
      UPDATE invoices SET due_paisa = due_paisa - ${a.amount},
        status = CASE WHEN due_paisa - ${a.amount} = 0 THEN 'paid' ELSE 'partial' END
      WHERE id = ${a.invoiceId}`;
  }

  const newDue = Math.max(0, Number(client.due_paisa) - allocated);
  const reactivated = p.mode === "due" ? false : client.status === "expired" && newDue === 0;
  await tx`
    UPDATE clients SET due_paisa = ${newDue}, advance_paisa = advance_paisa + ${advance},
      status = ${reactivated ? "active" : client.status}, version = version + 1
    WHERE id = ${p.clientId}`;

  await appendActivity(tx, p.tenantId, {
    actorId: p.collectorId ?? null,
    action: "payment.posted",
    entity: "client",
    entityId: p.clientId,
    diff: { paymentId: pay!.id, amountPaisa: p.amountPaisa, method: p.method, allocated, priorDuePaisa, advance },
  });
  await enqueue(tx, p.tenantId, "notify.sms", { template: "payment_confirmation", paymentId: pay!.id, clientId: p.clientId });
  if (reactivated) await enqueue(tx, p.tenantId, "net.enable", { clientId: p.clientId });

  const result: CollectResult = { paymentId: pay!.id, allocated, advance, duePaisa: newDue, reactivated };
  await tx`INSERT INTO idempotency_keys (tenant_id, key, response) VALUES (${p.tenantId}, ${p.idempotencyKey}, ${tx.json(result as unknown as postgres.JSONValue)})`;
  return result;
}
