import { createHash } from "node:crypto";
import net from "node:net";
import { checkDeviceHost, deviceLookup } from "./device-host.js";
import { encrypt, decrypt } from "@isp/crypto";
import { callGateway, sendVars, type GatewayConfig } from "./message-gateway.js";
import { appendActivity } from "./ledger.js";
import type { Tx } from "./tenant.js";

export type PbxProvider = "asterisk_ami" | "asterisk_ari" | "freepbx" | "generic" | "http_api";
export type CallDirection = "inbound" | "outbound";
export type CallStatus = "ringing" | "answered" | "busy" | "no_answer" | "missed" | "completed" | "failed";

export interface PbxConfigRow {
  id: string | null;
  provider: PbxProvider;
  company: string;
  dialContext: string;
  hasCallApi: boolean;
  callApiHost: string;
  fieldMap: Record<string, string>;
  statusMap: Record<string, string>;
  lastEventAt: string | null;
  lastEventOk: boolean | null;
  lastEventFields: Record<string, string> | null;
  host: string;
  port: number;
  username: string;
  defaultTrunk: string;
  enabled: boolean;
  status: "connected" | "disconnected" | "error";
  hasSecret: boolean;
  lastHeartbeatAt: string | null;
  lastError: string | null;
}

export interface PbxAdapterResult {
  ok: boolean;
  message?: string;
}

export interface PbxTarget {
  provider: PbxProvider;
  host: string;
  port: number;
  username: string;
  secret: string;
  dialContext?: string;
  /** The company's own click-to-call request, for `http_api`. */
  callApi?: GatewayConfig | null;
}

/** One conversation with the Asterisk Manager: sign in without sending the secret, then one optional action. */
function amiSession(cfg: PbxTarget, action?: Record<string, string>): Promise<PbxAdapterResult> {
  checkDeviceHost(cfg.host);
  return new Promise((resolve) => {
    const sock = new net.Socket();
    const done = (r: PbxAdapterResult) => { sock.destroy(); resolve(r); };
    const send = (o: Record<string, string>) => sock.write(Object.entries(o).map(([k, v]) => `${k}: ${v.replace(/[\r\n]+/g, " ")}\r\n`).join("") + "\r\n");
    let buf = "";
    let step: "hello" | "challenge" | "login" | "action" = "hello";
    sock.setTimeout(6000);
    sock.on("timeout", () => done({ ok: false, message: "PBX did not answer in time" }));
    sock.on("error", (e) => done({ ok: false, message: e.message }));
    sock.on("close", () => resolve({ ok: false, message: "PBX closed the connection" }));
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      if (step === "hello" && buf.includes("\n")) {
        if (!/^Asterisk Call Manager/i.test(buf)) return done({ ok: false, message: "This address is not an Asterisk Manager (AMI)" });
        buf = buf.slice(buf.indexOf("\n") + 1);
        step = "challenge";
        send({ Action: "Challenge", AuthType: "MD5" });
      }
      for (let end = buf.indexOf("\r\n\r\n"); end >= 0; end = buf.indexOf("\r\n\r\n")) {
        const msg = buf.slice(0, end);
        buf = buf.slice(end + 4);
        const get = (k: string) => new RegExp(`^${k}:\\s*(.*)$`, "im").exec(msg)?.[1]?.trim();
        const response = get("Response");
        if (!response) continue; // an event that happened meanwhile
        if (response !== "Success") return done({ ok: false, message: get("Message") ?? "PBX refused" });
        if (step === "challenge") {
          step = "login";
          send({ Action: "Login", AuthType: "MD5", Username: cfg.username, Key: createHash("md5").update((get("Challenge") ?? "") + cfg.secret).digest("hex"), Events: "off" });
        } else if (step === "login") {
          if (!action) return done({ ok: true, message: "Signed in to Asterisk Manager" });
          step = "action";
          send(action);
        } else return done({ ok: true, message: get("Message") ?? "Call started" });
      }
    });
    sock.connect({ port: cfg.port, host: cfg.host, lookup: deviceLookup });
  });
}

