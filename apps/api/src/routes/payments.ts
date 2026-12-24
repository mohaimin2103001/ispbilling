import { decrypt, encrypt } from "@isp/crypto";
import { appendActivity, approvePortalClaim, assignTransfer, ClaimError, pushClientSecretLive, rejectPortalClaim, tenantTx } from "@isp/db";
import { takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { requirePermission } from "../middleware.js";
import { tenantDek } from "../secrets.js";

export const payments = new Hono<AppEnv>();

payments.get("/unmatched", requirePermission("payments.unmatched.manage"), async (c) => {
  const rows = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, provider, trx_id AS "trxId", sender_msisdn AS "senderMsisdn", reference,
           amount_paisa AS "amountPaisa", hold_reason_key AS "holdReasonKey", created_at AS "createdAt"
    FROM incoming_transfers WHERE status = 'unmatched' ORDER BY created_at DESC LIMIT 5000`);
  return c.json({ items: rows });
});

payments.post("/unmatched/:id/assign", requirePermission("payments.unmatched.manage"), zValidator("json", z.object({ clientId: z.string().uuid() })), async (c) => {
  const user = c.get("user");
  const { clientId } = c.req.valid("json");
  const out = await tenantTx(c.get("deps").sql, user, (tx) => assignTransfer(tx, user.tenantId, user.userId, c.req.param("id"), clientId)).catch((e: Error) => {
    if (/not found/.test(e.message)) throw new HTTPException(404, { message: e.message });
    if (/already assigned/.test(e.message)) throw new HTTPException(409, { message: e.message });
    throw e;
  });
  return c.json(out);
});

/* ───────── Portal payment claims: TrxIDs that subscribers sent in and nobody has confirmed yet ───────── */

payments.get("/portal-claims", requirePermission("payments.unmatched.manage"), async (c) => {
  const status = c.req.query("status") === "closed" ? "closed" : "pending";
  const items = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT pc.id, pc.provider, pc.trx_id AS "trxId", pc.sender_number AS "senderNumber", pc.pay_mode AS "payMode",
           pc.claimed_amount_paisa AS "claimedAmountPaisa", pc.status, pc.review_note AS "reviewNote",
           pc.created_at AS "createdAt", pc.reviewed_at AS "reviewedAt", u.name AS "reviewedBy",
           cl.id AS "clientId", cl.code AS "clientCode", cl.name AS "clientName", cl.pppoe_username AS "pppoeUsername",
           cl.status AS "clientStatus", cl.due_paisa AS "duePaisa"
    FROM portal_payment_claims pc
    JOIN clients cl ON cl.id = pc.client_id
    LEFT JOIN users u ON u.id = pc.reviewed_by
    WHERE CASE WHEN ${status} = 'pending' THEN pc.status = 'pending' ELSE pc.status <> 'pending' END
    ORDER BY pc.created_at DESC LIMIT 5000`);
  return c.json({ items });
});

const claimHttpError = (e: unknown): never => {
  if (e instanceof ClaimError) throw new HTTPException(e.code === "not_found" ? 404 : 409, { message: e.message });
  if (e instanceof Error && /unique/i.test(e.message)) throw new HTTPException(409, { message: "This TrxID has already been used" });
  if (e instanceof HTTPException) throw e;
  // Billing-rule refusals (partial due cap, blocked line, more than the due) are useful to staff as they are.
  if (e instanceof Error && !("code" in e)) throw new HTTPException(400, { message: e.message });
  throw e;
};

payments.post(
  "/portal-claims/:id/approve",
  requirePermission("payments.unmatched.manage"),
  zValidator("json", z.object({ amountTaka: z.number().positive().max(10_000_000) })),
  async (c) => {
    const user = c.get("user");
    const { sql, kek } = c.get("deps");
    const amountPaisa = takaToPaisa(c.req.valid("json").amountTaka);
    const out = await tenantTx(sql, user, (tx) =>
      approvePortalClaim(tx, user.tenantId, user.userId, c.req.param("id"), amountPaisa)).catch(claimHttpError);
    if (out.reactivated) {
      await tenantTx(sql, user, (tx) => pushClientSecretLive(tx, user.tenantId, out.clientId, kek)).catch(() => {});
    }
    return c.json({ ok: true, ...out });
  },
);

payments.post(
  "/portal-claims/:id/reject",
  requirePermission("payments.unmatched.manage"),
  zValidator("json", z.object({ note: z.string().trim().min(3).max(300) })),
  async (c) => {
    const user = c.get("user");
    await tenantTx(c.get("deps").sql, user, (tx) =>
      rejectPortalClaim(tx, user.tenantId, user.userId, c.req.param("id"), c.req.valid("json").note)).catch(claimHttpError);
    return c.json({ ok: true });
  },
);

/** Create or rotate the HMAC secret for the send-money webhook. Shown exactly once. */
payments.post("/webhook-secret", requirePermission("settings.manage"), async (c) => {
  const user = c.get("user");
  const { sql, kek } = c.get("deps");
  const secret = randomBytes(32).toString("hex");
  await tenantTx(sql, user, async (tx) => {
    const dek = await tenantDek(tx, user.tenantId, kek);
    await tx`
      INSERT INTO webhook_secrets (tenant_id, secret_enc) VALUES (${user.tenantId}, ${encrypt(secret, dek)})
      ON CONFLICT (tenant_id) DO UPDATE SET secret_enc = EXCLUDED.secret_enc, rotated_at = now()`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "webhook.secret_rotated", entity: "settings" });
  });
  c.header("Cache-Control", "no-store");
  return c.json({ secret, note: "Store this now; it cannot be shown again." }, 201);
});

export async function readWebhookSecret(tx: Parameters<typeof tenantDek>[0], tenantId: string, kek: Buffer): Promise<string | null> {
  const [row] = await tx<{ secret_enc: Buffer }[]>`SELECT secret_enc FROM webhook_secrets WHERE tenant_id = ${tenantId}`;
  if (!row) return null;
  return decrypt(row.secret_enc, await tenantDek(tx, tenantId, kek)).toString("utf8");
}
