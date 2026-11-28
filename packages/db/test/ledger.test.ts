import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { collectPayment, tenantTx } from "../src/index.js";
import { addInvoice, seedTenant, startTestDb, type TestDb } from "./harness.js";

let db: TestDb;
beforeAll(async () => {
  db = await startTestDb();
}, 180_000);
afterAll(async () => {
  await db?.stop();
});

const ctx = (tenantId: string) => ({ tenantId });

describe("row-level security", () => {
  it("a tenant cannot see another tenant's rows", async () => {
    const a = await seedTenant(db.admin, "rls-a", 2);
    const b = await seedTenant(db.admin, "rls-b", 3);
    const seenA = await tenantTx(db.sql, ctx(a.tenantId), (tx) => tx`SELECT id FROM clients`);
    const seenB = await tenantTx(db.sql, ctx(b.tenantId), (tx) => tx`SELECT id FROM clients`);
    expect(seenA).toHaveLength(2);
    expect(seenB).toHaveLength(3);
  });
  it("cannot insert a row for another tenant", async () => {
    const a = await seedTenant(db.admin, "rls-c", 1);
    const b = await seedTenant(db.admin, "rls-d", 1);
    await expect(
      tenantTx(db.sql, ctx(a.tenantId), (tx) => tx`
        INSERT INTO clients (tenant_id, code, name, phone, pppoe_username, package_id, bill_day)
        VALUES (${b.tenantId}, 'X', 'x', '+8801700000000', 'evil', ${b.packageId}, 1)`),
    ).rejects.toThrow();
  });
  it("without a tenant context nothing is visible", async () => {
    const rows = await db.sql`SELECT id FROM clients`;
    expect(rows).toHaveLength(0);
  });
});

describe("ledger integrity", () => {
  it("the database refuses an unbalanced journal entry", async () => {
    const t = await seedTenant(db.admin, "led-a", 1);
    await expect(
      tenantTx(db.sql, ctx(t.tenantId), async (tx) => {
        const [e] = await tx<{ id: string }[]>`INSERT INTO journal_entries (tenant_id) VALUES (${t.tenantId}) RETURNING id`;
        const [acc] = await tx<{ id: string }[]>`INSERT INTO ledger_accounts (tenant_id, code, name, kind) VALUES (${t.tenantId}, 'x', 'x', 'asset') RETURNING id`;
        await tx`INSERT INTO journal_lines (tenant_id, entry_id, account_id, debit) VALUES (${t.tenantId}, ${e!.id}, ${acc!.id}, 100)`;
      }),
    ).rejects.toThrow(/unbalanced/);
  });
  it("the app role cannot edit or delete the ledger or audit log", async () => {
    const t = await seedTenant(db.admin, "led-b", 1);
    const inv = t.clientIds[0]!;
    await addInvoice(db.admin, t.tenantId, inv, "2026-11-10", 80_000, "INV-1");
    await tenantTx(db.sql, ctx(t.tenantId), (tx) =>
      collectPayment(tx, { tenantId: t.tenantId, clientId: inv, amountPaisa: 80_000, method: "cash", idempotencyKey: "k-led-b-1" }),
    );
    await expect(tenantTx(db.sql, ctx(t.tenantId), (tx) => tx`UPDATE journal_lines SET debit = 1`)).rejects.toThrow(/permission denied/);
    await expect(tenantTx(db.sql, ctx(t.tenantId), (tx) => tx`DELETE FROM journal_entries`)).rejects.toThrow(/permission denied/);
    await expect(tenantTx(db.sql, ctx(t.tenantId), (tx) => tx`DELETE FROM activity_log`)).rejects.toThrow(/permission denied/);
  });
});

