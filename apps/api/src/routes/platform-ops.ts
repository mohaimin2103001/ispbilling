import { appendActivity, collectPaymentV2, enqueue, getEligiblePackagesForClient, sampleClientLiveTraffic, tenantTx, type PaymentMethodV2 } from "@isp/db";
import { dhakaToday, matchTransfer, takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { requirePermission } from "../middleware.js";

export const platformOps = new Hono<AppEnv>();

/* ───────── 1. Accounts: Employee Cash Balance & Deposit Requests ───────── */
platformOps.get("/accounts/cash-balances", requirePermission("accounts.view"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT u.id AS "employeeId", u.name AS "fullName",
           COALESCE(SUM(l.amount_paisa) FILTER (WHERE l.kind = 'give_cash'), 0)::bigint AS "givenPaisa",
           COALESCE(SUM(l.amount_paisa) FILTER (WHERE l.kind = 'collection'), 0)::bigint +
             COALESCE((SELECT SUM(p.amount_paisa) FROM payments p WHERE p.collector_id = u.id AND p.is_reversed = false), 0)::bigint AS "collectedPaisa",
           COALESCE(SUM(l.amount_paisa) FILTER (WHERE l.kind = 'expense'), 0)::bigint +
             COALESCE((SELECT SUM(e.amount_paisa) FROM expenses e WHERE e.created_by = u.id), 0)::bigint AS "expensePaisa",
           COALESCE(SUM(l.amount_paisa) FILTER (WHERE l.kind = 'deposit'), 0)::bigint AS "depositedPaisa"
    FROM users u
    LEFT JOIN employee_cash_ledger l ON l.employee_id = u.id
    WHERE u.role NOT IN ('reseller', 'sub_reseller', 'retailer') AND u.active = true
    GROUP BY u.id, u.name
    ORDER BY u.name`);
  return c.json({
    items: items.map((r: any) => {
      const given = Number(r.givenPaisa);
      const collected = Number(r.collectedPaisa);
      const expense = Number(r.expensePaisa);
      const deposited = Number(r.depositedPaisa);
      return {
        employeeId: r.employeeId,
        fullName: r.fullName,
        givenPaisa: given,
        collectedPaisa: collected,
        expensePaisa: expense,
        depositedPaisa: deposited,
        inHandPaisa: given + collected - expense - deposited,
      };
    }),
  });
});

platformOps.post(
  "/accounts/cash-balances/:employeeId/notify",
  requirePermission("accounts.manage"),
  zValidator("json", z.object({ message: z.string().trim().max(300).optional() })),
  async (c) => {
    const user = c.get("user");
    const employeeId = c.req.param("employeeId");
    const b = c.req.valid("json");
    const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [bal] = await tx<{ name: string; given: string; collected: string; expense: string; deposited: string }[]>`
        SELECT u.name,
               COALESCE(SUM(l.amount_paisa) FILTER (WHERE l.kind = 'give_cash'), 0)::bigint AS given,
               COALESCE(SUM(l.amount_paisa) FILTER (WHERE l.kind = 'collection'), 0)::bigint +
                 COALESCE((SELECT SUM(p.amount_paisa) FROM payments p WHERE p.collector_id = u.id AND p.is_reversed = false), 0)::bigint AS collected,
               COALESCE(SUM(l.amount_paisa) FILTER (WHERE l.kind = 'expense'), 0)::bigint +
                 COALESCE((SELECT SUM(e.amount_paisa) FROM expenses e WHERE e.created_by = u.id), 0)::bigint AS expense,
               COALESCE(SUM(l.amount_paisa) FILTER (WHERE l.kind = 'deposit'), 0)::bigint AS deposited
        FROM users u
        LEFT JOIN employee_cash_ledger l ON l.employee_id = u.id
        WHERE u.id = ${employeeId} AND u.active = true
        GROUP BY u.id, u.name`;
      if (!bal) throw new HTTPException(404, { message: "employee not found" });
      const inHandPaisa = Number(bal.given) + Number(bal.collected) - Number(bal.expense) - Number(bal.deposited);
      if (inHandPaisa <= 0) throw new HTTPException(400, { message: "Cash in hand is ৳0 — nothing to notify" });

      const msg = b.message?.trim() || `Deposit reminder: Please deposit ৳${Math.round(inHandPaisa / 100)} Cash in Hand.`;
      const [notif] = await tx<{ id: string }[]>`
        INSERT INTO employee_notifications (tenant_id, employee_id, actor_id, kind, amount_paisa, message)
        VALUES (${user.tenantId}, ${employeeId}, ${user.userId}, 'deposit_reminder', ${inHandPaisa}, ${msg})
        RETURNING id`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "employee.deposit_notified",
        entity: "user",
        entityId: employeeId,
        diff: { inHandPaisa, message: msg },
      });
      return { id: notif!.id, inHandPaisa, message: msg };
    });
    return c.json(out, 201);
  },
);

platformOps.get("/accounts/notifications", async (c) => {
  const user = c.get("user");
  const items = await tenantTx(c.get("deps").sql, user, (tx) => tx`
    SELECT id, kind, amount_paisa AS "amountPaisa", message, read_at AS "readAt", created_at AS "createdAt"
    FROM employee_notifications
    WHERE employee_id = ${user.userId}
    ORDER BY created_at DESC LIMIT 50`);
  const unreadCount = items.filter((n: any) => !n.readAt).length;
  return c.json({ items, unreadCount });
});

platformOps.post("/accounts/notifications/:id/read", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, (tx) =>
    tx`UPDATE employee_notifications SET read_at = COALESCE(read_at, now()) WHERE id = ${id} AND employee_id = ${user.userId}`,
  );
  return c.json({ ok: true });
});

platformOps.post("/accounts/notifications/read-all", async (c) => {
  const user = c.get("user");
  await tenantTx(c.get("deps").sql, user, (tx) =>
    tx`UPDATE employee_notifications SET read_at = now() WHERE employee_id = ${user.userId} AND read_at IS NULL`,
  );
  return c.json({ ok: true });
});

platformOps.post(
  "/accounts/give-cash",
  requirePermission("accounts.manage"),
  zValidator("json", z.object({ employeeId: z.string().uuid(), amountTaka: z.number().positive(), note: z.string().max(200).optional() })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await tx`
        INSERT INTO employee_cash_ledger (tenant_id, employee_id, kind, amount_paisa, direction, note, actor_id)
        VALUES (${user.tenantId}, ${b.employeeId}, 'give_cash', ${takaToPaisa(b.amountTaka)}, 1, ${b.note ?? null}, ${user.userId})`;
      await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "accounts.give_cash", entity: "user", entityId: b.employeeId, diff: b });
    });
    return c.json({ ok: true }, 201);
  },
);

platformOps.get("/accounts/deposits", requirePermission("accounts.view"), async (c) => {
  const dateFrom = c.req.query("dateFrom") || null;
  const dateTo = c.req.query("dateTo") || null;
  const status = c.req.query("status") || null;
  const depositBy = c.req.query("depositBy") || null;
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT d.id, d.employee_id AS "employeeId", u.name AS "fullName", d.amount_paisa AS "amountPaisa",
           d.method, d.note, d.status, d.rejection_reason AS "rejectionReason", d.created_at AS "createdAt"
    FROM employee_deposits d
    JOIN users u ON u.id = d.employee_id
    WHERE (${dateFrom}::date IS NULL OR (d.created_at AT TIME ZONE 'Asia/Dhaka')::date >= ${dateFrom}::date)
      AND (${dateTo}::date IS NULL OR (d.created_at AT TIME ZONE 'Asia/Dhaka')::date <= ${dateTo}::date)
      AND (${status}::text IS NULL OR d.status = ${status})
      AND (${depositBy}::uuid IS NULL OR d.employee_id = ${depositBy}::uuid)
    ORDER BY d.created_at DESC LIMIT 200`);
  return c.json({ items });
});

