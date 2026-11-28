import { decrypt, encrypt } from "@isp/crypto";
import { appendActivity, assignTransfer, tenantTx } from "@isp/db";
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
           amount_paisa AS "amountPaisa", created_at AS "createdAt"
    FROM incoming_transfers WHERE status = 'unmatched' ORDER BY created_at DESC LIMIT 200`);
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
