import { zValidator } from "@hono/zod-validator";
import { decrypt, encrypt, sha256Hex } from "@isp/crypto";
import {
  appendActivity,
  CALL_FIELDS,
  decryptPbxSecret,
  gatewayHost,
  keepDeleted,
  openConfig,
  sealConfig,
  getPbxSettingsPublic,
  matchClientsByPhone,
  pbxAdapter,
  recordCallEvent,
  tenantTx,
  upsertPbxSettings,
  type PbxProvider,
  type Tx,
} from "@isp/db";
import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { CodedError } from "../lib/errors.js";
import { GatewayRequest, mergeGateway, publicApiBase } from "../lib/message-gateways.js";
import { isResellerRole } from "@isp/authz";
import { assertClientInScope, getBranchScope, getResellerScopeIds, requirePermission } from "../middleware.js";

export const cti = new Hono<AppEnv>();

/** Safe Settings read — PBX credentials/secret are NEVER returned to the frontend. */
cti.get("/settings", async (c) => {
  const user = c.get("user");
  const cfg = await tenantTx(c.get("deps").sql, user, (tx) => getPbxSettingsPublic(tx, user.tenantId));
  return c.json(cfg);
});

cti.put(
  "/settings",
  requirePermission("settings.manage"),
  zValidator(
    "json",
    z.object({
      provider: z.enum(["asterisk_ami", "asterisk_ari", "freepbx", "generic", "http_api"]).default("asterisk_ami"),
      company: z.string().trim().max(80).default(""),
      dialContext: z.string().trim().regex(/^[A-Za-z0-9_-]{1,40}$/).default("from-internal"),
      fieldMap: z.partialRecord(z.enum(CALL_FIELDS), z.string().trim().max(80)).default({}),
      statusMap: z.record(z.string().max(40), z.enum(["ringing", "answered", "busy", "no_answer", "missed", "completed", "failed"])).default({}),
      /** The company's own "start a call" request; only for http_api. */
      callApi: GatewayRequest.optional(),
      host: z.string().trim().max(120),
      port: z.number().int().min(1).max(65535).default(5038),
      username: z.string().trim().max(80),
      secret: z.string().max(160).optional(),
      defaultTrunk: z.string().trim().max(80).default("SIP/trunk"),
      enabled: z.boolean().default(true),
    }),
  ),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const { kek } = c.get("deps");
      const { callApi, fieldMap, ...rest } = b;
      const [old] = await tx<{ host: string; call_api_enc: Buffer | null; secret_enc: Buffer | null }[]>`SELECT host, call_api_enc, secret_enc FROM pbx_settings WHERE tenant_id = ${user.tenantId}`;
      // The saved secret belongs to the old address; a new server must not be given it.
      if (old?.secret_enc && old.host && old.host !== b.host && !b.secret?.trim() && b.provider !== "http_api") throw new CodedError(400, "gw_retype", "The address changed, so type the keys again");
      const cfg = callApi ? mergeGateway(callApi, old?.call_api_enc ? openConfig(old.call_api_enc, kek) : null, []) : null;
      await upsertPbxSettings(tx, user.tenantId, kek, { ...rest, fieldMap: Object.fromEntries(Object.entries(fieldMap).filter(([, v]) => v)) as Record<string, string> });
      if (cfg) await tx`UPDATE pbx_settings SET call_api_enc = ${sealConfig(cfg, kek)}, call_api_host = ${gatewayHost(cfg.url)} WHERE tenant_id = ${user.tenantId}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId, action: "cti.pbx_saved", entity: "pbx_settings", entityId: user.tenantId,
        diff: { company: b.company, provider: b.provider, host: cfg ? gatewayHost(cfg.url) : b.host, enabled: b.enabled },
      });
      return getPbxSettingsPublic(tx, user.tenantId);
    });
    return c.json(out);
  },
);

/** The address of the phone system with its secrets opened. Stays on the server. */
async function pbxTarget(tx: Tx, tenantId: string, kek: Buffer) {
  const [r] = await tx<{ provider: PbxProvider; host: string; port: number; username: string; secret_enc: Buffer | null; enabled: boolean; dial_context: string; call_api_enc: Buffer | null }[]>`
    SELECT provider, host, port, username, secret_enc, enabled, dial_context, call_api_enc FROM pbx_settings WHERE tenant_id = ${tenantId}`;
  if (!r || (r.provider === "http_api" ? !r.call_api_enc : !r.host)) return null;
  return {
    provider: r.provider, host: r.host, port: r.port, username: r.username, enabled: r.enabled, dialContext: r.dial_context,
    secret: decryptPbxSecret(r.secret_enc, kek), callApi: r.call_api_enc ? openConfig(r.call_api_enc, kek) : null,
  };
}

/** The address the phone company sends its call notices to. Made on first use; "new" makes the old one stop working. */
cti.post("/settings/hook", requirePermission("settings.manage"), zValidator("json", z.object({ renew: z.boolean().default(false) })), async (c) => {
  const user = c.get("user");
  const { kek, sql } = c.get("deps");
  const { renew } = c.req.valid("json");
  const token = await tenantTx(sql, user, async (tx) => {
    const [r] = await tx<{ hook_token_enc: Buffer | null }[]>`SELECT hook_token_enc FROM pbx_settings WHERE tenant_id = ${user.tenantId} FOR UPDATE`;
    if (!r) throw new CodedError(409, "pbx_not_set", "Save the PBX settings first");
    if (r.hook_token_enc && !renew) return decrypt(r.hook_token_enc, kek).toString("utf8");
    const fresh = randomBytes(32).toString("base64url");
    await tx`UPDATE pbx_settings SET hook_token_enc = ${encrypt(fresh, kek)}, hook_token_hash = ${sha256Hex(fresh)} WHERE tenant_id = ${user.tenantId}`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "cti.hook_made", entity: "pbx_settings", entityId: user.tenantId, diff: { renew } });
    return fresh;
  });
  return c.json({ url: `${publicApiBase(c)}/v1/pbx-hook/${token}` });
});

cti.delete("/settings", requirePermission("settings.manage"), async (c) => {
  const user = c.get("user");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [r] = await tx<{ id: string; company: string; provider: string }[]>`SELECT id, company, provider FROM pbx_settings WHERE tenant_id = ${user.tenantId}`;
    if (!r) throw new CodedError(404, "not_found", "Not found");
    await keepDeleted(tx, user.tenantId, user.userId, { section: "callcenter", table: "pbx_settings", id: r.id, name: r.company || r.provider });
    await tx`DELETE FROM pbx_settings WHERE tenant_id = ${user.tenantId}`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "cti.pbx_deleted", entity: "pbx_settings", entityId: r.id, diff: { company: r.company, provider: r.provider } });
  });
  return c.json({ ok: true });
});

cti.post("/settings/test", requirePermission("settings.manage"), async (c) => {
  const user = c.get("user");
  const target = await tenantTx(c.get("deps").sql, user, (tx) => pbxTarget(tx, user.tenantId, c.get("deps").kek));
  if (!target) return c.json({ ok: false, message: "PBX host is not configured" });
  const probe = await pbxAdapter.testConnection(target);
  if (target.provider === "http_api") return c.json(probe);
  const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await tx`
      UPDATE pbx_settings
      SET status = ${probe.ok ? "connected" : "error"},
          last_heartbeat_at = CASE WHEN ${probe.ok} THEN now() ELSE last_heartbeat_at END,
          last_error = ${probe.ok ? null : (probe.message ?? "Connection failed")},
          updated_at = now()
      WHERE tenant_id = ${user.tenantId}`;
    return probe;
  });
  return c.json(res);
});

/** Agent <-> Extension Management */
cti.get("/extensions", async (c) => {
  const user = c.get("user");
  const items = await tenantTx(c.get("deps").sql, user, (tx) =>
    tx`
      SELECT ae.id, ae.user_id AS "userId", u.name AS "userName", u.role,
             ae.extension_number AS "extensionNumber", ae.status,
             ae.last_registered_at::text AS "lastRegisteredAt"
      FROM agent_extensions ae
      JOIN users u ON u.id = ae.user_id
      WHERE ae.tenant_id = ${user.tenantId}
      ORDER BY ae.extension_number`,
  );
  return c.json({ items });
});

cti.post(
  "/extensions",
  requirePermission("settings.manage"),
  zValidator("json", z.object({ userId: z.string().uuid(), extensionNumber: z.string().trim().min(1).max(30), status: z.enum(["online", "offline", "busy"]).default("online") })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const [row] = await tenantTx(c.get("deps").sql, user, (tx) =>
      tx<{ id: string }[]>`
        INSERT INTO agent_extensions (tenant_id, user_id, extension_number, status, last_registered_at)
        VALUES (${user.tenantId}, ${b.userId}, ${b.extensionNumber}, ${b.status}, now())
        ON CONFLICT (tenant_id, user_id) DO UPDATE SET
          extension_number = EXCLUDED.extension_number,
          status = EXCLUDED.status,
          last_registered_at = now()
        RETURNING id`,
    );
    return c.json({ id: row!.id }, 201);
  },
);

cti.patch(
  "/extensions/:id",
  zValidator("json", z.object({ status: z.enum(["online", "offline", "busy"]) })),
  async (c) => {
    const user = c.get("user");
    const { status } = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, (tx) =>
      tx`
        UPDATE agent_extensions SET status = ${status}, last_registered_at = now()
        WHERE id = ${c.req.param("id")} AND tenant_id = ${user.tenantId}`,
    );
    return c.json({ ok: true });
  },
);

cti.delete("/extensions/:id", requirePermission("settings.manage"), async (c) => {
  const user = c.get("user");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [x] = await tx<{ id: string; extension_number: string; name: string }[]>`
      SELECT ae.id, ae.extension_number, u.name FROM agent_extensions ae JOIN users u ON u.id = ae.user_id WHERE ae.id = ${c.req.param("id")}`;
    if (!x) throw new CodedError(404, "not_found", "Not found");
    await keepDeleted(tx, user.tenantId, user.userId, { section: "callcenter", table: "agent_extensions", id: x.id, name: `${x.extension_number} (${x.name})` });
    await tx`DELETE FROM agent_extensions WHERE id = ${x.id}`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "cti.extension_deleted", entity: "agent_extension", entityId: x.id, diff: { extension: x.extension_number } });
  });
  return c.json({ ok: true });
});

/** Customer caller lookup (supports Unknown Caller + multi-account selector + role scoping) */
cti.get("/lookup", async (c) => {
  const user = c.get("user");
  const phone = c.req.query("phone") ?? "";
  const matches = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const allowedScope =
      user.role === "reseller" || user.role === "sub_reseller"
        ? { resellerId: user.userId }
        : user.branchId
          ? { branchIds: [user.branchId] }
          : undefined;
    return matchClientsByPhone(tx, user.tenantId, phone, allowedScope);
  });
  return c.json({
    phone,
    unknown: matches.length === 0,
    multiple: matches.length > 1,
    matches,
  });
});

/** Idempotent Call Event ingestion (webhook / AMI/ARI listener / screen-pop trigger) */
cti.post(
  "/events",
  zValidator(
    "json",
    z.object({
      callId: z.string().trim().min(1).max(120),
      direction: z.enum(["inbound", "outbound"]).default("inbound"),
      callerNumber: z.string().trim().min(1).max(40),
      receiverNumber: z.string().trim().max(40).optional(),
      extensionNumber: z.string().trim().max(30).optional(),
      clientId: z.string().uuid().optional(),
      status: z.enum(["ringing", "answered", "busy", "no_answer", "missed", "completed", "failed"]),
      durationSeconds: z.number().int().min(0).optional(),
      recordingUrl: z.string().max(500).optional(),
      callNotes: z.string().max(1000).optional(),
    }),
  ),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const id = await tenantTx(c.get("deps").sql, user, (tx) =>
      recordCallEvent(tx, user.tenantId, b),
    );
    return c.json({ id, callId: b.callId, status: b.status });
  },
);

/** Active Screen Pop state BEFORE/during answer + Pending Missed Call Follow-ups */
cti.get("/screen-pop/active", async (c) => {
  const user = c.get("user");
  const branchScope = getBranchScope(user);
  const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
    // Auto-close stale ringing calls older than 45 seconds so RINGING popups never get stuck
    await tx`
      UPDATE call_logs
      SET status = 'no_answer', ended_at = now()
      WHERE tenant_id = ${user.tenantId}
        AND status = 'ringing'
        AND started_at < now() - interval '45 seconds'`;
    const { ownerIds } = await getResellerScopeIds(tx, user);
    const [activeCall] = await tx<{
      id: string;
      callId: string;
      direction: string;
      callerNumber: string;
      receiverNumber: string;
      clientId: string | null;
      extensionNumber: string | null;
      status: string;
      startedAt: string;
    }[]>`
      SELECT cl.id, cl.call_id AS "callId", cl.direction, cl.caller_number AS "callerNumber",
             cl.receiver_number AS "receiverNumber", cl.client_id AS "clientId",
             cl.extension_number AS "extensionNumber", cl.status, cl.started_at::text AS "startedAt"
      FROM call_logs cl
      LEFT JOIN clients c ON c.id = cl.client_id
      WHERE cl.tenant_id = ${user.tenantId}
        AND cl.status IN ('ringing', 'answered')
        AND cl.started_at > now() - interval '15 minutes'
        AND (${branchScope}::uuid IS NULL OR c.branch_id = ${branchScope} OR cl.client_id IS NULL)
        AND (${ownerIds}::uuid[] IS NULL OR c.reseller_id = ANY(${ownerIds}::uuid[]) OR c.sub_reseller_id = ANY(${ownerIds}::uuid[]))
      ORDER BY (CASE WHEN cl.status = 'ringing' THEN 0 ELSE 1 END), cl.started_at DESC
      LIMIT 1`;

    const [missedCnt] = await tx<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM call_logs cl
      LEFT JOIN clients c ON c.id = cl.client_id
      WHERE cl.tenant_id = ${user.tenantId} AND cl.status IN ('missed', 'no_answer') AND cl.follow_up_status = 'pending'
        AND (${branchScope}::uuid IS NULL OR c.branch_id = ${branchScope} OR cl.client_id IS NULL)
        AND (${ownerIds}::uuid[] IS NULL OR c.reseller_id = ANY(${ownerIds}::uuid[]) OR c.sub_reseller_id = ANY(${ownerIds}::uuid[]))`;

    if (!activeCall) {
      return { activeCall: null, matches: [], pendingFollowUps: missedCnt?.n ?? 0 };
    }

    const phone = activeCall.direction === "inbound" ? activeCall.callerNumber : (activeCall.receiverNumber || activeCall.callerNumber);
    const allowedScope = isResellerRole(user.role)
      ? { resellerId: user.userId }
      : branchScope
        ? { branchIds: [branchScope] }
        : undefined;
    const matches = await matchClientsByPhone(tx, user.tenantId, phone, allowedScope);
    return {
      activeCall,
      matches,
      unknown: matches.length === 0,
      multiple: matches.length > 1,
      pendingFollowUps: missedCnt?.n ?? 0,
    };
  });
  return c.json(res);
});