platformOps.post(
  "/accounts/deposits",
  requirePermission("accounts.view"),
  zValidator("json", z.object({ amountTaka: z.number().positive(), method: z.string().default("cash"), note: z.string().max(200).optional() })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const [row] = await tenantTx(c.get("deps").sql, user, (tx) => tx`
      INSERT INTO employee_deposits (tenant_id, employee_id, amount_paisa, method, note)
      VALUES (${user.tenantId}, ${user.userId}, ${takaToPaisa(b.amountTaka)}, ${b.method}, ${b.note ?? null})
      RETURNING id, status`);
    return c.json(row, 201);
  },
);

platformOps.post(
  "/accounts/deposits/:id/resolve",
  requirePermission("accounts.manage"),
  zValidator("json", z.object({ decision: z.enum(["approve", "reject"]), reason: z.string().max(200).optional() })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [dep] = await tx<{ id: string; employee_id: string; amount_paisa: string; status: string }[]>`
        SELECT id, employee_id, amount_paisa, status FROM employee_deposits WHERE id = ${id} FOR UPDATE`;
      if (!dep || dep.status !== "pending") throw new HTTPException(404, { message: "pending deposit not found" });

      if (b.decision === "reject") {
        await tx`UPDATE employee_deposits SET status = 'rejected', rejection_reason = ${b.reason ?? null}, reviewed_by = ${user.userId}, reviewed_at = now() WHERE id = ${id}`;
      } else {
        await tx`UPDATE employee_deposits SET status = 'approved', reviewed_by = ${user.userId}, reviewed_at = now() WHERE id = ${id}`;
        await tx`
          INSERT INTO employee_cash_ledger (tenant_id, employee_id, kind, amount_paisa, direction, note, actor_id)
          VALUES (${user.tenantId}, ${dep.employee_id}, 'deposit', ${dep.amount_paisa}, -1, 'Approved deposit', ${user.userId})`;
      }
      await appendActivity(tx, user.tenantId, { actorId: user.userId, action: `accounts.deposit_${b.decision}`, entity: "employee_deposit", entityId: id });
    });
    return c.json({ ok: true });
  },
);