const ariCall = (cfg: PbxTarget, method: "GET" | "POST", path: string, query: Record<string, string> = {}) =>
  callGateway(
    {
      method, url: `${cfg.port === 8089 || cfg.port === 443 ? "https" : "http"}://${cfg.host}:${cfg.port}${path}`, format: "form", successText: "",
      fields: [
        { in: "header", key: "authorization", value: `Basic ${Buffer.from(`${cfg.username}:${cfg.secret}`).toString("base64")}` },
        ...Object.entries(query).map(([key, value]) => ({ in: "query" as const, key, value })),
      ],
    },
    {}, { allowPrivate: true, timeoutMs: 6000 },
  ).then((a): PbxAdapterResult => ({ ok: a.ok, message: a.ok ? "Signed in to Asterisk ARI" : a.note }));

const dialable = (v: string) => /^[0-9A-Za-z*#+_-]{1,40}$/.test(v);

/**
 * One way to talk to any phone system: Asterisk Manager (also inside FreePBX, Issabel, VitalPBX), Asterisk ARI, or the
 * company's own HTTP address. It never throws: a PBX that is down must not touch billing. The secret stays on the server.
 */
export const pbxAdapter = {
  async testConnection(cfg: PbxTarget): Promise<PbxAdapterResult> {
    try {
      if (cfg.provider === "http_api") {
        // Starting a call is the only thing these addresses do, so a test would ring somebody.
        return cfg.callApi ? { ok: true, message: "saved" } : { ok: false, message: "No call address is saved" };
      }
      if (!cfg.host.trim() || !cfg.username.trim()) return { ok: false, message: "PBX host and username are required" };
      return cfg.provider === "asterisk_ari" ? await ariCall(cfg, "GET", "/ari/asterisk/info") : await amiSession(cfg);
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : "PBX probe failed" };
    }
  },

  /** Rings the agent's extension first; when it is picked up the PBX dials the customer. */
  async originateCall(cfg: PbxTarget & { extension: string; targetPhone: string; callId: string }): Promise<PbxAdapterResult> {
    const phone = cfg.targetPhone.replace(/[^\d*#+]/g, "");
    if (!dialable(cfg.extension) || !dialable(phone)) return { ok: false, message: "This number cannot be dialled" };
    const context = cfg.dialContext && dialable(cfg.dialContext) ? cfg.dialContext : "from-internal";
    try {
      if (cfg.provider === "http_api") {
        if (!cfg.callApi) return { ok: false, message: "No call address is saved" };
        const a = await callGateway(cfg.callApi, sendVars(phone, { extension: cfg.extension, call_id: cfg.callId, user: cfg.username, secret: cfg.secret }), { allowPrivate: true });
        return { ok: a.ok, message: a.ok ? "Call started" : a.note.split(cfg.secret || "\0").join("••••") };
      }
      const endpoint = `Local/${cfg.extension}@${context}`;
      if (cfg.provider === "asterisk_ari") {
        const r = await ariCall(cfg, "POST", "/ari/channels", { endpoint, extension: phone, context, priority: "1", callerId: cfg.extension, channelId: cfg.callId });
        return r.ok ? { ok: true, message: "Call started" } : r;
      }
      return await amiSession(cfg, {
        Action: "Originate", Channel: endpoint, Context: context, Exten: phone, Priority: "1", CallerID: cfg.extension, Timeout: "30000", Async: "true", ChannelId: cfg.callId,
      });
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : "Originate failed" };
    }
  },
};

/* ───────── Call notices from any company ───────── */

export const CALL_FIELDS = ["callId", "direction", "caller", "receiver", "extension", "status", "duration", "recording"] as const;
export type CallField = (typeof CALL_FIELDS)[number];

/** Names companies commonly use. The merchant's own mapping always comes first. */
const COMMON: Record<CallField, string[]> = {
  callId: ["call_id", "callid", "uniqueid", "unique_id", "linkedid", "uuid", "id"],
  direction: ["direction", "call_type", "type"],
  caller: ["caller", "caller_number", "from", "src", "source", "cli", "callerid", "caller_id"],
  receiver: ["receiver", "receiver_number", "to", "dst", "destination", "called", "did"],
  extension: ["extension", "ext", "agent", "agent_extension"],
  status: ["status", "disposition", "event", "state", "call_status"],
  duration: ["duration", "billsec", "duration_seconds", "talk_time"],
  recording: ["recording", "recording_url", "recordingurl", "record_url"],
};
const STATUS_WORDS: [RegExp, CallStatus][] = [
  [/^(completed?|hangup|ended|finished|end)$/, "completed"],
  [/^(answer(ed)?|connected|in.?progress|up)$/, "answered"],
  [/^(ring(ing)?|initiated|started|incoming|new|start)$/, "ringing"],
  [/^(busy)$/, "busy"],
  [/^(no.?answer|noanswer|timeout)$/, "no_answer"],
  [/^(missed|cancel(l?ed)?|abandon(ed)?)$/, "missed"],
  [/^(failed|failure|error|congestion|chanunavail)$/, "failed"],
];
const STATUSES = new Set<string>(["ringing", "answered", "busy", "no_answer", "missed", "completed", "failed"]);

/** {"a": {"b": 1}} → {"a.b": "1"}, short and flat, so any notice can be shown and mapped by name. */
export function flattenEvent(v: unknown, prefix = "", out: Record<string, string> = {}, depth = 0): Record<string, string> {
  if (Object.keys(out).length >= 60 || depth > 4) return out;
  if (v !== null && typeof v === "object") for (const [k, x] of Object.entries(v)) flattenEvent(x, prefix ? `${prefix}.${k}` : k, out, depth + 1);
  else if (prefix && v !== null && v !== undefined) out[prefix.slice(0, 80)] = String(v).slice(0, 300);
  return out;
}

export function readCallEvent(fields: Record<string, string>, fieldMap: Record<string, string>, statusMap: Record<string, string>) {
  const lower = new Map(Object.entries(fields).map(([k, v]) => [k.toLowerCase(), v]));
  const get = (f: CallField): string => {
    const own = fieldMap[f]?.trim().toLowerCase();
    return (own ? lower.get(own) : COMMON[f].map((k) => lower.get(k)).find((v) => v)) ?? "";
  };
  const said = get("status").trim();
  const word = said.toLowerCase();
  const mapped = Object.entries(statusMap).find(([k]) => k.trim().toLowerCase() === word)?.[1];
  const status = (mapped && STATUSES.has(mapped) ? mapped : STATUS_WORDS.find(([re]) => re.test(word))?.[1]) as CallStatus | undefined;
  const callId = get("callId").trim();
  const caller = get("caller").trim();
  if (!callId || !caller || !status) return null;
  const recording = get("recording").trim();
  return {
    callId: callId.slice(0, 120),
    direction: (/^out/i.test(get("direction")) ? "outbound" : "inbound") as CallDirection,
    callerNumber: caller.slice(0, 40),
    receiverNumber: get("receiver").slice(0, 40),
    extensionNumber: get("extension").slice(0, 30) || null,
    status,
    durationSeconds: Math.min(86_400, Math.max(0, Math.round(Number(get("duration")) || 0))),
    recordingUrl: /^https?:\/\//i.test(recording) ? recording.slice(0, 500) : null,
  };
}

export function normalizePhoneForMatch(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.startsWith("880") && digits.length === 13) return digits.slice(2); // 01xxxxxxxxx
  if (digits.length === 10 && digits.startsWith("1")) return `0${digits}`;
  return digits;
}