describe("collectPayment", () => {
  it("allocates FIFO, stores advance, keeps ledger balanced and projections correct", async () => {
    const t = await seedTenant(db.admin, "pay-a", 1);
    const c = t.clientIds[0]!;
    await addInvoice(db.admin, t.tenantId, c, "2026-10-10", 80_000, "INV-A1");
    await addInvoice(db.admin, t.tenantId, c, "2026-11-10", 80_000, "INV-A2");

    const r = await tenantTx(db.sql, ctx(t.tenantId), (tx) =>
      collectPayment(tx, { tenantId: t.tenantId, clientId: c, amountPaisa: 200_000, method: "cash", idempotencyKey: "pay-a-key-1" }),
    );
    expect(r).toMatchObject({ allocated: 160_000, advance: 40_000, duePaisa: 0 });

    const inv = await db.admin`SELECT invoice_no, status, due_paisa FROM invoices WHERE client_id = ${c} ORDER BY period`;
    expect(inv.map((i) => i.status)).toEqual(["paid", "paid"]);
    const [cl] = await db.admin`SELECT due_paisa, advance_paisa FROM clients WHERE id = ${c}`;
    expect([Number(cl!.due_paisa), Number(cl!.advance_paisa)]).toEqual([0, 40_000]);
    const [sums] = await db.admin`SELECT SUM(debit) d, SUM(credit) c FROM journal_lines WHERE client_id = ${c}`;
    expect(sums!.d).toBe(sums!.c);
  });

  it("partial payment leaves the oldest invoice partial and the line expired", async () => {
    const t = await seedTenant(db.admin, "pay-b", 1);
    const c = t.clientIds[0]!;
    await addInvoice(db.admin, t.tenantId, c, "2026-11-10", 80_000, "INV-B1");
    await db.admin`UPDATE clients SET status = 'expired' WHERE id = ${c}`;
    const r = await tenantTx(db.sql, ctx(t.tenantId), (tx) =>
      collectPayment(tx, { tenantId: t.tenantId, clientId: c, amountPaisa: 30_000, method: "cash", idempotencyKey: "pay-b-key-1" }),
    );
    expect(r).toMatchObject({ allocated: 30_000, duePaisa: 50_000, reactivated: false });
    const [i] = await db.admin`SELECT status, due_paisa FROM invoices WHERE client_id = ${c}`;
    expect([i!.status, Number(i!.due_paisa)]).toEqual(["partial", 50_000]);
  });

  it("paying off the due reactivates an expired line and enqueues net.enable", async () => {
    const t = await seedTenant(db.admin, "pay-c", 1);
    const c = t.clientIds[0]!;
    await addInvoice(db.admin, t.tenantId, c, "2026-11-10", 80_000, "INV-C1");
    await db.admin`UPDATE clients SET status = 'expired' WHERE id = ${c}`;
    const r = await tenantTx(db.sql, ctx(t.tenantId), (tx) =>
      collectPayment(tx, { tenantId: t.tenantId, clientId: c, amountPaisa: 80_000, method: "bkash", trxId: "TRX0001", idempotencyKey: "pay-c-key-1" }),
    );
    expect(r.reactivated).toBe(true);
    const [cl] = await db.admin`SELECT status FROM clients WHERE id = ${c}`;
    expect(cl!.status).toBe("active");
    const jobs = await db.admin`SELECT topic FROM outbox WHERE tenant_id = ${t.tenantId} ORDER BY id`;
    expect(jobs.map((j) => j.topic)).toEqual(["notify.sms", "net.enable"]);
  });

  it("is idempotent: retrying with the same key posts once and returns the same result", async () => {
    const t = await seedTenant(db.admin, "pay-d", 1);
    const c = t.clientIds[0]!;
    await addInvoice(db.admin, t.tenantId, c, "2026-11-10", 80_000, "INV-D1");
    const run = () =>
      tenantTx(db.sql, ctx(t.tenantId), (tx) =>
        collectPayment(tx, { tenantId: t.tenantId, clientId: c, amountPaisa: 80_000, method: "cash", idempotencyKey: "pay-d-key-1" }),
      );
    const a = await run();
    const b = await run();
    expect(b).toEqual(a);
    const [n] = await db.admin`SELECT COUNT(*)::int n FROM payments WHERE client_id = ${c}`;
    expect(n!.n).toBe(1);
  });

  it("blocks the same gateway transaction posted twice under different keys", async () => {
    const t = await seedTenant(db.admin, "pay-e", 1);
    const c = t.clientIds[0]!;
    await addInvoice(db.admin, t.tenantId, c, "2026-11-10", 160_000, "INV-E1");
    const post = (k: string) =>
      tenantTx(db.sql, ctx(t.tenantId), (tx) =>
        collectPayment(tx, { tenantId: t.tenantId, clientId: c, amountPaisa: 80_000, method: "bkash", trxId: "DUP-TRX-1", idempotencyKey: k }),
      );
    await post("pay-e-key-1");
    await expect(post("pay-e-key-2")).rejects.toMatchObject({ code: "23505" });
    const [n] = await db.admin`SELECT COUNT(*)::int n FROM payments WHERE client_id = ${c}`;
    expect(n!.n).toBe(1);
  });

  it("concurrent payments for one client never double-allocate", async () => {
    const t = await seedTenant(db.admin, "pay-f", 1);
    const c = t.clientIds[0]!;
    await addInvoice(db.admin, t.tenantId, c, "2026-11-10", 80_000, "INV-F1");
    const results = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        tenantTx(db.sql, ctx(t.tenantId), (tx) =>
          collectPayment(tx, { tenantId: t.tenantId, clientId: c, amountPaisa: 80_000, method: "cash", idempotencyKey: `pay-f-key-${i}` }),
        ),
      ),
    );
    const allocated = results.reduce((s, r) => s + r.allocated, 0);
    const advance = results.reduce((s, r) => s + r.advance, 0);
    expect(allocated).toBe(80_000); // only one invoice existed
    expect(advance).toBe(240_000);
    const [cl] = await db.admin`SELECT due_paisa, advance_paisa FROM clients WHERE id = ${c}`;
    expect([Number(cl!.due_paisa), Number(cl!.advance_paisa)]).toEqual([0, 240_000]);
  });

  it("writes a verifiable hash-chained activity log", async () => {
    const { verifyChain } = await import("@isp/crypto");
    const t = await seedTenant(db.admin, "pay-g", 1);
    const c = t.clientIds[0]!;
    await addInvoice(db.admin, t.tenantId, c, "2026-11-10", 80_000, "INV-G1");
    for (const i of [1, 2, 3]) {
      await tenantTx(db.sql, ctx(t.tenantId), (tx) =>
        collectPayment(tx, { tenantId: t.tenantId, clientId: c, amountPaisa: 10_000, method: "cash", idempotencyKey: `pay-g-key-${i}` }),
      );
    }
    const rows = await db.admin`SELECT seq, actor_id, action, entity, entity_id, diff, prev_hash, hash FROM activity_log WHERE tenant_id = ${t.tenantId} ORDER BY seq`;
    const entries = rows.map((r) => ({
      prevHash: r.prev_hash as string,
      hash: r.hash as string,
      body: { seq: Number(r.seq), actorId: r.actor_id ?? null, action: r.action, entity: r.entity ?? null, entityId: r.entity_id ?? null, diff: r.diff ?? null },
    }));
    expect(entries).toHaveLength(3);
    expect(verifyChain(entries)).toEqual({ ok: true });
  });
});
