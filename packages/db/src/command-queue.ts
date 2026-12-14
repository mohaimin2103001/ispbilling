import { decrypt } from "@isp/crypto";
import { raiseOrUpdateNetworkAlert } from "./alerts.js";
import { appendActivity } from "./ledger.js";
import { pushClientSecretLive, removeClientSecretLive } from "./mikrotik-service.js";
import { unwrapDekFromMaster } from "./seed-helpers.js";
import type { Tx } from "./tenant.js";

export interface OutboxCommandRow {
  id: string;
  tenant_id: string;
  topic: string;
  payload: Record<string, unknown>;
  status: "pending" | "sent" | "confirmed" | "failed";
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  created_at: string;
  confirmed_at: string | null;
}

export async function sendTelegramBotMessage(
  botToken: string,
  chatId: string,
  text: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return { ok: false, error: `Telegram HTTP ${res.status}: ${body.slice(0, 120)}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function resolveTelegramCreds(
  tx: Tx,
  tenantId: string,
  kek: Buffer,
  ownerUserId?: string | null,
): Promise<{ token: string | null; chatIds: string[] }> {
  const dek = await unwrapDekFromMaster(tx, tenantId, kek);
  if (ownerUserId) {
    const [rp] = await tx<{ telegram_chat_id: string | null; telegram_bot_token_enc: Buffer | null }[]>`
      SELECT telegram_chat_id, telegram_bot_token_enc FROM reseller_profiles WHERE user_id = ${ownerUserId} AND tenant_id = ${tenantId}`;
    if (rp?.telegram_chat_id) {
      let tok: string | null = null;
      if (rp.telegram_bot_token_enc) {
        try { tok = decrypt(rp.telegram_bot_token_enc, dek).toString("utf8"); } catch {}
      }
      if (!tok) {
        const [mp] = await tx<{ telegram_bot_token_enc: Buffer | null }[]>`
          SELECT telegram_bot_token_enc FROM merchant_profiles WHERE tenant_id = ${tenantId}`;
        if (mp?.telegram_bot_token_enc) {
          try { tok = decrypt(mp.telegram_bot_token_enc, dek).toString("utf8"); } catch {}
        }
      }
      return { token: tok, chatIds: [rp.telegram_chat_id] };
    }
  }
  const [mp] = await tx<{
    telegram_bot_token_enc: Buffer | null;
    telegram_recipients: { chatId: string; enabled?: boolean }[] | null;
  }[]>`
    SELECT telegram_bot_token_enc, telegram_recipients FROM merchant_profiles WHERE tenant_id = ${tenantId} LIMIT 1`;
  let tok: string | null = null;
  if (mp?.telegram_bot_token_enc) {
    try { tok = decrypt(mp.telegram_bot_token_enc, dek).toString("utf8"); } catch {}
  }
  const chatIds = Array.isArray(mp?.telegram_recipients)
    ? mp.telegram_recipients.filter((r) => r?.chatId && r.enabled !== false).map((r) => r.chatId)
    : [];
  return { token: tok, chatIds };
}

/**
 * §6.6 Command Queue + Retry processor (max 5 attempts with backoff; raises Admin Alert on final failure).
 */
export async function processCommandQueueBatch(
  tx: Tx,
  tenantId: string,
  kek: Buffer,
  limit = 25,
): Promise<{ processed: number; confirmed: number; retried: number; failed: number }> {
  const rows = await tx<OutboxCommandRow[]>`
    SELECT id, tenant_id, topic, payload, status, attempts, max_attempts, last_error, created_at::text, confirmed_at::text
    FROM outbox
    WHERE tenant_id = ${tenantId}
      AND status IN ('pending', 'sent')
      AND next_retry_at <= now()
    ORDER BY created_at ASC
    LIMIT ${limit}
    FOR UPDATE SKIP LOCKED`;

  let confirmed = 0;
  let retried = 0;
  let failed = 0;

  for (const row of rows) {
    const attemptNo = Number(row.attempts ?? 0) + 1;
    await tx`UPDATE outbox SET status = 'sent', attempts = ${attemptNo} WHERE id = ${row.id}`;
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    const clientId = typeof payload["clientId"] === "string" ? payload["clientId"] : null;

    try {
      if (
        row.topic === "net.enable" ||
        row.topic === "net.disable" ||
        row.topic === "net.create" ||
        row.topic === "net.update_password" ||
        row.topic === "net.recreate_secret"
      ) {
        if (clientId) {
          const reason = String(payload["reason"] ?? "");
          if (reason === "trashed") {
            await removeClientSecretLive(tx, tenantId, clientId, kek);
          } else {
            const r = await pushClientSecretLive(tx, tenantId, clientId, kek, {
              clearActiveSession: row.topic === "net.disable" || row.topic === "net.update_password",
            });
            if (!r.pushed && r.reasonKey !== "no_router_assigned") {
              throw new Error(r.reasonKey ?? "router_command_failed");
            }
          }
        }
      } else if (row.topic === "notify.telegram") {
        const message = String(payload["text"] ?? payload["message"] ?? "");
        const ownerUserId = typeof payload["ownerUserId"] === "string" ? payload["ownerUserId"] : null;
        if (message) {
          const creds = await resolveTelegramCreds(tx, tenantId, kek, ownerUserId);
          if (creds.token && creds.chatIds.length > 0) {
            for (const chatId of creds.chatIds) {
              const sendRes = await sendTelegramBotMessage(creds.token, chatId, message);
              if (!sendRes.ok) throw new Error(sendRes.error ?? "telegram_send_failed");
            }
          }
        }
      }

      await tx`
        UPDATE outbox
        SET status = 'confirmed', confirmed_at = now(), processed_at = now(), last_error = NULL
        WHERE id = ${row.id}`;
      confirmed++;
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      const maxAtt = Number(row.max_attempts ?? 5);
      if (attemptNo >= maxAtt) {
        await tx`
          UPDATE outbox
          SET status = 'failed', last_error = ${errMsg}, processed_at = now()
          WHERE id = ${row.id}`;
        failed++;
        await raiseOrUpdateNetworkAlert(tx, {
          tenantId,
          category: "command",
          alertType: "command_failed",
          severity: "critical",
          dedupKey: `command:${row.id}`,
          clientId,
          deviceName: row.topic,
          reasonKey: "command_failed",
          reasonText: `MikroTik command ${row.topic} failed after ${attemptNo} attempts: ${errMsg}`,
          details: { outboxId: row.id, topic: row.topic, payload, attempts: attemptNo, error: errMsg },
        });
        await appendActivity(tx, tenantId, {
          actorId: null,
          action: "command.failed",
          entity: "outbox",
          entityId: row.id,
          diff: { topic: row.topic, clientId, attempts: attemptNo, error: errMsg },
        });
      } else {
        const backoffSec = Math.min(600, 30 * 2 ** (attemptNo - 1));
        await tx`
          UPDATE outbox
          SET status = 'pending',
              last_error = ${errMsg},
              next_retry_at = now() + make_interval(secs => ${backoffSec})
          WHERE id = ${row.id}`;
        retried++;
      }
    }
  }

  return { processed: rows.length, confirmed, retried, failed };
}
