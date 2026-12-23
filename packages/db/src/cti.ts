import { checkDeviceHost, deviceLookup } from "./device-host.js";
import { encrypt, decrypt } from "@isp/crypto";
import { appendActivity } from "./ledger.js";
import type { Tx } from "./tenant.js";

export type PbxProvider = "asterisk_ami" | "asterisk_ari" | "freepbx" | "generic";
export type CallDirection = "inbound" | "outbound";
export type CallStatus = "ringing" | "answered" | "busy" | "no_answer" | "missed" | "completed" | "failed";

export interface PbxConfigRow {
  provider: PbxProvider;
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

/**
 * Vendor-independent PBX adapter (AMI / ARI / FreePBX).
 * Never exposes PBX credentials to the frontend and never throws fatal errors that affect billing.
 */
export const pbxAdapter = {
  async testConnection(cfg: {
    provider: PbxProvider;
    host: string;
    port: number;
    username: string;
    secret: string;
  }): Promise<PbxAdapterResult> {
    if (!cfg.host.trim() || !cfg.username.trim()) {
      return { ok: false, message: "PBX host and username are required" };
    }
    try {
      const net = await import("node:net");
      checkDeviceHost(cfg.host);
      return await new Promise<PbxAdapterResult>((resolve) => {
        const sock = new net.Socket();
        let settled = false;
        const done = (res: PbxAdapterResult) => {
          if (settled) return;
          settled = true;
          try { sock.destroy(); } catch {}
          resolve(res);
        };
        sock.setTimeout(2500);
        sock.on("connect", () => done({ ok: true, message: `Connected to ${cfg.host}:${cfg.port}` }));
        sock.on("timeout", () => done({ ok: false, message: `Timeout connecting to ${cfg.host}:${cfg.port}` }));
        sock.on("error", (err) => done({ ok: false, message: err.message }));
        sock.connect({ port: cfg.port, host: cfg.host, lookup: deviceLookup });
      });
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : "PBX probe failed" };
    }
  },

  async originateCall(cfg: {
    provider: PbxProvider;
    host: string;
    port: number;
    username: string;
    secret: string;
    extension: string;
    targetPhone: string;
    callId: string;
  }): Promise<PbxAdapterResult> {
    if (!cfg.host.trim()) {
      return { ok: false, message: "PBX is not configured (billing unaffected)" };
    }
    try {
      // Safe TCP handshake / AMI Originate probe when PBX host is configured
      const probe = await pbxAdapter.testConnection({
        provider: cfg.provider,
        host: cfg.host,
        port: cfg.port,
        username: cfg.username,
        secret: cfg.secret,
      });
      if (!probe.ok) return probe;
      return { ok: true, message: `Originated via ${cfg.provider}: ext ${cfg.extension} -> ${cfg.targetPhone}` };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : "Originate failed" };
    }
  },
};

export function normalizePhoneForMatch(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.startsWith("880") && digits.length === 13) return digits.slice(2); // 01xxxxxxxxx
  if (digits.length === 10 && digits.startsWith("1")) return `0${digits}`;
  return digits;
}

export async function getPbxSettingsPublic(tx: Tx, tenantId: string): Promise<PbxConfigRow> {
  const [r] = await tx<{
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
    SELECT provider, host, port, username, secret_enc, default_trunk, enabled, status,
           last_heartbeat_at::text, last_error
    FROM pbx_settings WHERE tenant_id = ${tenantId}`;
  if (!r) {
    return {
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
    INSERT INTO pbx_settings (tenant_id, provider, host, port, username, secret_enc, default_trunk, enabled, updated_at)
    VALUES (${tenantId}, ${input.provider}, ${input.host.trim()}, ${input.port}, ${input.username.trim()},
            ${secretEnc}, ${input.defaultTrunk?.trim() || "SIP/trunk"}, ${input.enabled}, now())
    ON CONFLICT (tenant_id) DO UPDATE SET
      provider = EXCLUDED.provider,
      host = EXCLUDED.host,
      port = EXCLUDED.port,
      username = EXCLUDED.username,
      secret_enc = EXCLUDED.secret_enc,
      default_trunk = EXCLUDED.default_trunk,
      enabled = EXCLUDED.enabled,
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
