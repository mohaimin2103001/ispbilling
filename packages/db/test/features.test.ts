import { verifyChain, verifyPassword } from "@isp/crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assignTransfer, collectPayment, createTenantWithOwner, createTicket, ingestTransfer, listTrashedClients,
  purgeClient, restoreClient, runBilling, runExpirySweep, runNightly, setPromiseDate, setTicketStatus, slaTick, tenantTx,
} from "../src/index.js";
import { seedTenant, startTestDb, type TestDb } from "./harness.js";

let db: TestDb;
beforeAll(async () => {
  db = await startTestDb();
}, 180_000);
afterAll(async () => {
  await db?.stop();
});
const ctx = (tenantId: string) => ({ tenantId });

describe("billing run", () => {
  it("bills only clients whose bill day is today, with a balanced ledger", async () => {
    const t = await seedTenant(db.admin, "bill-a", 2);
    await db.admin`UPDATE clients SET bill_day = 20 WHERE id = ${t.clientIds[1]!}`;
    const r = await tenantTx(db.sql, ctx(t.tenantId), (tx) => runBilling(tx, t.tenantId, "2026-12-10"));
    expect(r.created).toBe(1);
    const inv = await db.admin`SELECT client_id, total_paisa, due_paisa, status, invoice_no FROM invoices WHERE tenant_id = ${t.tenantId}`;
    expect(inv).toHaveLength(1);
    expect(inv[0]).toMatchObject({ client_id: t.clientIds[0], status: "open", invoice_no: "INV-202612-00001" });
    const [s] = await db.admin`SELECT SUM(debit) d, SUM(credit) c FROM journal_lines WHERE tenant_id = ${t.tenantId}`;
    expect(s!.d).toBe(s!.c);
    const [c] = await db.admin`SELECT due_paisa, to_char(expires_on,'YYYY-MM-DD') e FROM clients WHERE id = ${t.clientIds[0]!}`;
    expect([Number(c!.due_paisa), c!.e]).toEqual([80_000, "2027-01-10"]);
  });

  it("is idempotent — re-running the same day never double-bills", async () => {
    const t = await seedTenant(db.admin, "bill-b", 3);
    const run = () => tenantTx(db.sql, ctx(t.tenantId), (tx) => runBilling(tx, t.tenantId, "2026-12-10"));
    expect((await run()).created).toBe(3);
    expect(await run()).toMatchObject({ created: 0 });
    const [n] = await db.admin`SELECT COUNT(*)::int n FROM invoices WHERE tenant_id = ${t.tenantId}`;
    expect(n!.n).toBe(3);
    const [due] = await db.admin`SELECT SUM(due_paisa) d FROM clients WHERE tenant_id = ${t.tenantId}`;
    expect(Number(due!.d)).toBe(240_000);
  });

  it("applies advance balance and applies the permanent discount", async () => {
    const t = await seedTenant(db.admin, "bill-c", 1);
    const c = t.clientIds[0]!;
    await db.admin`UPDATE clients SET advance_paisa = 30_000, discount_paisa = 10_000 WHERE id = ${c}`;
    await tenantTx(db.sql, ctx(t.tenantId), (tx) => runBilling(tx, t.tenantId, "2026-12-10"));
    const [inv] = await db.admin`SELECT total_paisa, due_paisa FROM invoices WHERE client_id = ${c}`;
    expect([Number(inv!.total_paisa), Number(inv!.due_paisa)]).toEqual([70_000, 40_000]);
    const [cl] = await db.admin`SELECT due_paisa, advance_paisa FROM clients WHERE id = ${c}`;
    expect([Number(cl!.due_paisa), Number(cl!.advance_paisa)]).toEqual([40_000, 0]);
    const [s] = await db.admin`SELECT SUM(debit) d, SUM(credit) c FROM journal_lines WHERE client_id = ${c}`;
    expect(s!.d).toBe(s!.c);
  });

  it("expiry sweep expires only overdue clients that owe money, and queues the disable", async () => {
    const t = await seedTenant(db.admin, "exp-a", 3);
    const [a, b, c] = t.clientIds as [string, string, string];
    await db.admin`UPDATE clients SET due_paisa = 80000, expires_on = '2026-12-01' WHERE id = ${a}`; // overdue + owes
    await db.admin`UPDATE clients SET due_paisa = 0,     expires_on = '2026-12-01' WHERE id = ${b}`; // overdue, paid
    await db.admin`UPDATE clients SET due_paisa = 80000, expires_on = '2026-12-20' WHERE id = ${c}`; // owes, not yet due
    const n = await tenantTx(db.sql, ctx(t.tenantId), (tx) => runExpirySweep(tx, t.tenantId, "2026-12-10"));
    expect(n).toBe(1);
    const st = await db.admin`SELECT id, status FROM clients WHERE tenant_id = ${t.tenantId}`;
    expect(Object.fromEntries(st.map((r) => [r.id, r.status]))).toEqual({ [a]: "expired", [b]: "active", [c]: "active" });
    const jobs = await db.admin`SELECT topic FROM outbox WHERE tenant_id = ${t.tenantId} AND topic = 'net.disable'`;
    expect(jobs).toHaveLength(1);
  });

  it("promise date reactivates an expired client until that date", async () => {
    const t = await seedTenant(db.admin, "exp-b", 1);
    const c = t.clientIds[0]!;
    await db.admin`UPDATE clients SET status = 'expired', due_paisa = 80000, expires_on = '2026-12-01' WHERE id = ${c}`;
    const r = await tenantTx(db.sql, ctx(t.tenantId), (tx) => setPromiseDate(tx, t.tenantId, null, c, "2026-12-15"));
    expect(r.reactivated).toBe(true);
    expect(await tenantTx(db.sql, ctx(t.tenantId), (tx) => runExpirySweep(tx, t.tenantId, "2026-12-14"))).toBe(0);
    expect(await tenantTx(db.sql, ctx(t.tenantId), (tx) => runExpirySweep(tx, t.tenantId, "2026-12-16"))).toBe(1);
  });

  it("runNightly handles every active tenant and skips suspended ones", async () => {
    const a = await seedTenant(db.admin, "night-a", 1);
    const b = await seedTenant(db.admin, "night-b", 1);
    await db.admin`UPDATE tenants SET status = 'suspended' WHERE id = ${b.tenantId}`;
    const r = await runNightly(db.sql, "2026-12-10");
    expect(r.created).toBeGreaterThanOrEqual(1);
    const rows = await db.admin`SELECT tenant_id FROM invoices WHERE period = '2026-12-10' AND tenant_id IN (${a.tenantId}, ${b.tenantId})`;
    expect(rows.map((x) => x.tenant_id)).toEqual([a.tenantId]);
  });
});

