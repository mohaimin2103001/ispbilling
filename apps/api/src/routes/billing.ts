import { collectPayment, tenantTx } from "@isp/db";
import { takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { requirePermission } from "../middleware.js";

export const billing = new Hono<AppEnv>();

billing.post(
  "/collect",
  requirePermission("billing.collect"),
  zValidator("json", z.object({
    clientId: z.string().uuid(),
    amountTaka: z.number().positive().max(10_000_000),
    method: z.enum(["cash", "bkash", "nagad"]),
    trxId: z.string().trim().min(4).max(64).optional(),
    // Offline collection (Phase 2): original time + device sequence make replays harmless.
    deviceId: z.string().max(64).optional(),
    localSeq: z.number().int().nonnegative().optional(),
    receivedAt: z.coerce.date().optional(),
  })),
  async (c) => {
    const key = c.req.header("idempotency-key");
    if (!key || key.length < 8) throw new HTTPException(400, { message: "Idempotency-Key header (min 8 chars) is required" });
    const user = c.get("user");
    const b = c.req.valid("json");
    if (b.method !== "cash" && !b.trxId) throw new HTTPException(400, { message: "trxId is required for bKash/Nagad" });

    try {
      const result = await tenantTx(c.get("deps").sql, user, (tx) =>
        collectPayment(tx, {
          tenantId: user.tenantId,
          clientId: b.clientId,
          amountPaisa: takaToPaisa(b.amountTaka),
          method: b.method,
          collectorId: user.userId,
          trxId: b.trxId ?? null,
          deviceId: b.deviceId ?? null,
          localSeq: b.localSeq ?? null,
          ...(b.receivedAt ? { receivedAt: b.receivedAt } : {}),
          idempotencyKey: key,
        }),
      );
      return c.json(result, 201);
    } catch (e) {
      if (e && typeof e === "object" && "code" in e && e.code === "23505") {
        throw new HTTPException(409, { message: "this transaction was already recorded" });
      }
      throw e;
    }
  },
);

billing.get("/dashboard", requirePermission("dashboard.view"), async (c) => {
  const user = c.get("user");
  const stats = await tenantTx(c.get("deps").sql, user, async (tx) => {
    // "Today" is the Asia/Dhaka calendar day.
    const [t] = await tx<{ today: string; clients: string; active: string; expired: string; due: string }[]>`
      SELECT
        (SELECT COALESCE(SUM(amount_paisa),0) FROM payments
           WHERE (received_at AT TIME ZONE 'Asia/Dhaka')::date = (now() AT TIME ZONE 'Asia/Dhaka')::date) AS today,
        (SELECT COUNT(*) FROM clients WHERE deleted_at IS NULL) AS clients,
        (SELECT COUNT(*) FROM clients WHERE deleted_at IS NULL AND status = 'active') AS active,
        (SELECT COUNT(*) FROM clients WHERE deleted_at IS NULL AND status = 'expired') AS expired,
        (SELECT COALESCE(SUM(due_paisa),0) FROM clients WHERE deleted_at IS NULL) AS due`;
    const week = await tx<{ day: string; total: string }[]>`
      SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
             COALESCE((SELECT SUM(amount_paisa) FROM payments p
                       WHERE (p.received_at AT TIME ZONE 'Asia/Dhaka')::date = d::date), 0) AS total
      FROM generate_series((now() AT TIME ZONE 'Asia/Dhaka')::date - 6, (now() AT TIME ZONE 'Asia/Dhaka')::date, '1 day') d`;
    return { t: t!, week };
  });
  return c.json({
    todayCollectionPaisa: Number(stats.t.today),
    totalClients: Number(stats.t.clients),
    activeClients: Number(stats.t.active),
    expiredClients: Number(stats.t.expired),
    totalDuePaisa: Number(stats.t.due),
    last7Days: stats.week.map((w) => ({ day: w.day, totalPaisa: Number(w.total) })),
  });
});
