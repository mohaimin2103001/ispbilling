import { isResellerRole } from "@isp/authz";
import {
  appendActivity, callGateway, DEFAULT_SMS_TEMPLATES, describeConfig, GATEWAY_PRESETS, gatewayHost, keepDeleted, MessageError, messageRoute, openConfig,
  queueSms, queueSmsBatch, quoteVoice, sealConfig, sendVars, smsClients, smsForClient, tenantTx, type BulkSms, type Tx,
} from "@isp/db";
import { normalizeBdPhone, smsInfo } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, AuthUser } from "../context.js";
import { CodedError } from "../lib/errors.js";
import { GatewayInput, mergeGateway } from "../lib/message-gateways.js";
import { hit } from "../lib/rate-limit.js";
import { assertClientInScope, getBranchScope, getResellerScopeIds, requirePermission } from "../middleware.js";
import { tenantDek } from "../secrets.js";

/** SMS to one client, SMS to whole places, and which gateway carries them. Lives next to the older routes under /sms. */
export const messaging = new Hono<AppEnv>();

export const messageFail = (e: unknown): never => {
  if (e instanceof MessageError) throw new CodedError(422, e.code, e.message);
  throw e;
};
const uuid = (v: string | undefined) => {
  if (!v || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v)) throw new CodedError(404, "not_found", "Not found");
  return v;
};

/* ───────── Gateways: only the merchant ───────── */

messaging.get("/gateways", requirePermission("settings.manage"), async (c) => {
  const user = c.get("user");
  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const rows = await tx<{ id: string; channel: string; name: string; preset: string; config_enc: Buffer; lastTestAt: string | null; lastTestOk: boolean | null; lastTestNote: string | null }[]>`
      SELECT id, channel, name, preset, config_enc, last_test_at AS "lastTestAt", last_test_ok AS "lastTestOk", last_test_note AS "lastTestNote"
      FROM message_gateways ORDER BY channel, name`;
    const dek = rows.length ? await tenantDek(tx, user.tenantId, c.get("deps").kek) : null;
    const [sms, voice] = [await messageRoute(tx, user.tenantId, "sms"), await messageRoute(tx, user.tenantId, "voice")];
    const [ours] = await tx<{ sms: boolean; voice: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM platform_message_gateways WHERE channel = 'sms' AND enabled) AS sms,
             EXISTS (SELECT 1 FROM platform_message_gateways WHERE channel = 'voice' AND enabled) AS voice`;
    const [prices] = await tx`SELECT sms_rate_paisa AS "smsPaisa", voice_rate_paisa AS "voicePaisa", voice_pulse_sec AS "pulseSec" FROM platform_message_prices`;
    return {
      routes: { sms: { source: sms.source, gatewayId: sms.gatewayId }, voice: { source: voice.source, gatewayId: voice.gatewayId } },
      platformReady: ours!,
      prices,
      items: rows.map(({ config_enc, ...r }) => ({ ...r, config: describeConfig(openConfig(config_enc, dek!)) })),
      presets: GATEWAY_PRESETS,
    };
  });
  return c.json(out);
});

const readGateway = async (tx: Tx, id: string) => {
  const [g] = await tx<{ id: string; channel: "sms" | "voice"; name: string; config_enc: Buffer }[]>`SELECT id, channel, name, config_enc FROM message_gateways WHERE id = ${id}`;
  if (!g) throw new CodedError(404, "not_found", "Not found");
  return g;
};
const nameTaken = (e: unknown): never => {
  if ((e as { code?: string }).code === "23505") throw new CodedError(409, "gw_name_taken", "A gateway with this name is already there");
  throw e;
};
const needs = (channel: "sms" | "voice") => [channel === "sms" ? "message" : "audio"];

messaging.post("/gateways", requirePermission("settings.manage"), zValidator("json", GatewayInput), async (c) => {
  const user = c.get("user");
  const b = c.req.valid("json");
  const cfg = mergeGateway(b, null, needs(b.channel));
  const id = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [n] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM message_gateways`;
    if (n!.n >= 20) throw new CodedError(409, "list_full", "Too many gateways");
    const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
    const [r] = await tx<{ id: string }[]>`
      INSERT INTO message_gateways (tenant_id, channel, name, preset, host, config_enc)
      VALUES (${user.tenantId}, ${b.channel}, ${b.name}, ${b.preset}, ${gatewayHost(cfg.url)}, ${sealConfig(cfg, dek)}) RETURNING id`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "sms.gateway_added", entity: "message_gateway", entityId: r!.id, diff: { name: b.name, channel: b.channel, host: gatewayHost(cfg.url) } });
    return r!.id;
  }).catch(nameTaken);
  return c.json({ id }, 201);
});