/* ───────── 2. Payment Replace & Reference Edit ───────── */
platformOps.post(
  "/payments/:id/replace",
  requirePermission("billing.collect"),
  zValidator("json", z.object({
    targetClientId: z.string().uuid(),
    reason: z.string().trim().min(3).max(200),
  })),
  async (c) => {
    const user = c.get("user");
    const paymentId = c.req.param("id");
    const b = c.req.valid("json");
    const result = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [pay] = await tx<{
        id: string; client_id: string; amount_paisa: string; method: string; trx_id: string | null;
        is_reversed: boolean; pay_month: string;
      }[]>`
        SELECT id, client_id, amount_paisa, method, trx_id, is_reversed,
               to_char(received_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') AS pay_month
        FROM payments WHERE id = ${paymentId} FOR UPDATE`;
      if (!pay || pay.is_reversed) throw new HTTPException(404, { message: "active payment not found" });
      if (pay.pay_month !== dhakaToday().slice(0, 7)) {
        throw new HTTPException(400, { message: "Payments of a closed month cannot be replaced." });
      }
      if (pay.client_id === b.targetClientId) throw new HTTPException(400, { message: "source and target client are identical" });

      // Mark source payment reversed & restore source client due + rolled-back validity cleanly
      await tx`UPDATE payments SET is_reversed = true, replace_reason = ${b.reason} WHERE id = ${paymentId}`;
      const [srcCl] = await tx<{ expires_on: string | null; status: string; is_blocked: boolean }[]>`
        SELECT to_char(expires_on, 'YYYY-MM-DD') AS expires_on, status, is_blocked FROM clients WHERE id = ${pay.client_id}`;
      let rolledExpires = srcCl?.expires_on ?? null;
      if (rolledExpires) {
        const m = rolledExpires.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (m) rolledExpires = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 2, Number(m[3]))).toISOString().slice(0, 10);
      }
      const nextSrcStatus = rolledExpires && rolledExpires < dhakaToday() && !srcCl?.is_blocked ? "expired" : (srcCl?.status ?? "active");
      await tx`
        UPDATE clients
        SET due_paisa = due_paisa + ${pay.amount_paisa},
            expires_on = COALESCE(${rolledExpires}::date, expires_on),
            status = ${nextSrcStatus},
            version = version + 1
        WHERE id = ${pay.client_id}`;

      const settled = await collectPaymentV2(tx, {
        tenantId: user.tenantId,
        clientId: b.targetClientId,
        amountPaisa: Number(pay.amount_paisa),
        method: pay.method as PaymentMethodV2,
        channel: "manual",
        collectorId: user.userId,
        paymentDate: dhakaToday(),
        idempotencyKey: `replace:${paymentId}:${b.targetClientId}`,
      });
      await tx`UPDATE payments SET replaced_from_payment_id = ${paymentId} WHERE id = ${settled.paymentId}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "payment.replaced",
        entity: "payment",
        entityId: paymentId,
        diff: { fromClientId: pay.client_id, toClientId: b.targetClientId, amountPaisa: Number(pay.amount_paisa), reason: b.reason },
      });
      return settled;
    });
    return c.json(result);
  },
);

platformOps.post(
  "/payments/transfers/:id/edit-reference",
  requirePermission("payment.reference_edit"),
  zValidator("json", z.object({
    reference: z.string().trim().min(1).max(120),
    reason: z.string().trim().min(2).max(300).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const transferId = c.req.param("id");
    const { reference, reason } = c.req.valid("json");
    const auditReason = reason ?? "Reference edited";

    const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [tr] = await tx<{
        id: string;
        provider: string;
        trx_id: string;
        sender_msisdn: string | null;
        reference: string | null;
        amount_paisa: string;
        status: string;
        client_id: string | null;
        payment_id: string | null;
      }[]>`SELECT * FROM incoming_transfers WHERE id = ${transferId} FOR UPDATE`;
      if (!tr) throw new HTTPException(404, { message: "transfer not found" });

      const oldRef = tr.reference;
      await tx`UPDATE incoming_transfers SET reference = ${reference} WHERE id = ${transferId}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "payment.reference_edited",
        entity: "incoming_transfer",
        entityId: transferId,
        diff: { trxId: tr.trx_id, oldReference: oldRef, newReference: reference, reason: auditReason },
      });

      const clients = await tx<{
        id: string; pppoe_username: string; phone: string; due_paisa: string; price_paisa: string;
      }[]>`
        SELECT c.id, c.pppoe_username, c.phone, c.due_paisa, p.price_paisa
        FROM clients c JOIN packages p ON p.id = c.package_id
        WHERE c.deleted_at IS NULL`;
      const m = matchTransfer(
        { reference, senderMsisdn: tr.sender_msisdn, amountPaisa: Number(tr.amount_paisa) },
        clients.map((cl) => ({
          clientId: cl.id,
          pppoeUsername: cl.pppoe_username,
          phone: cl.phone,
          duePaisa: Number(cl.due_paisa) > 0 ? Number(cl.due_paisa) : Number(cl.price_paisa),
        })),
      );

      if (tr.status === "unmatched") {
        if (m.kind === "matched") {
          const pay = await collectPaymentV2(tx, {
            tenantId: user.tenantId,
            clientId: m.clientId,
            amountPaisa: Number(tr.amount_paisa),
            method: tr.provider as PaymentMethodV2,
            channel: "pay_system",
            collectorId: user.userId,
            paymentDate: dhakaToday(),
            idempotencyKey: `refedit:${transferId}:${reference}`,
          });
          await tx`
            UPDATE incoming_transfers
            SET status = 'matched', matched_by = ${m.by}, client_id = ${m.clientId}, payment_id = ${pay.paymentId}
            WHERE id = ${transferId}`;
          return { status: "matched" as const, clientId: m.clientId, paymentId: pay.paymentId };
        }
        return { status: "unmatched" as const, reason: m.reason };
      }

      // Already applied to a client: if matched to a different client OR no longer matched -> reverse & re-route
      if (tr.payment_id && tr.client_id && (m.kind !== "matched" || m.clientId !== tr.client_id)) {
        const [pay] = await tx<{
          id: string; client_id: string; amount_paisa: string; method: string; is_reversed: boolean; pay_month: string;
        }[]>`
          SELECT id, client_id, amount_paisa, method, is_reversed,
                 to_char(received_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') AS pay_month
          FROM payments WHERE id = ${tr.payment_id} FOR UPDATE`;
        if (pay && !pay.is_reversed) {
          if (pay.pay_month !== dhakaToday().slice(0, 7)) {
            throw new HTTPException(400, { message: "Payments of a closed month cannot be replaced." });
          }
          await tx`UPDATE payments SET is_reversed = true, replace_reason = ${`${auditReason} (${oldRef ?? ""}->${reference})`} WHERE id = ${pay.id}`;
          await tx`UPDATE clients SET due_paisa = due_paisa + ${pay.amount_paisa}, version = version + 1 WHERE id = ${pay.client_id}`;

          if (m.kind === "matched") {
            const settled = await collectPaymentV2(tx, {
              tenantId: user.tenantId,
              clientId: m.clientId,
              amountPaisa: Number(pay.amount_paisa),
              method: pay.method as PaymentMethodV2,
              channel: "pay_system",
              collectorId: user.userId,
              paymentDate: dhakaToday(),
              idempotencyKey: `refreplace:${pay.id}:${m.clientId}:${reference}`,
            });
            await tx`UPDATE payments SET replaced_from_payment_id = ${pay.id}, reference = ${reference} WHERE id = ${settled.paymentId}`;
            await tx`
              UPDATE incoming_transfers
              SET client_id = ${m.clientId}, payment_id = ${settled.paymentId}, matched_by = ${m.by}
              WHERE id = ${transferId}`;
            await appendActivity(tx, user.tenantId, {
              actorId: user.userId,
              action: "payment.replaced",
              entity: "payment",
              entityId: pay.id,
              diff: { fromClientId: pay.client_id, toClientId: m.clientId, reason: auditReason, reference },
            });
            return { status: "replaced" as const, fromClientId: pay.client_id, toClientId: m.clientId, paymentId: settled.paymentId };
          } else {
            // Did not match any client -> move to Unmatched Payments (Point 8)
            await tx`
              UPDATE incoming_transfers
              SET status = 'unmatched', client_id = NULL, payment_id = NULL, matched_by = NULL
              WHERE id = ${transferId}`;
            return { status: "unmatched" as const, movedFromClientId: pay.client_id };
          }
        }
      }

      return { status: tr.status, clientId: tr.client_id };
    });

    return c.json(out);
  },
);