describe("send-money matching", () => {
  async function setup(slug: string) {
    const t = await seedTenant(db.admin, slug, 2);
    for (const c of t.clientIds) await db.admin`UPDATE clients SET due_paisa = 80000 WHERE id = ${c}`;
    for (const c of t.clientIds) {
      await db.admin`INSERT INTO invoices (tenant_id, client_id, invoice_no, period, total_paisa, due_paisa) VALUES (${t.tenantId}, ${c}, ${`${slug}-${c.slice(-4)}`}, '2026-12-10', 80000, 80000)`;
    }
    return t;
  }

  it("matches by reference username, pays the bill and reactivates the line", async () => {
    const t = await setup("tr-a");
    await db.admin`UPDATE clients SET status = 'expired' WHERE id = ${t.clientIds[0]!}`;
    const r = await tenantTx(db.sql, ctx(t.tenantId), (tx) =>
      ingestTransfer(tx, t.tenantId, { provider: "bkash", trxId: "TX-A1", reference: "TR-A-USER1", amountPaisa: 80000 }));
    expect(r).toMatchObject({ status: "matched", by: "username", clientId: t.clientIds[0] });
    const [c] = await db.admin`SELECT status, due_paisa FROM clients WHERE id = ${t.clientIds[0]!}`;
    expect([c!.status, Number(c!.due_paisa)]).toEqual(["active", 0]);
  });

  it("never guesses the client from the sender's phone or the amount", async () => {
    const t = await setup("tr-b");
    const byMobile = await tenantTx(db.sql, ctx(t.tenantId), (tx) =>
      ingestTransfer(tx, t.tenantId, { provider: "nagad", trxId: "TX-B1", senderMsisdn: "01700000001", amountPaisa: 5000 }));
    expect(byMobile).toMatchObject({ status: "unmatched", reason: "no_reference@username" });
    const u = await setup("tr-c");
    const amb = await tenantTx(db.sql, ctx(u.tenantId), (tx) =>
      ingestTransfer(tx, u.tenantId, { provider: "bkash", trxId: "TX-C1", amountPaisa: 80000 }));
    expect(amb).toMatchObject({ status: "unmatched" });
    const list = await db.admin`SELECT status FROM incoming_transfers WHERE tenant_id = ${u.tenantId}`;
    expect(list.map((x) => x.status)).toEqual(["unmatched"]);
  });

  it("holds more than 3x the monthly bill, also when split, and accepts exactly 3x", async () => {
    const t = await setup("tr-e"); // bill 80000
    const send = (trxId: string, amountPaisa: number, reference = "tr-e-user1") => tenantTx(db.sql, ctx(t.tenantId), (tx) =>
      ingestTransfer(tx, t.tenantId, { provider: "bkash", trxId, reference, amountPaisa }));
    expect(await send("TX-E1", 5_000_000)).toMatchObject({ status: "unmatched", reason: "amount_over_3x_bill" });
    expect(await send("TX-E2", 240_001)).toMatchObject({ status: "unmatched", reason: "amount_over_3x_bill" });
    const [c] = await db.admin`SELECT due_paisa, advance_paisa FROM clients WHERE id = ${t.clientIds[0]!}`;
    expect([Number(c!.due_paisa), Number(c!.advance_paisa)]).toEqual([80_000, 0]);
    expect(await send("TX-E3", 240_000)).toMatchObject({ status: "matched", clientId: t.clientIds[0] });
    expect(await send("TX-E4", 100)).toMatchObject({ status: "unmatched", reason: "amount_over_3x_bill" });
    expect(await send("tx-e3", 240_000)).toEqual({ status: "duplicate" });
    // the Client ID works as a reference too
    expect(await send("TX-E5", 80_000, "c-2")).toMatchObject({ status: "matched", clientId: t.clientIds[1] });
  });

  it("replayed webhooks are no-ops and manual assignment works", async () => {
    const t = await setup("tr-d");
    const send = () => tenantTx(db.sql, ctx(t.tenantId), (tx) =>
      ingestTransfer(tx, t.tenantId, { provider: "bkash", trxId: "TX-D1", amountPaisa: 80000 }));
    const first = await send();
    expect(first.status).toBe("unmatched");
    expect(await send()).toEqual({ status: "duplicate" });
    const [tr] = await db.admin`SELECT id FROM incoming_transfers WHERE tenant_id = ${t.tenantId}`;
    const [staff] = await db.admin<{ id: string }[]>`
      INSERT INTO users (tenant_id, email, name, role, password_hash) VALUES (${t.tenantId}, 'staff@tr-d.test', 'Staff', 'collector', 'x') RETURNING id`;
    const pay = await tenantTx(db.sql, ctx(t.tenantId), (tx) => assignTransfer(tx, t.tenantId, staff!.id, tr!.id, t.clientIds[0]!));
    expect(pay).toMatchObject({ allocated: 80000, duePaisa: 0 });
    const [after] = await db.admin`SELECT status, matched_by, client_id FROM incoming_transfers WHERE id = ${tr!.id}`;
    expect(after).toMatchObject({ status: "assigned", matched_by: "manual", client_id: t.clientIds[0] });
    // assigning twice is refused, so one transfer can never pay two bills
    await expect(tenantTx(db.sql, ctx(t.tenantId), (tx) => assignTransfer(tx, t.tenantId, staff!.id, tr!.id, t.clientIds[1]!))).rejects.toThrow(/already assigned/);
  });
});

