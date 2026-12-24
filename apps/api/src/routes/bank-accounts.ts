import { appendActivity, tenantTx } from "@isp/db";
import { dhakaToday, takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { CodedError } from "../lib/errors.js";
import { getBranchScope, requirePermission } from "../middleware.js";

export const bankAccounts = new Hono<AppEnv>();

bankAccounts.get("/banks", requirePermission("accounts.view"), async (c) => {
  const user = c.get("user");
  const rows = await tenantTx(c.get("deps").sql, user, (tx) => tx<{
    id: string;
    accountName: string;
    accountNo: string;
    bankName: string;
    branchName: string;
    status: string;
    openingBalancePaisa: string;
    creditsPaisa: string;
    debitsPaisa: string;
    createdAt: string;
  }[]>`
    SELECT ba.id, ba.account_name AS "accountName", ba.account_no AS "accountNo",
           ba.bank_name AS "bankName", ba.branch_name AS "branchName", ba.status,
           ba.opening_balance_paisa AS "openingBalancePaisa", ba.created_at AS "createdAt",
           COALESCE((SELECT SUM(bt.amount_paisa) FROM bank_transactions bt WHERE bt.bank_account_id = ba.id AND bt.kind IN ('deposit', 'income', 'transfer_in')), 0) AS "creditsPaisa",
           COALESCE((SELECT SUM(bt.amount_paisa) FROM bank_transactions bt WHERE bt.bank_account_id = ba.id AND bt.kind IN ('withdraw', 'expense', 'transfer_out')), 0) AS "debitsPaisa"
    FROM bank_accounts ba
    ORDER BY ba.created_at ASC`);

  return c.json({
    items: rows.map((r) => {
      const opening = Number(r.openingBalancePaisa);
      const credits = Number(r.creditsPaisa);
      const debits = Number(r.debitsPaisa);
      return {
        id: r.id,
        accountName: r.accountName,
        accountNo: r.accountNo,
        bankName: r.bankName,
        branchName: r.branchName,
        status: r.status,
        openingBalancePaisa: opening,
        balancePaisa: opening + credits - debits,
        createdAt: r.createdAt,
      };
    }),
  });
});

bankAccounts.post(
  "/banks",
  requirePermission("accounts.manage"),
  zValidator("json", z.object({
    accountName: z.string().trim().max(120).default(""),
    accountNo: z.string().trim().max(64).default(""),
    bankName: z.string().trim().min(1).max(120),
    branchName: z.string().trim().max(120).default(""),
    status: z.enum(["active", "inactive"]).default("active"),
    openingBalanceTaka: z.number().nonnegative().max(1_000_000_000).default(0),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const branchId = getBranchScope(user);
    const [row] = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const res = await tx`
        INSERT INTO bank_accounts (tenant_id, branch_id, account_name, account_no, bank_name, branch_name, status, opening_balance_paisa)
        VALUES (${user.tenantId}, ${branchId}, ${b.accountName}, ${b.accountNo}, ${b.bankName}, ${b.branchName}, ${b.status}, ${takaToPaisa(b.openingBalanceTaka)})
        RETURNING id, account_name AS "accountName", account_no AS "accountNo", bank_name AS "bankName", branch_name AS "branchName", status, opening_balance_paisa AS "openingBalancePaisa"`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "accounts.bank_created",
        entity: "bank_account",
        entityId: res[0]!.id,
        diff: { bankName: b.bankName, accountNo: b.accountNo, openingBalanceTaka: b.openingBalanceTaka },
      });
      return res;
    }).catch((e: unknown) => {
      if (e && typeof e === "object" && "code" in e && e.code === "23505") {
        throw new CodedError(409, "bank_taken", "Bank account number already exists for this bank");
      }
      throw e;
    });
    return c.json({ ...row, openingBalancePaisa: Number((row as any).openingBalancePaisa), balancePaisa: Number((row as any).openingBalancePaisa) }, 201);
  },
);

bankAccounts.patch(
  "/banks/:id",
  requirePermission("accounts.manage"),
  zValidator("json", z.object({
    accountName: z.string().trim().min(1).max(120).optional(),
    branchName: z.string().trim().max(120).optional(),
    status: z.enum(["active", "inactive"]).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const r = await tx`
        UPDATE bank_accounts
        SET account_name = COALESCE(${b.accountName ?? null}, account_name),
            branch_name = COALESCE(${b.branchName ?? null}, branch_name),
            status = COALESCE(${b.status ?? null}, status)
        WHERE id = ${id}`;
      if (!r.count) throw new HTTPException(404, { message: "bank account not found" });
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "accounts.bank_updated",
        entity: "bank_account",
        entityId: id,
        diff: b,
      });
    });
    return c.json({ ok: true });
  },
);

bankAccounts.get("/statement", requirePermission("accounts.view"), async (c) => {
  const user = c.get("user");
  const bankAccountId = c.req.query("bankAccountId") || null;
  const kind = c.req.query("kind") || null;
  const from = c.req.query("from") || null;
  const to = c.req.query("to") || null;
  const items = await tenantTx(c.get("deps").sql, user, (tx) => tx`
    SELECT bt.id, bt.bank_account_id AS "bankAccountId", ba.account_name AS "accountName", ba.bank_name AS "bankName",
           bt.kind, bt.amount_paisa AS "amountPaisa", bt.counter_account_id AS "counterAccountId",
           ca.account_name AS "counterAccountName",
           bt.reference, bt.note, to_char(bt.occurred_on, 'YYYY-MM-DD') AS "occurredOn",
           u.name AS "actorName", bt.created_at AS "createdAt"
    FROM bank_transactions bt
    JOIN bank_accounts ba ON ba.id = bt.bank_account_id
    LEFT JOIN bank_accounts ca ON ca.id = bt.counter_account_id
    LEFT JOIN users u ON u.id = bt.actor_id
    WHERE (${bankAccountId}::uuid IS NULL OR bt.bank_account_id = ${bankAccountId})
      AND (${kind}::text IS NULL OR bt.kind = ${kind})
      AND (${from}::date IS NULL OR bt.occurred_on >= ${from}::date)
      AND (${to}::date IS NULL OR bt.occurred_on <= ${to}::date)
    ORDER BY bt.occurred_on DESC, bt.created_at DESC
    LIMIT 5000`);
  return c.json({
    items: items.map((r: any) => ({ ...r, amountPaisa: Number(r.amountPaisa) })),
  });
});