messaging.put("/gateways/:id", requirePermission("settings.manage"), zValidator("json", GatewayInput), async (c) => {
  const user = c.get("user");
  const b = c.req.valid("json");
  const id = uuid(c.req.param("id"));
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const old = await readGateway(tx, id);
    const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
    const cfg = mergeGateway(b, openConfig(old.config_enc, dek), needs(old.channel));
    await tx`
      UPDATE message_gateways SET name = ${b.name}, preset = ${b.preset}, host = ${gatewayHost(cfg.url)}, config_enc = ${sealConfig(cfg, dek)},
        last_test_at = NULL, last_test_ok = NULL, last_test_note = NULL WHERE id = ${id}`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "sms.gateway_changed", entity: "message_gateway", entityId: id, diff: { name: b.name, channel: old.channel, host: gatewayHost(cfg.url) } });
  }).catch(nameTaken);
  return c.json({ ok: true });
});

messaging.delete("/gateways/:id", requirePermission("settings.manage"), async (c) => {
  const user = c.get("user");
  const id = uuid(c.req.param("id"));
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const g = await readGateway(tx, id);
    const [used] = await tx`SELECT 1 FROM message_routes WHERE gateway_id = ${id}`;
    // Falling back to our gateway by itself would start costing money.
    if (used) throw new CodedError(409, "gw_in_use", "Choose another gateway first");
    await keepDeleted(tx, user.tenantId, user.userId, { section: "sms", table: "message_gateways", id, name: g.name });
    await tx`DELETE FROM message_gateways WHERE id = ${id}`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "sms.gateway_deleted", entity: "message_gateway", entityId: id, diff: { name: g.name, channel: g.channel } });
  });
  return c.json({ ok: true });
});

messaging.put("/route", requirePermission("settings.manage"), zValidator("json", z.object({ channel: z.enum(["sms", "voice"]), gatewayId: z.string().uuid().nullable() })), async (c) => {
  const user = c.get("user");
  const { channel, gatewayId } = c.req.valid("json");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const g = gatewayId ? await readGateway(tx, gatewayId) : null;
    if (g && g.channel !== channel) throw new CodedError(404, "not_found", "Not found");
    await tx`
      INSERT INTO message_routes (tenant_id, channel, gateway_id) VALUES (${user.tenantId}, ${channel}, ${gatewayId})
      ON CONFLICT (tenant_id, channel) DO UPDATE SET gateway_id = EXCLUDED.gateway_id, updated_at = now()`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "sms.gateway_chosen", entity: "message_gateway", entityId: gatewayId ?? "platform", diff: { channel, gateway: g?.name ?? "platform" } });
  });
  return c.json({ ok: true });
});

/** Really sends one message through the merchant's own gateway, to the number they typed. */
messaging.post("/gateways/:id/test", requirePermission("settings.manage"), zValidator("json", z.object({ number: z.string().trim().max(20) })), async (c) => {
  const user = c.get("user");
  const deps = c.get("deps");
  const id = uuid(c.req.param("id"));
  const phone = normalizeBdPhone(c.req.valid("json").number);
  if (!phone) throw new CodedError(400, "sms_bad_number", "Enter a Bangladeshi mobile number");
  if (hit(deps, `gw-test:${user.tenantId}`, 10, 10 * 60_000)) throw new CodedError(409, "gw_test_limit", "Too many tests. Wait a few minutes");
  const g = await tenantTx(deps.sql, user, async (tx) => {
    const row = await readGateway(tx, id);
    const [t] = await tx<{ name: string }[]>`SELECT name FROM tenants WHERE id = ${user.tenantId}`;
    const voice = row.channel === "voice" ? await quoteVoice(tx, user.tenantId) : null;
    const [vc] = await tx<{ audio_mode: string; audio_ref: string | null }[]>`SELECT audio_mode, audio_ref FROM sms_voice_configs`;
    return { ...row, company: t!.name, audio: voice?.audioUrl ?? (vc?.audio_mode === "link" ? vc.audio_ref : null), dek: await tenantDek(tx, user.tenantId, deps.kek) };
  });
  if (g.channel === "voice" && !g.audio) throw new CodedError(409, "voice_no_audio", "Save a recording first");
  const answer = await callGateway(openConfig(g.config_enc, g.dek), sendVars(phone, g.channel === "sms" ? { message: `Test SMS from ${g.company}`, unicode8: "", id: id } : { audio: g.audio!, id }));
  await tenantTx(deps.sql, user, async (tx) => {
    await tx`UPDATE message_gateways SET last_test_at = now(), last_test_ok = ${answer.ok}, last_test_note = ${answer.note} WHERE id = ${id}`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "sms.gateway_tested", entity: "message_gateway", entityId: id, diff: { name: g.name, to: phone, ok: answer.ok } });
  });
  return c.json({ ok: answer.ok, note: answer.note });
});