describe("tickets", () => {
  async function base(slug: string) {
    const t = await seedTenant(db.admin, slug, 1);
    const [topic] = await db.admin<{ id: string }[]>`INSERT INTO ticket_topics (tenant_id, name, sla_hours) VALUES (${t.tenantId}, 'Fiber Down', 4) RETURNING id`;
    return { ...t, topicId: topic!.id };
  }

  it("SLA hours are mandatory at the database level", async () => {
    const t = await seedTenant(db.admin, "tk-a", 1);
    await expect(db.admin`INSERT INTO ticket_topics (tenant_id, name, sla_hours) VALUES (${t.tenantId}, 'X', 0)`).rejects.toThrow();
    await expect(db.admin`INSERT INTO ticket_topics (tenant_id, name) VALUES (${t.tenantId}, 'Y')`).rejects.toThrow();
  });

  it("creates with SLA due time, shows the client's recent tickets, and requires a close comment", async () => {
    const t = await base("tk-b");
    const first = await tenantTx(db.sql, ctx(t.tenantId), (tx) =>
      createTicket(tx, t.tenantId, null, { clientId: t.clientIds[0]!, topicId: t.topicId, subject: "No link" }));
    expect(first.ticketNo).toBe("T-00001");
    const second = await tenantTx(db.sql, ctx(t.tenantId), (tx) =>
      createTicket(tx, t.tenantId, null, { clientId: t.clientIds[0]!, topicId: t.topicId, subject: "Still down" }));
    expect(second.recentTickets).toHaveLength(1);
    const [tk] = await db.admin`SELECT EXTRACT(EPOCH FROM (sla_due_at - created_at))/3600 h FROM tickets WHERE id = ${first.id}`;
    expect(Math.round(Number(tk!.h))).toBe(4);
    await expect(tenantTx(db.sql, ctx(t.tenantId), (tx) => setTicketStatus(tx, t.tenantId, null, first.id, "closed"))).rejects.toThrow(/comment/);
    await tenantTx(db.sql, ctx(t.tenantId), (tx) => setTicketStatus(tx, t.tenantId, null, first.id, "closed", "Fiber repaired"));
    const [row] = await db.admin`SELECT status, close_comment FROM tickets WHERE id = ${first.id}`;
    expect(row).toMatchObject({ status: "closed", close_comment: "Fiber repaired" });
  });

  it("sends a 75% reminder once, escalates on breach once, and auto-closes after 3 days resolved", async () => {
    const t = await base("tk-c");
    const tk = await tenantTx(db.sql, ctx(t.tenantId), (tx) =>
      createTicket(tx, t.tenantId, null, { clientId: t.clientIds[0]!, topicId: t.topicId, subject: "Slow" }));
    const h = 3_600_000;
    const at = (hours: number) => new Date(Date.now() + hours * h);
    const run = (when: Date) => tenantTx(db.sql, ctx(t.tenantId), (tx) => slaTick(tx, t.tenantId, when));
    expect(await run(at(1))).toMatchObject({ reminded: 0, escalated: 0 });
    expect(await run(at(3.2))).toMatchObject({ reminded: 1, escalated: 0 });
    expect(await run(at(3.3))).toMatchObject({ reminded: 0, escalated: 0 }); // not repeated
    expect(await run(at(5))).toMatchObject({ escalated: 1 });
    expect(await run(at(6))).toMatchObject({ escalated: 0 });

    await expect(
      tenantTx(db.sql, ctx(t.tenantId), (tx) => setTicketStatus(tx, t.tenantId, null, tk.id, "resolved")),
    ).rejects.toThrow(/Resolution note/);
    await tenantTx(db.sql, ctx(t.tenantId), (tx) => setTicketStatus(tx, t.tenantId, null, tk.id, "resolved", "Fixed fiber drop"));
    expect((await run(at(24))).autoClosed).toBe(0);
    expect((await run(at(24 * 3 + 1))).autoClosed).toBe(1);
  });
});