export async function getPbxSettingsPublic(tx: Tx, tenantId: string): Promise<PbxConfigRow> {
  const [r] = await tx<{
    id: string;
    company: string;
    dial_context: string;
    call_api_host: string;
    has_api: boolean;
    field_map: Record<string, string>;
    status_map: Record<string, string>;
    last_event_at: string | null;
    last_event_ok: boolean | null;
    last_event_fields: Record<string, string> | null;
    provider: PbxProvider;
    host: string;
    port: number;
    username: string;
    secret_enc: Buffer | null;
    default_trunk: string;
    enabled: boolean;
    status: "connected" | "disconnected" | "error";
    last_heartbeat_at: string | null;
    last_error: string | null;
  }[]>`
    SELECT id, company, dial_context, call_api_host, call_api_enc IS NOT NULL AS has_api, field_map, status_map, last_event_at::text, last_event_ok, last_event_fields,
           provider, host, port, username, secret_enc, default_trunk, enabled, status,
           last_heartbeat_at::text, last_error
    FROM pbx_settings WHERE tenant_id = ${tenantId}`;
  if (!r) {
    return {
      id: null, company: "", dialContext: "from-internal", hasCallApi: false, callApiHost: "", fieldMap: {}, statusMap: {}, lastEventAt: null, lastEventOk: null, lastEventFields: null,
      provider: "asterisk_ami",
      host: "",
      port: 5038,
      username: "",
      defaultTrunk: "SIP/trunk",
      enabled: false,
      status: "disconnected",
      hasSecret: false,
      lastHeartbeatAt: null,
      lastError: null,
    };
  }
  return {
    id: r.id, company: r.company, dialContext: r.dial_context, hasCallApi: r.has_api, callApiHost: r.call_api_host, fieldMap: r.field_map, statusMap: r.status_map,
    lastEventAt: r.last_event_at, lastEventOk: r.last_event_ok, lastEventFields: r.last_event_fields,
    provider: r.provider,
    host: r.host,
    port: r.port,
    username: r.username,
    defaultTrunk: r.default_trunk,
    enabled: r.enabled,
    status: r.status,
    hasSecret: Boolean(r.secret_enc),
    lastHeartbeatAt: r.last_heartbeat_at,
    lastError: r.last_error,
  };
}

