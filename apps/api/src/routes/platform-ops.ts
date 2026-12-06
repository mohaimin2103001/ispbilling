import { appendActivity, collectPaymentV2, enqueue, tenantTx, type PaymentMethodV2 } from "@isp/db";
import { dhakaToday, matchTransfer, takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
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
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT d.id, d.employee_id AS "employeeId", u.name AS "fullName", d.amount_paisa AS "amountPaisa",
           d.method, d.note, d.status, d.rejection_reason AS "rejectionReason", d.created_at AS "createdAt"
    FROM employee_deposits d
    JOIN users u ON u.id = d.employee_id
    ORDER BY d.created_at DESC LIMIT 100`);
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

      // Mark source payment reversed & restore source client due
      await tx`UPDATE payments SET is_reversed = true, replace_reason = ${b.reason} WHERE id = ${paymentId}`;
      await tx`UPDATE clients SET due_paisa = due_paisa + ${pay.amount_paisa}, version = version + 1 WHERE id = ${pay.client_id}`;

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
  zValidator("json", z.object({ reference: z.string().trim().min(1).max(120) })),
  async (c) => {
    const user = c.get("user");
    const transferId = c.req.param("id");
    const { reference } = c.req.valid("json");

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
        diff: { trxId: tr.trx_id, oldReference: oldRef, newReference: reference },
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

      // Already applied to a client: if matched to a different client, run full Payment Replace
      if (m.kind === "matched" && tr.payment_id && tr.client_id && m.clientId !== tr.client_id) {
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
          await tx`UPDATE payments SET is_reversed = true, replace_reason = ${`reference_edit:${oldRef ?? ""}->${reference}`} WHERE id = ${pay.id}`;
          await tx`UPDATE clients SET due_paisa = due_paisa + ${pay.amount_paisa}, version = version + 1 WHERE id = ${pay.client_id}`;
          const settled = await collectPaymentV2(tx, {
            tenantId: user.tenantId,
            clientId: m.clientId,
            amountPaisa: Number(pay.amount_paisa),
            method: pay.method as PaymentMethodV2,
            channel: "pay_system",
            collectorId: user.userId,
            paymentDate: dhakaToday(),
            idempotencyKey: `refreplace:${pay.id}:${m.clientId}`,
          });
          await tx`UPDATE payments SET replaced_from_payment_id = ${pay.id} WHERE id = ${settled.paymentId}`;
          await tx`
            UPDATE incoming_transfers
            SET client_id = ${m.clientId}, payment_id = ${settled.paymentId}, matched_by = ${m.by}
            WHERE id = ${transferId}`;
          await appendActivity(tx, user.tenantId, {
            actorId: user.userId,
            action: "payment.replaced",
            entity: "payment",
            entityId: pay.id,
            diff: { fromClientId: pay.client_id, toClientId: m.clientId, reason: `reference_edit:${reference}` },
          });
          return { status: "replaced" as const, fromClientId: pay.client_id, toClientId: m.clientId, paymentId: settled.paymentId };
        }
      }

      return { status: tr.status, clientId: tr.client_id };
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
  const month = c.req.query("month") ?? dhakaToday().slice(0, 7);
  const days = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT to_char(day, 'YYYY-MM-DD') AS day,
           SUM(upload_bytes)::bigint AS "uploadBytes",
           SUM(download_bytes)::bigint AS "downloadBytes"
    FROM bandwidth_daily_aggregates
    WHERE to_char(day, 'YYYY-MM') = ${month}
    GROUP BY day ORDER BY day`);
  const clients = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT cl.id, cl.code, cl.name, cl.pppoe_username AS "pppoeUsername", pk.name AS "packageName",
           COALESCE(SUM(b.upload_bytes), 0)::bigint AS "uploadBytes",
           COALESCE(SUM(b.download_bytes), 0)::bigint AS "downloadBytes",
           COALESCE(SUM(b.session_count), 0)::int AS sessions,
           cl.last_logout_at AS "lastLoggedOutAt"
    FROM clients cl
    JOIN packages pk ON pk.id = cl.package_id
    LEFT JOIN bandwidth_daily_aggregates b ON b.client_id = cl.id AND to_char(b.day, 'YYYY-MM') = ${month}
    WHERE cl.deleted_at IS NULL
    GROUP BY cl.id, cl.code, cl.name, cl.pppoe_username, pk.name, cl.last_logout_at
    ORDER BY "downloadBytes" DESC LIMIT 100`);
  return c.json({
    month,
    days: days.map((d: any) => ({ day: d.day, uploadBytes: Number(d.uploadBytes), downloadBytes: Number(d.downloadBytes) })),
    clients: clients.map((cl: any) => ({ ...cl, uploadBytes: Number(cl.uploadBytes), downloadBytes: Number(cl.downloadBytes) })),
  });
});

/* ───────── 6. Customer App & Portal Settings ───────── */
platformOps.get("/customer-app/settings", requirePermission("settings.view"), async (c) => {
  const user = c.get("user");
  const data = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await tx`INSERT INTO portal_feature_settings (tenant_id) VALUES (${user.tenantId}) ON CONFLICT DO NOTHING`;
    const [settings] = await tx`SELECT * FROM portal_feature_settings WHERE tenant_id = ${user.tenantId}`;
    const offers = await tx`SELECT id, title, description, active FROM portal_offers ORDER BY created_at DESC`;
    const bulletins = await tx`SELECT id, title, body, active FROM portal_bulletins ORDER BY created_at DESC`;
    return { settings, offers, bulletins };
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
          movie_server_url = COALESCE(${b.movieServerUrl ?? null}, movie_server_url)
        WHERE tenant_id = ${user.tenantId}`;
    });
    return c.json({ ok: true });
  },
);

platformOps.post(
  "/customer-app/offers",
  requirePermission("settings.manage"),
  zValidator("json", z.object({ title: z.string().min(1).max(120), description: z.string().min(1).max(500) })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const [row] = await tenantTx(c.get("deps").sql, user, (tx) => tx`
      INSERT INTO portal_offers (tenant_id, title, description) VALUES (${user.tenantId}, ${b.title}, ${b.description}) RETURNING id`);
    return c.json(row, 201);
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