bankAccounts.post(
  "/fund-transfers",
  requirePermission("accounts.manage"),
  zValidator("json", z.object({
    fromAccountId: z.string().uuid(),
    toAccountId: z.string().uuid(),
    amountTaka: z.number().positive().max(1_000_000_000),
    reference: z.string().trim().max(120).optional(),
    note: z.string().trim().max(300).optional(),
    occurredOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    if (b.fromAccountId === b.toAccountId) {
      throw new HTTPException(400, { message: "Source and destination accounts must be different" });
    }
    const amountPaisa = takaToPaisa(b.amountTaka);
    const occurredOn = b.occurredOn ?? dhakaToday();

    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [fromAcc] = await tx<{ id: string; status: string }[]>`SELECT id, status FROM bank_accounts WHERE id = ${b.fromAccountId}`;
      const [toAcc] = await tx<{ id: string; status: string }[]>`SELECT id, status FROM bank_accounts WHERE id = ${b.toAccountId}`;
      if (!fromAcc || !toAcc) throw new HTTPException(404, { message: "Bank account not found" });
      if (fromAcc.status !== "active" || toAcc.status !== "active") {
        throw new HTTPException(409, { message: "Both accounts must be active" });
      }
      await tx`
        INSERT INTO bank_transactions (tenant_id, bank_account_id, kind, amount_paisa, counter_account_id, reference, note, actor_id, occurred_on)
        VALUES (${user.tenantId}, ${b.fromAccountId}, 'transfer_out', ${amountPaisa}, ${b.toAccountId}, ${b.reference ?? null}, ${b.note ?? null}, ${user.userId}, ${occurredOn})`;
      await tx`
        INSERT INTO bank_transactions (tenant_id, bank_account_id, kind, amount_paisa, counter_account_id, reference, note, actor_id, occurred_on)
        VALUES (${user.tenantId}, ${b.toAccountId}, 'transfer_in', ${amountPaisa}, ${b.fromAccountId}, ${b.reference ?? null}, ${b.note ?? null}, ${user.userId}, ${occurredOn})`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "accounts.fund_transferred",
        entity: "bank_account",
        entityId: b.fromAccountId,
        diff: { fromAccountId: b.fromAccountId, toAccountId: b.toAccountId, amountTaka: b.amountTaka },
      });
    });
    return c.json({ ok: true }, 201);
  },
);

bankAccounts.post(
  "/income",
  requirePermission("accounts.manage"),
  zValidator("json", z.object({
    bankAccountId: z.string().uuid(),
    amountTaka: z.number().positive().max(1_000_000_000),
    reference: z.string().trim().max(120).optional(),
    note: z.string().trim().max(300).optional(),
    occurredOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const amountPaisa = takaToPaisa(b.amountTaka);
    const occurredOn = b.occurredOn ?? dhakaToday();

    const [row] = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [acc] = await tx<{ id: string }[]>`SELECT id FROM bank_accounts WHERE id = ${b.bankAccountId}`;
      if (!acc) throw new HTTPException(404, { message: "Bank account not found" });
      const res = await tx`
        INSERT INTO bank_transactions (tenant_id, bank_account_id, kind, amount_paisa, reference, note, actor_id, occurred_on)
        VALUES (${user.tenantId}, ${b.bankAccountId}, 'income', ${amountPaisa}, ${b.reference ?? null}, ${b.note ?? null}, ${user.userId}, ${occurredOn})
        RETURNING id`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "accounts.income_recorded",
        entity: "bank_account",
        entityId: b.bankAccountId,
        diff: { amountTaka: b.amountTaka, reference: b.reference ?? null },
      });
      return res;
    });
    return c.json(row, 201);
  },
);

bankAccounts.post(
  "/bank-expense",
  requirePermission("accounts.manage"),
  zValidator("json", z.object({
    bankAccountId: z.string().uuid(),
    amountTaka: z.number().positive().max(1_000_000_000),
    reference: z.string().trim().max(120).optional(),
    note: z.string().trim().max(300).optional(),
    occurredOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const amountPaisa = takaToPaisa(b.amountTaka);
    const occurredOn = b.occurredOn ?? dhakaToday();

    const [row] = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [acc] = await tx<{ id: string }[]>`SELECT id FROM bank_accounts WHERE id = ${b.bankAccountId}`;
      if (!acc) throw new HTTPException(404, { message: "Bank account not found" });
      const res = await tx`
        INSERT INTO bank_transactions (tenant_id, bank_account_id, kind, amount_paisa, reference, note, actor_id, occurred_on)
        VALUES (${user.tenantId}, ${b.bankAccountId}, 'expense', ${amountPaisa}, ${b.reference ?? null}, ${b.note ?? null}, ${user.userId}, ${occurredOn})
        RETURNING id`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "accounts.bank_expense_recorded",
        entity: "bank_account",
        entityId: b.bankAccountId,
        diff: { amountTaka: b.amountTaka, reference: b.reference ?? null },
      });
      return res;
    });
    return c.json(row, 201);
  },
);