describe("trash", () => {
  it("restores a trashed client, purges one with no history, and keeps one with money history", async () => {
    const t = await seedTenant(db.admin, "trash-a", 3);
    const [clean, paid, restored] = t.clientIds as [string, string, string];
    await db.admin`INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc) VALUES (${clean}, ${t.tenantId}, ${Buffer.from([0])})`;
    await db.admin`INSERT INTO invoices (tenant_id, client_id, invoice_no, period, total_paisa, due_paisa) VALUES (${t.tenantId}, ${paid}, 'TR-1', '2026-12-10', 1, 1)`;
    await db.admin`UPDATE clients SET deleted_at = now() WHERE tenant_id = ${t.tenantId}`;

    const trashed = await tenantTx(db.sql, ctx(t.tenantId), (tx) => listTrashedClients(tx));
    expect(trashed).toHaveLength(3);
    expect(await tenantTx(db.sql, ctx(t.tenantId), (tx) => restoreClient(tx, t.tenantId, null, restored))).toBe(true);
    expect(await tenantTx(db.sql, ctx(t.tenantId), (tx) => purgeClient(tx, t.tenantId, null, clean))).toBe("purged");
    expect(await tenantTx(db.sql, ctx(t.tenantId), (tx) => purgeClient(tx, t.tenantId, null, paid))).toBe("has_history");
    expect(await tenantTx(db.sql, ctx(t.tenantId), (tx) => purgeClient(tx, t.tenantId, null, restored))).toBe("not_found");
    const jobs = await db.admin`SELECT topic FROM outbox WHERE tenant_id = ${t.tenantId}`;
    expect(jobs.map((j) => j.topic)).toContain("net.create");
  });
});

