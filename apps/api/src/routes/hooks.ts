import { verifyWebhook } from "@isp/crypto";
import { ingestTransfer, tenantTx } from "@isp/db";
import { takaToPaisa } from "@isp/domain";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { readWebhookSecret } from "./payments.js";

export const hooks = new Hono<AppEnv>();

const Body = z.object({
  provider: z.enum(["bkash", "nagad"]),
  trxId: z.string().trim().min(4).max(64),
  senderMsisdn: z.string().max(20).optional(),
  reference: z.string().max(80).optional(),
  amountTaka: z.number().positive().max(10_000_000),
});

/**
 * Send-money webhook. Authenticated ONLY by an HMAC-SHA256 signature over "<timestamp>.<raw body>"
 * with a 5-minute replay window. Unknown tenant and bad signature look identical (401).
 */
hooks.post("/send-money/:slug", async (c) => {
  const { sql, kek } = c.get("deps");
  const raw = await c.req.text();
  const ts = Number(c.req.header("x-timestamp"));
  const sig = c.req.header("x-signature") ?? "";
  const deny = new HTTPException(401, { message: "invalid signature" });

  const [t] = await sql<{ id: string | null }[]>`SELECT tenant_id_by_slug(${c.req.param("slug")}) AS id`;
  if (!t?.id) throw deny;
  const tenantId = t.id;

  const result = await tenantTx(sql, { tenantId }, async (tx) => {
    const secret = await readWebhookSecret(tx, tenantId, kek);
    if (!secret || !verifyWebhook(secret, ts, raw, sig)) return null;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new HTTPException(400, { message: "invalid json" });
    }
    const parsed = Body.safeParse(json);
    if (!parsed.success) throw new HTTPException(400, { message: "invalid payload" });
    const b = parsed.data;
    return ingestTransfer(tx, tenantId, {
      provider: b.provider,
      trxId: b.trxId,
      senderMsisdn: b.senderMsisdn ?? null,
      reference: b.reference ?? null,
      amountPaisa: takaToPaisa(b.amountTaka),
    });
  });
  if (!result) throw deny;
  return c.json(result);
});