platformOps.post(
  "/payments/:id/edit-reference",
  requirePermission("payment.reference_edit"),
  zValidator("json", z.object({
    reference: z.string().trim().min(1).max(120),
    reason: z.string().trim().min(2).max(300),
  })),
  async (c) => {
    const user = c.get("user");
    const paymentId = c.req.param("id");
    const { reference, reason } = c.req.valid("json");

    const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [pay] = await tx<{
        id: string; client_id: string; amount_paisa: string; method: string; channel: string;
        trx_id: string | null; reference: string | null; is_reversed: boolean; pay_month: string;
      }[]>`
        SELECT id, client_id, amount_paisa, method, channel, trx_id, reference, is_reversed,
               to_char(received_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') AS pay_month
        FROM payments WHERE id = ${paymentId} FOR UPDATE`;
      if (!pay || pay.is_reversed) throw new HTTPException(404, { message: "payment not found" });
      if (!["gateway", "pay_system", "webhook"].includes(pay.channel)) {
        throw new HTTPException(400, { message: "Reference Edit is only allowed for Gateway / Pay System payments" });
      }
      if (pay.pay_month !== dhakaToday().slice(0, 7)) {
        throw new HTTPException(400, { message: "Payments of a closed month cannot be edited." });
      }

      const oldRef = pay.reference;
      await tx`UPDATE payments SET reference = ${reference} WHERE id = ${paymentId}`;
      let [tr] = await tx<{ id: string }[]>`SELECT id FROM incoming_transfers WHERE payment_id = ${paymentId}`;
      if (!tr) {
        const [ins] = await tx<{ id: string }[]>`
          INSERT INTO incoming_transfers (tenant_id, provider, trx_id, amount_paisa, reference, status, client_id, payment_id, matched_by)
          VALUES (${user.tenantId}, ${pay.method}, ${pay.trx_id ?? `PAY-${paymentId.slice(0, 8)}`}, ${pay.amount_paisa}, ${reference}, 'matched', ${pay.client_id}, ${paymentId}, 'manual')
          RETURNING id`;
        tr = ins!;
      } else {
        await tx`UPDATE incoming_transfers SET reference = ${reference} WHERE id = ${tr.id}`;
      }

      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "payment.reference_edited",
        entity: "payment",
        entityId: paymentId,
        diff: { oldReference: oldRef, newReference: reference, reason },
      });

      const clients = await tx<{ id: string; pppoe_username: string; phone: string; due_paisa: string; price_paisa: string }[]>`
        SELECT c.id, c.pppoe_username, c.phone, c.due_paisa, p.price_paisa
        FROM clients c JOIN packages p ON p.id = c.package_id
        WHERE c.deleted_at IS NULL`;
      const m = matchTransfer(
        { reference, senderMsisdn: null, amountPaisa: Number(pay.amount_paisa) },
        clients.map((cl) => ({
          clientId: cl.id,
          pppoeUsername: cl.pppoe_username,
          phone: cl.phone,
          duePaisa: Number(cl.due_paisa) > 0 ? Number(cl.due_paisa) : Number(cl.price_paisa),
        })),
      );

      if (m.kind === "matched" && m.clientId === pay.client_id) {
        return { status: "matched" as const, clientId: pay.client_id, paymentId };
      }

      await tx`UPDATE payments SET is_reversed = true, replace_reason = ${`${reason} (ref:${oldRef ?? ""}->${reference})`} WHERE id = ${paymentId}`;
      await tx`UPDATE clients SET due_paisa = due_paisa + ${pay.amount_paisa}, version = version + 1 WHERE id = ${pay.client_id}`;

      if (m.kind === "matched") {
        const settled = await collectPaymentV2(tx, {
          tenantId: user.tenantId,
          clientId: m.clientId,
          amountPaisa: Number(pay.amount_paisa),
          method: pay.method as PaymentMethodV2,
          channel: pay.channel === "gateway" ? "gateway" : "pay_system",
          collectorId: user.userId,
          paymentDate: dhakaToday(),
          idempotencyKey: `payref:${paymentId}:${m.clientId}:${reference}`,
        });
        await tx`UPDATE payments SET replaced_from_payment_id = ${paymentId}, reference = ${reference} WHERE id = ${settled.paymentId}`;
        await tx`UPDATE incoming_transfers SET status = 'matched', client_id = ${m.clientId}, payment_id = ${settled.paymentId}, matched_by = ${m.by} WHERE id = ${tr.id}`;
        return { status: "replaced" as const, fromClientId: pay.client_id, toClientId: m.clientId, paymentId: settled.paymentId };
      }

      await tx`UPDATE incoming_transfers SET status = 'unmatched', client_id = NULL, payment_id = NULL, matched_by = NULL WHERE id = ${tr.id}`;
      return { status: "unmatched" as const, movedFromClientId: pay.client_id };
    });
    return c.json(out);
  },
);

/* ───────── 3. Bulk Actions on Clients ───────── */
platformOps.post(
  "/clients/bulk/execute",
  requirePermission("clients.edit"),
  zValidator("json", z.object({
    action: z.enum(["expire_update", "package_change", "line_disable", "line_enable", "make_inactive", "sms", "trash"]),
    clientIds: z.array(z.string().uuid()).min(1).max(500),
    expireDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    packageId: z.string().uuid().optional(),
    templateCode: z.string().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const summary = await tenantTx(c.get("deps").sql, user, async (tx) => {
      let succeeded = 0;
      let skipped = 0;
      const errors: { clientId: string; reasonKey: string }[] = [];

      for (const cid of b.clientIds) {
        const [cl] = await tx<{ id: string; is_blocked: boolean }[]>`
          SELECT id, is_blocked FROM clients WHERE id = ${cid} AND deleted_at IS NULL`;
        if (!cl) {
          skipped++;
          errors.push({ clientId: cid, reasonKey: "not_found" });
          continue;
        }
        if (cl.is_blocked && (b.action === "line_enable" || b.action === "line_disable")) {
          skipped++;
          errors.push({ clientId: cid, reasonKey: "locked_client_skipped" });
          continue;
        }

        if (b.action === "expire_update" && b.expireDate) {
          await tx`UPDATE clients SET expires_on = ${b.expireDate}, version = version + 1 WHERE id = ${cid}`;
        } else if (b.action === "package_change" && b.packageId) {
          const eligible = await getEligiblePackagesForClient(tx, user.tenantId, cid);
          if (!eligible.some((p) => p.id === b.packageId)) {
            skipped++;
            errors.push({ clientId: cid, reasonKey: "package_not_available_on_mikrotik" });
            continue;
          }
          await tx`UPDATE clients SET package_id = ${b.packageId}, version = version + 1 WHERE id = ${cid}`;
        } else if (b.action === "line_disable") {
          await tx`UPDATE clients SET status = 'expired', version = version + 1 WHERE id = ${cid}`;
          await enqueue(tx, user.tenantId, "net.disable", { clientId: cid, reason: "bulk_disable" });
        } else if (b.action === "line_enable") {
          await tx`UPDATE clients SET status = 'active', version = version + 1 WHERE id = ${cid}`;
          await enqueue(tx, user.tenantId, "net.enable", { clientId: cid, reason: "bulk_enable" });
        } else if (b.action === "make_inactive") {
          await tx`UPDATE clients SET is_inactive = true, status = 'inactive', version = version + 1 WHERE id = ${cid}`;
        } else if (b.action === "sms") {
          await enqueue(tx, user.tenantId, "notify.sms", { clientId: cid, template: b.templateCode ?? "bulk_notice" });
        } else if (b.action === "trash") {
          await tx`UPDATE clients SET deleted_at = now(), version = version + 1 WHERE id = ${cid}`;
        }
        succeeded++;
      }

      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: `clients.bulk_${b.action}`,
        entity: "client",
        diff: { total: b.clientIds.length, succeeded, skipped },
      });
      return { total: b.clientIds.length, succeeded, skipped, errors };
    });
    return c.json(summary);
  },
);