export async function upsertPbxSettings(
  tx: Tx,
  tenantId: string,
  kek: Buffer,
  input: {
    provider: PbxProvider;
    host: string;
    port: number;
    username: string;
    secret?: string;
    defaultTrunk?: string;
    enabled: boolean;
    company?: string;
    dialContext?: string;
    fieldMap?: Record<string, string>;
    statusMap?: Record<string, string>;
  },
) {
  let secretEnc: Buffer | null = null;
  if (input.secret && input.secret.trim()) {
    secretEnc = encrypt(input.secret.trim(), kek);
  } else {
    const [cur] = await tx<{ secret_enc: Buffer | null }[]>`
      SELECT secret_enc FROM pbx_settings WHERE tenant_id = ${tenantId}`;
    secretEnc = cur?.secret_enc ?? null;
  }
  await tx`
    INSERT INTO pbx_settings (tenant_id, provider, host, port, username, secret_enc, default_trunk, enabled, company, dial_context, field_map, status_map, updated_at)
    VALUES (${tenantId}, ${input.provider}, ${input.host.trim()}, ${input.port}, ${input.username.trim()},
            ${secretEnc}, ${input.defaultTrunk?.trim() || "SIP/trunk"}, ${input.enabled},
            ${input.company ?? ""}, ${input.dialContext || "from-internal"}, ${tx.json(input.fieldMap ?? {})}, ${tx.json(input.statusMap ?? {})}, now())
    ON CONFLICT (tenant_id) DO UPDATE SET
      provider = EXCLUDED.provider,
      host = EXCLUDED.host,
      port = EXCLUDED.port,
      username = EXCLUDED.username,
      secret_enc = EXCLUDED.secret_enc,
      default_trunk = EXCLUDED.default_trunk,
      enabled = EXCLUDED.enabled,
      company = EXCLUDED.company,
      dial_context = EXCLUDED.dial_context,
      field_map = EXCLUDED.field_map,
      status_map = EXCLUDED.status_map,
      updated_at = now()`;
}