/* ───────── Templates the merchant makes ───────── */

messaging.post("/templates", requirePermission("sms.manage"), zValidator("json", z.object({ title: z.string().trim().min(2).max(60), body: z.string().trim().min(1).max(1000) })), async (c) => {
  const user = c.get("user");
  const b = c.req.valid("json");
  const key = `own_${Array.from(crypto.getRandomValues(new Uint8Array(12)), (n) => "abcdefghijklmnopqrstuvwxyz"[n % 26]).join("")}`;
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [n] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM sms_templates`;
    if (n!.n >= 100) throw new CodedError(409, "list_full", "Too many templates");
    await tx`INSERT INTO sms_templates (tenant_id, key, title, body) VALUES (${user.tenantId}, ${key}, ${b.title}, ${b.body})`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "sms.template_added", entity: "sms_template", entityId: key, diff: { title: b.title } });
  });
  return c.json({ key }, 201);
});

messaging.delete("/templates/:key", requirePermission("sms.manage"), async (c) => {
  const user = c.get("user");
  const key = c.req.param("key");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [r] = await tx<{ id: string; title: string | null }[]>`SELECT id, title FROM sms_templates WHERE key = ${key}`;
    if (!r) throw new CodedError(404, "not_found", "Not found");
    await keepDeleted(tx, user.tenantId, user.userId, { section: "sms", table: "sms_templates", id: r.id, name: r.title ?? key });
    await tx`DELETE FROM sms_templates WHERE id = ${r.id}`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "sms.template_deleted", entity: "sms_template", entityId: key, diff: { title: r.title ?? key } });
  });
  return c.json({ ok: true });
});

const allTemplates = async (tx: Tx) => {
  const saved = await tx<{ key: string; title: string | null; body: string }[]>`SELECT key, title, body FROM sms_templates ORDER BY title NULLS FIRST, key`;
  const rest = Object.entries(DEFAULT_SMS_TEMPLATES).filter(([k]) => !saved.some((s) => s.key === k)).map(([key, body]) => ({ key, title: null, body }));
  return [...rest, ...saved];
};

/* ───────── SMS to one client ───────── */

/** The templates with this client's own values, and what a message costs now. */
messaging.get("/client/:id", requirePermission("sms.send"), async (c) => {
  const user = c.get("user");
  const id = uuid(c.req.param("id"));
  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await assertClientInScope(tx, user, id);
    const [cl] = await smsClients(tx, tx`c.id = ${id}`);
    return {
      phone: cl!.phone,
      templates: (await allTemplates(tx)).map((x) => ({ key: x.key, title: x.title, body: smsForClient(x.body, cl!) })),
      ...(await costNow(tx, user)),
    };
  });
  return c.json(out);
});

async function costNow(tx: Tx, user: AuthUser) {
  const route = await messageRoute(tx, user.tenantId, "sms");
  const [w] = await tx<{ b: string }[]>`SELECT balance_paisa AS b FROM sms_wallets`;
  return { source: route.source, gatewayName: route.name, ready: route.ready, ratePaisa: route.ratePaisa, balancePaisa: isResellerRole(user.role) ? null : Number(w?.b ?? 0) };
}

messaging.post("/client/:id", requirePermission("sms.send"), zValidator("json", z.object({ body: z.string().trim().min(1).max(1000) })), async (c) => {
  const user = c.get("user");
  const id = uuid(c.req.param("id"));
  const { body } = c.req.valid("json");
  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await assertClientInScope(tx, user, id);
    const [cl] = await tx<{ phone: string }[]>`SELECT phone FROM clients WHERE id = ${id}`;
    const r = await queueSms(tx, user.tenantId, { to: cl!.phone, body, clientId: id, createdBy: user.userId });
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "sms.queued", entity: "client", entityId: id, diff: { segments: r.segments, costPaisa: r.costPaisa, gateway: r.source } });
    return r;
  }).catch(messageFail);
  return c.json(out, 201);
});

/* ───────── SMS to many ───────── */

const ids = z.array(z.string().uuid()).max(500).default([]);
const Bulk = z.object({
  popIds: ids, zoneIds: ids, areaIds: ids,
  /** Ticked rows of a client list, instead of places. */
  clientIds: z.array(z.string().uuid()).max(10_000).optional(),
  status: z.enum(["all", "active", "expired", "due", "inactive"]).default("all"),
  body: z.string().trim().min(1).max(1000),
});

/** Everyone the choice reaches and this person may write to. Within one level any of the ticked places counts; between levels all must fit. */
async function bulkTargets(tx: Tx, user: AuthUser, b: z.infer<typeof Bulk>): Promise<{ list: BulkSms[]; badNumbers: number; repeated: number }> {
  const branch = getBranchScope(user);
  const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
  const rows = await smsClients(tx, tx`
    (${branch}::uuid IS NULL OR c.branch_id = ${branch})
    AND (${ownerIds}::uuid[] IS NULL OR c.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND c.reseller_id = ANY(${ownerIds}::uuid[]))
         OR (${subOnly}::boolean AND c.reseller_id = ANY(${ownerIds}::uuid[]) AND c.sub_reseller_id IS NULL))
    AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = ${user.userId} AND u.specific_clients_only
                    AND NOT EXISTS (SELECT 1 FROM employee_clients ec WHERE ec.user_id = u.id AND ec.client_id = c.id))
    AND ${b.clientIds
      ? tx`c.id = ANY(${b.clientIds}::uuid[])`
      : tx`(${b.popIds.length === 0} OR c.pop_id = ANY(${b.popIds}::uuid[])) AND (${b.zoneIds.length === 0} OR c.zone_id = ANY(${b.zoneIds}::uuid[]))
           AND (${b.areaIds.length === 0} OR c.area_id = ANY(${b.areaIds}::uuid[])) AND c.status <> 'left'`}
    AND ${b.status === "active" ? tx`c.status = 'active' AND NOT c.is_inactive` : b.status === "expired" ? tx`c.status = 'expired' AND NOT c.is_inactive`
      : b.status === "due" ? tx`c.due_paisa > 0` : b.status === "inactive" ? tx`c.is_inactive` : tx`true`}`);
  const seen = new Set<string>();
  const list: BulkSms[] = [];
  let badNumbers = 0;
  let repeated = 0;
  for (const cl of rows) {
    const phone = normalizeBdPhone(cl.phone);
    if (!phone) { badNumbers++; continue; }
    const body = smsForClient(b.body, cl);
    if (seen.has(phone + body)) { repeated++; continue; }
    seen.add(phone + body);
    list.push({ clientId: cl.id, phone, body });
  }
  return { list, badNumbers, repeated };
}

messaging.post("/bulk/preview", requirePermission("sms.send"), zValidator("json", Bulk), async (c) => {
  const user = c.get("user");
  const b = c.req.valid("json");
  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const { list, badNumbers, repeated } = await bulkTargets(tx, user, b);
    const cost = await costNow(tx, user);
    const parts = list.reduce((a, m) => a + smsInfo(m.body).segments, 0);
    return { people: list.length, badNumbers, repeated, parts, costPaisa: parts * cost.ratePaisa, sample: list[0]?.body ?? null, ...cost };
  });
  return c.json(out);
});

messaging.post(
  "/bulk/send",
  requirePermission("sms.send"),
  zValidator("json", Bulk.extend({ batchId: z.string().uuid(), people: z.number().int().min(1).max(100_000), costPaisa: z.number().int().min(0) })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const { list } = await bulkTargets(tx, user, b);
      const { ratePaisa } = await messageRoute(tx, user.tenantId, "sms");
      const cost = list.reduce((a, m) => a + smsInfo(m.body).segments, 0) * ratePaisa;
      // What was confirmed is what is sent: a new price or new people need a new yes.
      if (list.length !== b.people || cost !== b.costPaisa) throw new CodedError(409, "sms_bulk_changed", "The people or the price changed. Look again before sending");
      const r = await queueSmsBatch(tx, user.tenantId, b.batchId, user.userId, list);
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId, action: "sms.bulk_queued", entity: "sms_batch", entityId: b.batchId,
        diff: { people: r.people, parts: r.segments, costPaisa: r.costPaisa, gateway: r.source, status: b.status, ...(b.clientIds ? { ticked: b.clientIds.length } : { pops: b.popIds.length, zones: b.zoneIds.length, areas: b.areaIds.length }) },
      });
      return r;
    }).catch(messageFail);
    return c.json(out, 201);
  },
);

/** What one voice message costs with the recording that is saved now. */
messaging.get("/voice/quote", requirePermission("sms.view"), async (c) => {
  const q = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => quoteVoice(tx, c.get("user").tenantId));
  return c.json({ source: q.route.source, gatewayName: q.route.name, durationSec: q.durationSec, pulses: q.pulses, pulseSec: q.route.pulseSec, ratePaisa: q.route.ratePaisa, costPaisa: q.costPaisa, problem: q.problem });
});
