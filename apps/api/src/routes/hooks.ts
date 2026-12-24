import { verifyWebhook } from "@isp/crypto";
import { ingestPaySystemSms, ingestTransfer, pushClientSecretLive, tenantTx } from "@isp/db";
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

const PaySystemBody = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ping"), slug: z.string().trim().max(60).nullish() }),
  z.object({
    type: z.literal("payment"),
    /** The merchant's Pay System username is its slug here. */
    slug: z.string().trim().min(1).max(60),
    provider: z.enum(["bkash", "nagad", "rocket"]),
    accountNumber: z.string().max(32),
    senderId: z.string().min(1).max(40),
    trxId: z.string().trim().min(4).max(64),
    amountPaisa: z.number().int().positive().max(1_000_000_000),
    balanceAfterPaisa: z.number().int().nonnegative(),
    senderMsisdn: z.string().max(20).nullish(),
    reference: z.string().max(80).nullish(),
    paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }),
]);

/**
 * Payments from the Pay System server. v1 is a contract with a separately deployed server: only add optional
 * fields; anything else needs a new version next to this one. Repeats are safe: a TrxID counts once.
 */
hooks.post("/pay-system/v1", async (c) => {
  const { sql, kek, paySystemSecret } = c.get("deps");
  if (!paySystemSecret) throw new HTTPException(503, { message: "PAY_SYSTEM_SECRET is not set" });
  const raw = await c.req.text();
  if (!verifyWebhook(paySystemSecret, Number(c.req.header("x-timestamp")), raw, c.req.header("x-signature") ?? "")) {
    throw new HTTPException(401, { message: "invalid signature" });
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new HTTPException(400, { message: "invalid json" });
  }
  const parsed = PaySystemBody.safeParse(json);
  if (!parsed.success) throw new HTTPException(400, { message: "invalid payload" });
  const b = parsed.data;
  if (b.type === "ping" && !b.slug) return c.json({ ok: true });

  const [t] = await sql<{ id: string | null }[]>`SELECT tenant_id_by_slug(${b.slug!}) AS id`;
  if (!t?.id) throw new HTTPException(404, { message: "unknown merchant" });
  const tenantId = t.id;

  const out = await tenantTx(sql, { tenantId }, async (tx) => {
    const [tenant] = await tx<{ name: string; enabled: boolean }[]>`
      SELECT name, pay_system_access_enabled AS enabled FROM tenants WHERE id = ${tenantId}`;
    if (b.type === "ping") return { ok: true, name: tenant!.name };
    if (!tenant!.enabled) throw new HTTPException(403, { message: "Pay System is off for this merchant" });
    const r = await ingestPaySystemSms(tx, {
      tenantId,
      provider: b.provider,
      accountNumber: b.accountNumber,
      senderId: b.senderId,
      trxId: b.trxId,
      amountPaisa: b.amountPaisa,
      statedNewBalancePaisa: b.balanceAfterPaisa,
      senderMsisdn: b.senderMsisdn ?? null,
      reference: b.reference ?? null,
      paymentDate: b.paymentDate,
      rawPayload: b,
      chainVerified: true,
    });
    // What really happened to this TrxID, also when an earlier answer was lost on the way.
    const [row] = await tx<{ status: string; reason: string | null; code: string | null }[]>`
      SELECT it.status, it.hold_reason_key AS reason, cl.code
      FROM incoming_transfers it LEFT JOIN clients cl ON cl.id = it.client_id
      WHERE it.tenant_id = ${tenantId} AND it.provider = ${b.provider} AND upper(it.trx_id) = upper(${b.trxId})`;
    const paid = !row || ["matched", "assigned", "approved"].includes(row.status);
    return {
      status: r.status,
      ...(r.status === "duplicate" ? { original: paid ? "matched" : "unmatched" } : {}),
      reasonKey: paid ? null : row.reason ?? ("reasonKey" in r ? r.reasonKey : null),
      client: row?.code ?? null,
      reactivatedClientId: r.status === "matched" && r.reactivated ? r.clientId : null,
    };
  });

  // The line comes on at once; if the router does not answer, the worker's command queue tries again.
  const clientId = "reactivatedClientId" in out ? out.reactivatedClientId : null;
  if (clientId) void tenantTx(sql, { tenantId }, (tx) => pushClientSecretLive(tx, tenantId, clientId, kek)).catch(() => {});
  return c.json(out);
});