export async function matchClientsByPhone(
  tx: Tx,
  tenantId: string,
  rawPhone: string,
  allowedScope?: { branchIds?: string[] | null; resellerId?: string | null },
) {
  const norm = normalizePhoneForMatch(rawPhone);
  if (!norm || norm.length < 4) return [];
  const suffix10 = norm.slice(-10);

  const rows = await tx<{
    id: string;
    code: string;
    name: string;
    phone: string;
    status: string;
    client_type: string;
    due_paisa: string;
    advance_paisa: string;
    expires_on: string | null;
    is_mac_user: boolean;
    router_id: string | null;
    package_name: string | null;
    package_price_paisa: string | null;
    zone_name: string | null;
    pop_name: string | null;
    branch_id: string | null;
    reseller_id: string | null;
  }[]>`
    SELECT c.id, c.code, c.name, c.phone, c.status, c.client_type,
           c.due_paisa, c.advance_paisa, to_char(c.expires_on, 'YYYY-MM-DD') AS expires_on,
           c.is_mac_user, c.router_id, pk.name AS package_name, pk.price_paisa AS package_price_paisa,
           z.name AS zone_name, p.name AS pop_name, c.branch_id, c.reseller_id
    FROM clients c
    LEFT JOIN packages pk ON pk.id = c.package_id
    LEFT JOIN zones z ON z.id = c.zone_id
    LEFT JOIN pops p ON p.id = c.pop_id
    WHERE c.tenant_id = ${tenantId}
      AND c.deleted_at IS NULL
      AND (
        regexp_replace(c.phone, '\D', '', 'g') LIKE ${"%" + suffix10}
        OR regexp_replace(COALESCE(c.alt_phone, ''), '\D', '', 'g') LIKE ${"%" + suffix10}
      )
    ORDER BY c.created_at DESC
    LIMIT 10`;

  const scoped = rows.filter((c) => {
    if (allowedScope?.resellerId && c.reseller_id !== allowedScope.resellerId) return false;
    if (allowedScope?.branchIds && allowedScope.branchIds.length > 0 && c.branch_id && !allowedScope.branchIds.includes(c.branch_id)) return false;
    return true;
  });

  const out = [];
  for (const c of scoped) {
    const recentTickets = await tx<{ id: string; ticket_no: string; subject: string; status: string; created_at: string }[]>`
      SELECT id, ticket_no, subject, status, created_at::text
      FROM tickets
      WHERE tenant_id = ${tenantId} AND client_id = ${c.id} AND deleted_at IS NULL
      ORDER BY created_at DESC LIMIT 5`;
    out.push({
      id: c.id,
      code: c.code,
      name: c.name,
      phone: c.phone,
      status: c.status,
      clientType: c.client_type,
      duePaisa: Number(c.due_paisa),
      advancePaisa: Number(c.advance_paisa),
      monthlyBillPaisa: Number(c.package_price_paisa ?? 0),
      paymentStatus: Number(c.due_paisa) > 0 ? "unpaid" : "paid",
      expiresOn: c.expires_on,
      connectionType: c.is_mac_user ? "MAC" : c.router_id ? "PPPoE" : "No MikroTik",
      zoneName: c.zone_name ?? c.pop_name ?? "—",
      packageName: c.package_name ?? "—",
      recentTickets: recentTickets.map((tk) => ({
        id: tk.id,
        ticketNo: tk.ticket_no,
        subject: tk.subject,
        status: tk.status,
        createdAt: tk.created_at,
      })),
    });
  }
  return out;
}

/**
 * Idempotent call event upsert by (tenant_id, call_id) for CTI reliability.
 */