describe("bootstrap", () => {
  it("creates a trial tenant whose owner can authenticate through the auth lookup", async () => {
    const r = await createTenantWithOwner(db.admin, {
      slug: "boot-a", name: "Boot ISP", ownerEmail: "Owner@Boot.test", ownerName: "Owner", ownerPassword: "a-long-passphrase",
    });
    const [u] = await db.sql`SELECT * FROM auth_find_user('owner@boot.test')`;
    expect(u).toMatchObject({ tenant_id: r.tenantId, role: "merchant" });
    expect(await verifyPassword("a-long-passphrase", u!.password_hash)).toBe(true);
    expect(await verifyPassword("wrong-passphrase!", u!.password_hash)).toBe(false);
    const topics = await db.admin`SELECT COUNT(*)::int n FROM ticket_topics WHERE tenant_id = ${r.tenantId}`;
    expect(topics[0]!.n).toBe(6);
    await expect(createTenantWithOwner(db.admin, { slug: "boot-b", name: "x", ownerEmail: "x@y.z", ownerName: "x", ownerPassword: "short" })).rejects.toThrow(/10 characters/);
  });

  it("tenant slug lookup works without a tenant context", async () => {
    const [r] = await db.sql<{ id: string | null }[]>`SELECT tenant_id_by_slug('boot-a') AS id`;
    expect(r!.id).toBeTruthy();
  });
});

describe("activity chain stays valid across all feature writers", () => {
  it("verifies for a tenant that billed, expired and ticketed", async () => {
    const t = await seedTenant(db.admin, "chain-a", 1);
    const [topic] = await db.admin<{ id: string }[]>`INSERT INTO ticket_topics (tenant_id, name, sla_hours) VALUES (${t.tenantId}, 'B', 24) RETURNING id`;
    await tenantTx(db.sql, ctx(t.tenantId), async (tx) => {
      await runBilling(tx, t.tenantId, "2026-12-10");
      await collectPayment(tx, { tenantId: t.tenantId, clientId: t.clientIds[0]!, amountPaisa: 1000, method: "cash", idempotencyKey: "chain-key-1" });
      await createTicket(tx, t.tenantId, null, { clientId: t.clientIds[0]!, topicId: topic!.id, subject: "s" });
    });
    const rows = await db.admin`SELECT seq, actor_id, action, entity, entity_id, diff, prev_hash, hash FROM activity_log WHERE tenant_id = ${t.tenantId} ORDER BY seq`;
    const entries = rows.map((r) => ({
      prevHash: r.prev_hash as string, hash: r.hash as string,
      body: { seq: Number(r.seq), actorId: r.actor_id ?? null, action: r.action, entity: r.entity ?? null, entityId: r.entity_id ?? null, diff: r.diff ?? null },
    }));
    expect(entries.length).toBeGreaterThanOrEqual(3);
    expect(verifyChain(entries)).toEqual({ ok: true });
  });
});