/** Click-to-Call from Client Profile */
cti.post(
  "/click-to-call",
  zValidator("json", z.object({ clientId: z.string().uuid().optional(), phone: z.string().trim().min(3).max(40), extensionNumber: z.string().trim().max(30).optional() })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const callId = `out-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    const { sql, kek } = c.get("deps");
    const { ext, target } = await tenantTx(sql, user, async (tx) => {
      if (b.clientId) await assertClientInScope(tx, user, b.clientId);
      const [ae] = await tx<{ extension_number: string }[]>`
        SELECT extension_number FROM agent_extensions WHERE tenant_id = ${user.tenantId} AND user_id = ${user.userId} LIMIT 1`;
      return { ext: b.extensionNumber || ae?.extension_number || null, target: await pbxTarget(tx, user.tenantId, kek) };
    });
    if (!target?.enabled) throw new CodedError(409, "pbx_not_set", "The phone system is not set up yet");
    if (!ext) throw new CodedError(409, "pbx_no_extension", "You have no extension yet");
    const started = await pbxAdapter.originateCall({ ...target, extension: ext, targetPhone: b.phone, callId });
    const status = started.ok ? ("ringing" as const) : ("failed" as const);
    const note = started.message ?? "";
    const id = await tenantTx(sql, user, (tx) => recordCallEvent(tx, user.tenantId, {
      callId, direction: "outbound", callerNumber: ext, receiverNumber: b.phone, extensionNumber: ext, agentUserId: user.userId, clientId: b.clientId ?? null, status, callNotes: note,
    }));
    const res = { id, callId, extensionNumber: ext, targetPhone: b.phone, status, message: note };
    return c.json(res, 201);
  },
);

/** Call History & Missed Call List */
cti.get("/calls", requirePermission("clients.view"), async (c) => {
  const user = c.get("user");
  const filter = c.req.query("filter") ?? "all"; // all | missed | pending_followup
  const clientId = c.req.query("clientId") || null;
  const branchScope = getBranchScope(user);
  const items = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const { ownerIds } = await getResellerScopeIds(tx, user);
    return tx`
      SELECT cl.id, cl.call_id AS "callId", cl.direction, cl.caller_number AS "callerNumber",
             cl.receiver_number AS "receiverNumber", cl.client_id AS "clientId",
             c.name AS "clientName", c.code AS "clientCode",
             cl.agent_user_id AS "agentUserId", u.name AS "agentName",
             cl.extension_number AS "extensionNumber", cl.status,
             cl.started_at::text AS "startedAt", cl.answered_at::text AS "answeredAt",
             cl.ended_at::text AS "endedAt", cl.duration_seconds AS "durationSeconds",
             cl.recording_url AS "recordingUrl", cl.follow_up_status AS "followUpStatus",
             cl.follow_up_note AS "followUpNote", cl.call_notes AS "callNotes"
      FROM call_logs cl
      LEFT JOIN clients c ON c.id = cl.client_id
      LEFT JOIN users u ON u.id = cl.agent_user_id
      WHERE cl.tenant_id = ${user.tenantId}
        AND (${filter !== "missed"} OR cl.status IN ('missed', 'no_answer'))
        AND (${filter !== "pending_followup"} OR (cl.status IN ('missed', 'no_answer') AND cl.follow_up_status = 'pending'))
        AND (${clientId}::uuid IS NULL OR cl.client_id = ${clientId}::uuid)
        AND (${branchScope}::uuid IS NULL OR c.branch_id = ${branchScope} OR cl.client_id IS NULL)
        AND (${ownerIds}::uuid[] IS NULL OR c.reseller_id = ANY(${ownerIds}::uuid[]) OR c.sub_reseller_id = ANY(${ownerIds}::uuid[]))
      ORDER BY cl.started_at DESC
      LIMIT 5000`;
  });
  return c.json({ items });
});

cti.patch(
  "/calls/:id",
  zValidator(
    "json",
    z.object({
      status: z.enum(["ringing", "answered", "busy", "no_answer", "missed", "completed", "failed"]).optional(),
      clientId: z.string().uuid().nullable().optional(),
      followUpStatus: z.enum(["none", "pending", "done"]).optional(),
      followUpNote: z.string().max(1000).optional(),
      callNotes: z.string().max(1000).optional(),
      durationSeconds: z.number().int().min(0).optional(),
    }),
  ),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, (tx) =>
      tx`
        UPDATE call_logs
        SET status = COALESCE(${b.status ?? null}, status),
            client_id = CASE WHEN ${b.clientId !== undefined} THEN ${b.clientId ?? null}::uuid ELSE client_id END,
            follow_up_status = COALESCE(${b.followUpStatus ?? null}, follow_up_status),
            follow_up_note = COALESCE(${b.followUpNote ?? null}, follow_up_note),
            call_notes = COALESCE(${b.callNotes ?? null}, call_notes),
            duration_seconds = COALESCE(${b.durationSeconds ?? null}, duration_seconds),
            answered_at = CASE WHEN ${b.status === "answered" || b.status === "completed"} AND answered_at IS NULL THEN now() ELSE answered_at END,
            ended_at = CASE WHEN ${b.status === "completed" || b.status === "missed" || b.status === "busy" || b.status === "no_answer" || b.status === "failed"} THEN now() ELSE ended_at END
        WHERE id = ${c.req.param("id")} AND tenant_id = ${user.tenantId}`,
    );
    return c.json({ ok: true });
  },
);

/** Call Center Analytics Report */
cti.get("/reports", async (c) => {
  const user = c.get("user");
  const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [summary] = await tx<{
      totalIncoming: number;
      totalOutgoing: number;
      answered: number;
      missed: number;
      avgDurationSeconds: number;
      pendingFollowUps: number;
    }[]>`
      SELECT
        COUNT(*) FILTER (WHERE direction = 'inbound')::int AS "totalIncoming",
        COUNT(*) FILTER (WHERE direction = 'outbound')::int AS "totalOutgoing",
        COUNT(*) FILTER (WHERE status IN ('answered', 'completed'))::int AS "answered",
        COUNT(*) FILTER (WHERE status IN ('missed', 'no_answer'))::int AS "missed",
        COALESCE(ROUND(AVG(duration_seconds) FILTER (WHERE duration_seconds > 0)), 0)::int AS "avgDurationSeconds",
        COUNT(*) FILTER (WHERE status IN ('missed', 'no_answer') AND follow_up_status = 'pending')::int AS "pendingFollowUps"
      FROM call_logs WHERE tenant_id = ${user.tenantId}`;
    const byAgent = await tx`
      SELECT COALESCE(u.name, 'Unassigned') AS "agentName",
             cl.agent_user_id AS "agentUserId",
             COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE cl.status IN ('answered', 'completed'))::int AS answered,
             COUNT(*) FILTER (WHERE cl.status IN ('missed', 'no_answer'))::int AS missed,
             COALESCE(ROUND(AVG(cl.duration_seconds) FILTER (WHERE cl.duration_seconds > 0)), 0)::int AS "avgDurationSeconds"
      FROM call_logs cl
      LEFT JOIN users u ON u.id = cl.agent_user_id
      WHERE cl.tenant_id = ${user.tenantId}
      GROUP BY u.name, cl.agent_user_id
      ORDER BY total DESC`;
    return { summary, byAgent };
  });
  return c.json(res);
});