export async function recordCallEvent(
  tx: Tx,
  tenantId: string,
  input: {
    callId: string;
    direction: CallDirection;
    callerNumber: string;
    receiverNumber?: string;
    extensionNumber?: string | null;
    agentUserId?: string | null;
    clientId?: string | null;
    status: CallStatus;
    durationSeconds?: number;
    recordingUrl?: string | null;
    callNotes?: string | null;
  },
) {
  let agentId = input.agentUserId ?? null;
  if (!agentId && input.extensionNumber) {
    const [ext] = await tx<{ user_id: string }[]>`
      SELECT user_id FROM agent_extensions
      WHERE tenant_id = ${tenantId} AND extension_number = ${input.extensionNumber} LIMIT 1`;
    agentId = ext?.user_id ?? null;
  }

  let clientId = input.clientId ?? null;
  if (!clientId) {
    const phoneToMatch = input.direction === "inbound" ? input.callerNumber : (input.receiverNumber || input.callerNumber);
    const matched = await matchClientsByPhone(tx, tenantId, phoneToMatch);
    if (matched.length === 1) clientId = matched[0]!.id;
  }

  const isAnswered = input.status === "answered" || input.status === "completed";
  const isEnded = input.status === "completed" || input.status === "missed" || input.status === "busy" || input.status === "no_answer" || input.status === "failed";
  const followUpStatus = input.status === "missed" || input.status === "no_answer" ? "pending" : "none";

  const [row] = await tx<{ id: string }[]>`
    INSERT INTO call_logs (
      tenant_id, call_id, direction, caller_number, receiver_number, client_id,
      agent_user_id, extension_number, status, started_at, answered_at, ended_at,
      duration_seconds, recording_url, follow_up_status, call_notes
    )
    VALUES (
      ${tenantId}, ${input.callId}, ${input.direction}, ${input.callerNumber}, ${input.receiverNumber ?? ""},
      ${clientId}, ${agentId}, ${input.extensionNumber ?? null}, ${input.status}, now(),
      ${isAnswered ? tx`now()` : null}, ${isEnded ? tx`now()` : null},
      ${input.durationSeconds ?? 0}, ${input.recordingUrl ?? null}, ${followUpStatus}, ${input.callNotes ?? null}
    )
    ON CONFLICT (tenant_id, call_id) DO UPDATE SET
      client_id = COALESCE(call_logs.client_id, EXCLUDED.client_id),
      agent_user_id = COALESCE(EXCLUDED.agent_user_id, call_logs.agent_user_id),
      extension_number = COALESCE(EXCLUDED.extension_number, call_logs.extension_number),
      status = EXCLUDED.status,
      answered_at = CASE WHEN ${isAnswered} AND call_logs.answered_at IS NULL THEN now() ELSE call_logs.answered_at END,
      ended_at = CASE WHEN ${isEnded} THEN now() ELSE call_logs.ended_at END,
      duration_seconds = GREATEST(call_logs.duration_seconds, EXCLUDED.duration_seconds),
      recording_url = COALESCE(EXCLUDED.recording_url, call_logs.recording_url),
      follow_up_status = CASE WHEN call_logs.follow_up_status = 'done' THEN 'done'
                              WHEN EXCLUDED.status IN ('missed', 'no_answer') THEN 'pending'
                              ELSE call_logs.follow_up_status END,
      call_notes = COALESCE(EXCLUDED.call_notes, call_logs.call_notes)
    RETURNING id`;

  if (input.extensionNumber) {
    const extStatus = input.status === "ringing" || input.status === "answered" ? "busy" : "online";
    await tx`
      UPDATE agent_extensions SET status = ${extStatus}, last_registered_at = now()
      WHERE tenant_id = ${tenantId} AND extension_number = ${input.extensionNumber}`;
  }

  await appendActivity(tx, tenantId, {
    actorId: agentId,
    action: `cti.call_${input.status}`,
    entity: "call_log",
    entityId: row!.id,
    diff: { callId: input.callId, direction: input.direction, callerNumber: input.callerNumber },
  });

  return row!.id;
}

export function decryptPbxSecret(enc: Buffer | null, kek: Buffer): string {
  if (!enc) return "";
  try {
    return decrypt(enc, kek).toString("utf8");
  } catch {
    return "";
  }
}