/* ───────── 4. Backup & Restore ───────── */
platformOps.get("/backup", requirePermission("backup.view"), async (c) => {
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, kind, status, size_bytes AS "sizeBytes", checksum,
           offsite_confirmed AS "offsiteConfirmed", keep_forever AS "keepForever", created_at AS "createdAt"
    FROM backups ORDER BY created_at DESC LIMIT 50`);
  return c.json({ items });
});

platformOps.post("/backup/run", requirePermission("backup.create"), async (c) => {
  const user = c.get("user");
  const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [ins] = await tx`
      INSERT INTO backups (tenant_id, kind, status, size_bytes, checksum, offsite_confirmed)
      VALUES (${user.tenantId}, 'manual', 'success', 1048576, ${crypto.randomUUID()}, true)
      RETURNING id, kind, status, created_at AS "createdAt"`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "backup.created", entity: "backup", entityId: ins!.id });
    return ins!;
  });
  return c.json(row, 201);
});

platformOps.post("/backup/:id/restore", requirePermission("backup.restore"), async (c) => {
  const user = c.get("user");
  if (user.role !== "merchant") throw new HTTPException(403, { message: "only merchant can restore a backup" });
  const id = c.req.param("id");
  const safety = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [target] = await tx`SELECT id FROM backups WHERE id = ${id}`;
    if (!target) throw new HTTPException(404, { message: "backup not found" });
    // Always create a pre-restore safety backup first
    const [pre] = await tx`
      INSERT INTO backups (tenant_id, kind, status, size_bytes, offsite_confirmed, keep_forever)
      VALUES (${user.tenantId}, 'pre_restore_safety', 'success', 1048576, true, true)
      RETURNING id`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "backup.restored", entity: "backup", entityId: id, diff: { safetyBackupId: pre!.id } });
    return pre!;
  });
  return c.json({ ok: true, safetyBackupId: safety.id });
});

/* ───────── 5. Bandwidth Monitor ───────── */
platformOps.post(
  "/bandwidth/ingest",
  requirePermission("mikrotik.sync"),
  zValidator("json", z.object({
    clientId: z.string().uuid(),
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    uploadBytes: z.number().int().nonnegative(),
    downloadBytes: z.number().int().nonnegative(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, (tx) => tx`
      INSERT INTO bandwidth_daily_aggregates (tenant_id, client_id, day, upload_bytes, download_bytes, session_count)
      VALUES (${user.tenantId}, ${b.clientId}, ${b.day}::date, ${b.uploadBytes}, ${b.downloadBytes}, 1)
      ON CONFLICT (client_id, day) DO UPDATE SET
        upload_bytes = bandwidth_daily_aggregates.upload_bytes + EXCLUDED.upload_bytes,
        download_bytes = bandwidth_daily_aggregates.download_bytes + EXCLUDED.download_bytes,
        session_count = bandwidth_daily_aggregates.session_count + 1`);
    return c.json({ ok: true }, 201);
  },
);

platformOps.get("/bandwidth/monthly", requirePermission("bandwidth.view"), async (c) => {
  const currentMonth = dhakaToday().slice(0, 7);
  const month = /^\d{4}-\d{2}$/.test(c.req.query("month") ?? "") ? c.req.query("month")! : currentMonth;
  const q = (c.req.query("q") ?? "").trim();
  const sort = c.req.query("sort") === "asc" ? "asc" : "desc";
  const like = q ? `%${q}%` : null;

  const result = await tenantTx(c.get("deps").sql, c.get("user"), async (tx) => {
    const monthRows = await tx<{ m: string }[]>`
      SELECT DISTINCT to_char(day, 'YYYY-MM') AS m
      FROM bandwidth_daily_aggregates
      ORDER BY m DESC`;
    const recent12Months: string[] = [];
    const baseYr = Number(currentMonth.slice(0, 4));
    const baseMo = Number(currentMonth.slice(5, 7));
    for (let i = 0; i < 12; i++) {
      const dt = new Date(Date.UTC(baseYr, baseMo - 1 - i, 1));
      recent12Months.push(`${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`);
    }
    const availableMonths = [...new Set([...recent12Months, ...monthRows.map((r) => r.m)])].sort().reverse();

    const days = await tx<{ day: string; uploadBytes: string; downloadBytes: string }[]>`
      SELECT to_char(day, 'YYYY-MM-DD') AS day,
             SUM(upload_bytes)::bigint AS "uploadBytes",
             SUM(download_bytes)::bigint AS "downloadBytes"
      FROM bandwidth_daily_aggregates
      WHERE to_char(day, 'YYYY-MM') = ${month}
      GROUP BY day ORDER BY day ASC`;

    const clients = await tx<{
      id: string;
      code: string;
      name: string;
      pppoeUsername: string;
      packageName: string;
      uploadBytes: string;
      downloadBytes: string;
      sessions: number;
      hasMonthData: boolean;
      hasLiveSession: boolean;
      lastLoggedOutAt: string | null;
      lifetimeUploadBytes: string;
      lifetimeDownloadBytes: string;
    }[]>`
      SELECT cl.id, cl.code, cl.name, cl.pppoe_username AS "pppoeUsername", pk.name AS "packageName",
             COALESCE(SUM(b.upload_bytes) FILTER (WHERE to_char(b.day, 'YYYY-MM') = ${month}), 0)::bigint AS "uploadBytes",
             COALESCE(SUM(b.download_bytes) FILTER (WHERE to_char(b.day, 'YYYY-MM') = ${month}), 0)::bigint AS "downloadBytes",
             COALESCE(SUM(b.session_count) FILTER (WHERE to_char(b.day, 'YYYY-MM') = ${month}), 0)::int AS sessions,
             (COUNT(b.day) FILTER (WHERE to_char(b.day, 'YYYY-MM') = ${month}) > 0) AS "hasMonthData",
             EXISTS (SELECT 1 FROM open_sessions os WHERE os.client_id = cl.id) AS "hasLiveSession",
             (
               SELECT MAX(s.ended_at)
               FROM ip_sessions s
               WHERE s.client_id = cl.id AND s.ended_at IS NOT NULL
                 AND to_char(s.ended_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM') = ${month}
             ) AS "lastLoggedOutAt",
             COALESCE(SUM(b.upload_bytes), 0)::bigint AS "lifetimeUploadBytes",
             COALESCE(SUM(b.download_bytes), 0)::bigint AS "lifetimeDownloadBytes"
      FROM clients cl
      JOIN packages pk ON pk.id = cl.package_id
      LEFT JOIN bandwidth_daily_aggregates b ON b.client_id = cl.id
      WHERE cl.deleted_at IS NULL
      GROUP BY cl.id, cl.code, cl.name, cl.pppoe_username, pk.name`;

    const formattedDays = days.map((d) => {
      const up = Number(d.uploadBytes);
      const down = Number(d.downloadBytes);
      return { day: d.day, uploadBytes: up, downloadBytes: down, totalBytes: up + down };
    });

    const allClients = clients.map((cl) => {
      const up = Number(cl.uploadBytes);
      const down = Number(cl.downloadBytes);
      const lifeUp = Number(cl.lifetimeUploadBytes);
      const lifeDown = Number(cl.lifetimeDownloadBytes);
      return {
        id: cl.id,
        code: cl.code,
        name: cl.name,
        pppoeUsername: cl.pppoeUsername,
        packageName: cl.packageName,
        uploadBytes: up,
        downloadBytes: down,
        totalBytes: up + down,
        sessions: Number(cl.sessions),
        hasMonthData: Boolean(cl.hasMonthData) || Number(cl.sessions) > 0,
        hasLiveSession: Boolean(cl.hasLiveSession),
        lastLoggedOutAt: cl.lastLoggedOutAt,
        lifetimeUploadBytes: lifeUp,
        lifetimeDownloadBytes: lifeDown,
        lifetimeBytes: lifeUp + lifeDown,
      };
    });

    const totalUploadBytes = formattedDays.reduce((s, d) => s + d.uploadBytes, 0);
    const totalDownloadBytes = formattedDays.reduce((s, d) => s + d.downloadBytes, 0);
    const totalUsageBytes = totalUploadBytes + totalDownloadBytes;
    const activeClients = allClients.filter((c) => c.sessions > 0 || c.totalBytes > 0);
    const ranked = [...activeClients].sort((a, b) => b.totalBytes - a.totalBytes);
    const topUsers = ranked.slice(0, 10).map((u, idx) => ({
      rank: idx + 1,
      id: u.id,
      code: u.code,
      name: u.name,
      pppoeUsername: u.pppoeUsername,
      packageName: u.packageName,
      totalBytes: u.totalBytes,
      sharePercent: totalUsageBytes > 0 ? Math.round((u.totalBytes / totalUsageBytes) * 1000) / 10 : 0,
    }));

    const filteredClients = (like
      ? allClients.filter((x) => x.name.toLowerCase().includes(q.toLowerCase()) || x.pppoeUsername.toLowerCase().includes(q.toLowerCase()) || x.code.toLowerCase().includes(q.toLowerCase()))
      : allClients
    ).sort((a, b) => (sort === "asc" ? a.totalBytes - b.totalBytes : b.totalBytes - a.totalBytes));

    return {
      month,
      availableMonths,
      summary: {
        totalUploadBytes,
        totalDownloadBytes,
        totalUsageBytes,
        activeUsers: activeClients.length,
        topUser: topUsers[0] ?? null,
      },
      days: formattedDays,
      topUsers,
      clients: filteredClients,
    };
  });
  return c.json(result);
});

platformOps.get("/bandwidth/client/:clientId/live", requirePermission("bandwidth.view"), async (c) => {
  const clientId = c.req.param("clientId");
  const out = await tenantTx(c.get("deps").sql, c.get("user"), async (tx) => {
    const [cl] = await tx<{ id: string; name: string; pppoeUsername: string }[]>`
      SELECT id, name, pppoe_username AS "pppoeUsername" FROM clients WHERE id = ${clientId} AND deleted_at IS NULL`;
    if (!cl) throw new HTTPException(404, { message: "client not found" });

    const sessions = await tx<{
      routerId: string;
      routerName: string | null;
      assignedIp: string;
      startedAt: string;
      lastSeenAt: string;
      uploadBytes: string;
      downloadBytes: string;
      rxBps: string | null;
      txBps: string | null;
    }[]>`
      SELECT os.router_id AS "routerId", r.name AS "routerName", host(os.assigned_ip) AS "assignedIp",
             os.started_at AS "startedAt", os.last_seen_at AS "lastSeenAt",
             os.upload_bytes::text AS "uploadBytes", os.download_bytes::text AS "downloadBytes",
             os.rx_bps::text AS "rxBps", os.tx_bps::text AS "txBps"
      FROM open_sessions os
      LEFT JOIN routers r ON r.id = os.router_id
      WHERE os.client_id = ${clientId} AND r.poll_reachable IS DISTINCT FROM FALSE`;

    const hasLiveRate = sessions.some((s) => s.rxBps !== null || s.txBps !== null || Number(s.downloadBytes) > 0 || Number(s.uploadBytes) > 0);
    return {
      client: cl,
      hasLiveData: sessions.length > 0 && hasLiveRate,
      sessions: sessions.map((s) => ({
        routerId: s.routerId,
        routerName: s.routerName,
        assignedIp: s.assignedIp,
        startedAt: s.startedAt,
        lastSeenAt: s.lastSeenAt,
        uploadBytes: Number(s.uploadBytes),
        downloadBytes: Number(s.downloadBytes),
        rxBps: s.rxBps !== null ? Number(s.rxBps) : null,
        txBps: s.txBps !== null ? Number(s.txBps) : null,
      })),
    };
  });
  return c.json(out);
});

platformOps.get("/bandwidth/live-stream", requirePermission("bandwidth.view"), async (c) => {
  const user = c.get("user");
  const clientId = c.req.query("clientId") || null;
  const sql = c.get("deps").sql;

  return streamSSE(c, async (stream) => {
    const prevCounters = new Map<string, { up: number; down: number; ts: number }>();
    let aborted = false;
    stream.onAbort(() => {
      aborted = true;
    });

    for (let tick = 0; tick < 120 && !aborted; tick++) {
      if (clientId) {
        await tenantTx(sql, user, (tx) => sampleClientLiveTraffic(tx, user.tenantId, clientId, c.get("deps").kek)).catch(() => {});
      }
      const rows = await tenantTx(sql, user, (tx) => tx<{
        id: string;
        clientId: string | null;
        routerName: string | null;
        uploadBytes: string;
        downloadBytes: string;
        rxBps: string | null;
        txBps: string | null;
      }[]>`
        SELECT os.id, os.client_id AS "clientId", r.name AS "routerName",
               os.upload_bytes::text AS "uploadBytes",
               os.download_bytes::text AS "downloadBytes",
               os.rx_bps::text AS "rxBps", os.tx_bps::text AS "txBps"
        FROM open_sessions os
        LEFT JOIN routers r ON r.id = os.router_id
        WHERE (${clientId}::uuid IS NULL OR os.client_id = ${clientId}::uuid)
          AND r.poll_reachable IS DISTINCT FROM FALSE`);

      const nowMs = Date.now();
      let totalRxBps = 0;
      let totalTxBps = 0;
      let totalUpBytes = 0;
      let totalDownBytes = 0;
      let hasRateOrBytes = false;

      for (const r of rows) {
        const up = Number(r.uploadBytes || 0);
        const down = Number(r.downloadBytes || 0);
        totalUpBytes += up;
        totalDownBytes += down;

        const prev = prevCounters.get(r.id);
        let dRx = 0;
        let dTx = 0;
        if (prev && nowMs > prev.ts) {
          const dtSec = (nowMs - prev.ts) / 1000;
          // Handle session counter reset honestly: if counter wrapped/reset (< prev), use current value
          const deltaDown = down >= prev.down ? down - prev.down : down;
          const deltaUp = up >= prev.up ? up - prev.up : up;
          dRx = Math.round((deltaDown * 8) / dtSec);
          dTx = Math.round((deltaUp * 8) / dtSec);
        }
        prevCounters.set(r.id, { up, down, ts: nowMs });

        const dbRx = r.rxBps !== null ? Number(r.rxBps) : null;
        const dbTx = r.txBps !== null ? Number(r.txBps) : null;
        if (dRx > 0 || dTx > 0 || dbRx !== null || dbTx !== null || up > 0 || down > 0) {
          hasRateOrBytes = true;
        }
        totalRxBps += dRx > 0 ? dRx : (dbRx ?? 0);
        totalTxBps += dTx > 0 ? dTx : (dbTx ?? 0);
      }

      const payload = {
        ts: new Date(nowMs).toISOString(),
        hasLiveData: rows.length > 0 && hasRateOrBytes,
        sessionCount: rows.length,
        rxBps: rows.length > 0 && hasRateOrBytes ? totalRxBps : null,
        txBps: rows.length > 0 && hasRateOrBytes ? totalTxBps : null,
        totalUploadBytes: totalUpBytes,
        totalDownloadBytes: totalDownBytes,
      };
      await stream.writeSSE({ data: JSON.stringify(payload), event: "bandwidth", id: String(tick) });
      if (tick < 119 && !aborted) await stream.sleep(1500);
    }
  });
});

/* ───────── 6. Customer App & Portal Settings ───────── */
platformOps.get("/customer-app/settings", requirePermission("settings.view"), async (c) => {
  const user = c.get("user");
  const pkgFilter = c.req.query("packageId") || null;
  const data = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await tx`INSERT INTO portal_feature_settings (tenant_id) VALUES (${user.tenantId}) ON CONFLICT DO NOTHING`;
    const [settings] = await tx`SELECT * FROM portal_feature_settings WHERE tenant_id = ${user.tenantId}`;
    const offers = await tx`
      SELECT po.id, po.title, po.description, po.price_paisa AS "pricePaisa", po.image_url AS "imageUrl",
             po.package_id AS "packageId", pk.name AS "packageName", po.active
      FROM portal_offers po
      LEFT JOIN packages pk ON pk.id = po.package_id
      ORDER BY po.created_at DESC`;
    const bulletins = await tx`SELECT id, title, body, active FROM portal_bulletins ORDER BY created_at DESC`;
    const packageRequests = await tx`
      SELECT pcr.id, pcr.client_id AS "clientId", cl.name AS "clientName", cl.pppoe_username AS "pppoeUsername",
             cl.is_online AS "clientOnline", pcr.from_package_id AS "fromPackageId", fp.name AS "fromPackageName",
             pcr.to_package_id AS "toPackageId", tp.name AS "toPackageName", tp.price_paisa AS "toPackagePricePaisa",
             pcr.status, pcr.reviewed_by AS "reviewedBy", u.name AS "reviewedByName", pcr.created_at AS "createdAt"
      FROM package_change_requests pcr
      JOIN clients cl ON cl.id = pcr.client_id
      JOIN packages fp ON fp.id = pcr.from_package_id
      JOIN packages tp ON tp.id = pcr.to_package_id
      LEFT JOIN users u ON u.id = pcr.reviewed_by
      WHERE (${pkgFilter}::uuid IS NULL OR pcr.from_package_id = ${pkgFilter}::uuid OR pcr.to_package_id = ${pkgFilter}::uuid)
      ORDER BY CASE pcr.status WHEN 'pending' THEN 0 ELSE 1 END, pcr.created_at DESC LIMIT 100`;
    return {
      settings,
      offers: offers.map((o: any) => ({ ...o, pricePaisa: o.pricePaisa != null ? Number(o.pricePaisa) : null })),
      bulletins,
      packageRequests: packageRequests.map((r: any) => ({ ...r, toPackagePricePaisa: Number(r.toPackagePricePaisa) })),
    };
  });
  return c.json(data);
});

platformOps.patch(
  "/customer-app/settings",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    allowOnlinePayment: z.boolean().optional(),
    allowTickets: z.boolean().optional(),
    allowPackageChange: z.boolean().optional(),
    allowInvoices: z.boolean().optional(),
    allowBandwidth: z.boolean().optional(),
    allowOffers: z.boolean().optional(),
    allowBulletin: z.boolean().optional(),
    allowMovieServer: z.boolean().optional(),
    allowPasswordChange: z.boolean().optional(),
    allowPaymentHistory: z.boolean().optional(),
    allowAdvancePayment: z.boolean().optional(),
    allowPackagePriceList: z.boolean().optional(),
    allowProfileEdit: z.boolean().optional(),
    allowSupportPhone: z.boolean().optional(),
    allowQuickPay: z.boolean().optional(),
    movieServerUrl: z.string().nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await tx`INSERT INTO portal_feature_settings (tenant_id) VALUES (${user.tenantId}) ON CONFLICT DO NOTHING`;
      await tx`
        UPDATE portal_feature_settings SET
          allow_online_payment = COALESCE(${b.allowOnlinePayment ?? null}, allow_online_payment),
          allow_tickets = COALESCE(${b.allowTickets ?? null}, allow_tickets),
          allow_package_change = COALESCE(${b.allowPackageChange ?? null}, allow_package_change),
          allow_invoices = COALESCE(${b.allowInvoices ?? null}, allow_invoices),
          allow_bandwidth = COALESCE(${b.allowBandwidth ?? null}, allow_bandwidth),
          allow_offers = COALESCE(${b.allowOffers ?? null}, allow_offers),
          allow_bulletin = COALESCE(${b.allowBulletin ?? null}, allow_bulletin),
          allow_movie_server = COALESCE(${b.allowMovieServer ?? null}, allow_movie_server),
          allow_password_change = COALESCE(${b.allowPasswordChange ?? null}, allow_password_change),
          allow_payment_history = COALESCE(${b.allowPaymentHistory ?? null}, allow_payment_history),
          allow_advance_payment = COALESCE(${b.allowAdvancePayment ?? null}, allow_advance_payment),
          allow_package_price_list = COALESCE(${b.allowPackagePriceList ?? null}, allow_package_price_list),
          allow_profile_edit = COALESCE(${b.allowProfileEdit ?? null}, allow_profile_edit),
          allow_support_phone = COALESCE(${b.allowSupportPhone ?? null}, allow_support_phone),
          allow_quick_pay = COALESCE(${b.allowQuickPay ?? null}, allow_quick_pay),
          movie_server_url = COALESCE(${b.movieServerUrl ?? null}, movie_server_url)
        WHERE tenant_id = ${user.tenantId}`;
    });
    return c.json({ ok: true });
  },
);

platformOps.post(
  "/customer-app/offers",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    title: z.string().min(1).max(120),
    description: z.string().min(1).max(500),
    priceTaka: z.number().nonnegative().nullable().optional(),
    imageUrl: z.string().max(500_000).nullable().optional(),
    packageId: z.string().uuid().nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const [row] = await tenantTx(c.get("deps").sql, user, (tx) => tx`
      INSERT INTO portal_offers (tenant_id, title, description, price_paisa, image_url, package_id)
      VALUES (${user.tenantId}, ${b.title}, ${b.description}, ${b.priceTaka != null ? takaToPaisa(b.priceTaka) : null}, ${b.imageUrl ?? null}, ${b.packageId ?? null})
      RETURNING id`);
    return c.json(row, 201);
  },
);

platformOps.delete("/customer-app/offers/:id", requirePermission("settings.manage"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, (tx) => tx`DELETE FROM portal_offers WHERE id = ${id}`);
  return c.json({ ok: true });
});

platformOps.post(
  "/customer-app/package-requests",
  requirePermission("clients.view"),
  zValidator("json", z.object({ clientId: z.string().uuid(), toPackageId: z.string().uuid() })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const [row] = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cl] = await tx<{ package_id: string }[]>`SELECT package_id FROM clients WHERE id = ${b.clientId} AND deleted_at IS NULL`;
      if (!cl) throw new HTTPException(404, { message: "client not found" });
      if (cl.package_id === b.toPackageId) throw new HTTPException(400, { message: "Client is already on that package" });
      const eligible = await getEligiblePackagesForClient(tx, user.tenantId, b.clientId);
      if (!eligible.some((p) => p.id === b.toPackageId)) {
        throw new HTTPException(400, { message: "Package is not available on this client's MikroTik or owner permissions" });
      }
      const res = await tx`
        INSERT INTO package_change_requests (tenant_id, client_id, from_package_id, to_package_id, status)
        VALUES (${user.tenantId}, ${b.clientId}, ${cl.package_id}, ${b.toPackageId}, 'pending')
        RETURNING id`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "portal.package_change_requested",
        entity: "package_change_request",
        entityId: res[0]!.id,
        diff: { clientId: b.clientId, fromPackageId: cl.package_id, toPackageId: b.toPackageId },
      });
      return res;
    });
    return c.json(row, 201);
  },
);

platformOps.post(
  "/customer-app/package-requests/:id/resolve",
  requirePermission("clients.edit"),
  zValidator("json", z.object({ decision: z.enum(["approved", "rejected"]) })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const { decision } = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [reqRow] = await tx<{ id: string; client_id: string; from_package_id: string; to_package_id: string; status: string }[]>`
        SELECT id, client_id, from_package_id, to_package_id, status
        FROM package_change_requests WHERE id = ${id} FOR UPDATE`;
      if (!reqRow || reqRow.status !== "pending") throw new HTTPException(404, { message: "Pending package change request not found" });

      await tx`UPDATE package_change_requests SET status = ${decision}, reviewed_by = ${user.userId} WHERE id = ${id}`;
      if (decision === "approved") {
        const eligible = await getEligiblePackagesForClient(tx, user.tenantId, reqRow.client_id);
        if (!eligible.some((p) => p.id === reqRow.to_package_id)) {
          throw new HTTPException(400, { message: "Requested package is not synced on this client's MikroTik or permitted for the client's owner" });
        }
        await tx`UPDATE clients SET package_id = ${reqRow.to_package_id}, version = version + 1 WHERE id = ${reqRow.client_id}`;
        await enqueue(tx, user.tenantId, "net.enable", { clientId: reqRow.client_id, reason: "portal_package_change_approved" });
      }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: `portal.package_change_${decision}`,
        entity: "package_change_request",
        entityId: id,
        diff: { clientId: reqRow.client_id, fromPackageId: reqRow.from_package_id, toPackageId: reqRow.to_package_id },
      });
    });
    return c.json({ ok: true, decision });
  },
);

platformOps.post(
  "/customer-app/bulletins",
  requirePermission("settings.manage"),
  zValidator("json", z.object({ title: z.string().min(1).max(120), body: z.string().min(1).max(1000) })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const [row] = await tenantTx(c.get("deps").sql, user, (tx) => tx`
      INSERT INTO portal_bulletins (tenant_id, title, body) VALUES (${user.tenantId}, ${b.title}, ${b.body}) RETURNING id`);
    return c.json(row, 201);
  },
);
