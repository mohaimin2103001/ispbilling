import { callGateway, describeConfig, GATEWAY_PRESETS, gatewayHost, openConfig, PlatformError, sealConfig, sendVars, type Tx } from "@isp/db";
import { normalizeBdPhone } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { CodedError } from "../lib/errors.js";
import { GatewayInput, mergeGateway } from "../lib/message-gateways.js";
import { hit } from "../lib/rate-limit.js";
import { platformDb } from "./public-saas.js";

type Change = <T>(c: Context<AppEnv>, a: { action: string; target?: string | null; detail?: unknown }, fn: (tx: Tx) => Promise<T>) => Promise<T>;

/** The SMS and voice gateway we sell to merchants, and its price. */
export function addMessagingRoutes(platform: Hono<AppEnv>, can: (a: "settings") => MiddlewareHandler<AppEnv>, change: Change) {
  platform.get("/messaging", async (c) => {
    const db = platformDb(c);
    const [prices] = await db`SELECT sms_rate_paisa AS "smsPaisa", voice_rate_paisa AS "voicePaisa", voice_pulse_sec AS "pulseSec" FROM platform_message_prices`;
    const rows = await db<{ channel: string; name: string; preset: string; enabled: boolean; config_enc: Buffer }[]>`SELECT channel, name, preset, enabled, config_enc FROM platform_message_gateways`;
    const [sent] = await db`
      SELECT (SELECT count(*)::int FROM sms_messages WHERE gateway_source = 'platform' AND status = 'sent' AND created_at > now() - interval '30 days') AS sms,
             (SELECT count(*)::int FROM sms_messages WHERE gateway_source = 'platform' AND status = 'failed' AND created_at > now() - interval '30 days') AS "smsFailed",
             (SELECT count(*)::int FROM sms_voice_logs WHERE gateway_source = 'platform' AND status NOT IN ('queued', 'sending', 'failed') AND created_at > now() - interval '30 days') AS voice`;
    return c.json({
      prices, sent, presets: GATEWAY_PRESETS,
      gateways: rows.map(({ config_enc, ...r }) => ({ ...r, config: describeConfig(openConfig(config_enc, c.get("deps").kek)) })),
    });
  });

  platform.put(
    "/messaging/prices",
    can("settings"),
    zValidator("json", z.object({ smsPaisa: z.number().int().min(0).max(10_000), voicePaisa: z.number().int().min(0).max(10_000), pulseSec: z.number().int().min(1).max(300) })),
    async (c) => {
      const b = c.req.valid("json");
      await change(c, { action: "messaging.prices_changed", detail: b }, (tx) => tx`
        UPDATE platform_message_prices SET sms_rate_paisa = ${b.smsPaisa}, voice_rate_paisa = ${b.voicePaisa}, voice_pulse_sec = ${b.pulseSec}, updated_at = now()`);
      return c.json({ ok: true });
    },
  );

  platform.put("/messaging/gateway", can("settings"), zValidator("json", GatewayInput.extend({ enabled: z.boolean().default(true) })), async (c) => {
    const b = c.req.valid("json");
    const { kek } = c.get("deps");
    await change(c, { action: "messaging.gateway_saved", target: b.channel, detail: { name: b.name, enabled: b.enabled } }, async (tx) => {
      const [old] = await tx<{ config_enc: Buffer }[]>`SELECT config_enc FROM platform_message_gateways WHERE channel = ${b.channel} FOR UPDATE`;
      const cfg = mergeGateway(b, old ? openConfig(old.config_enc, kek) : null, [b.channel === "sms" ? "message" : "audio"]);
      await tx`
        INSERT INTO platform_message_gateways (channel, name, preset, host, config_enc, enabled)
        VALUES (${b.channel}, ${b.name}, ${b.preset}, ${gatewayHost(cfg.url)}, ${sealConfig(cfg, kek)}, ${b.enabled})
        ON CONFLICT (channel) DO UPDATE SET name = EXCLUDED.name, preset = EXCLUDED.preset, host = EXCLUDED.host, config_enc = EXCLUDED.config_enc, enabled = EXCLUDED.enabled, updated_at = now()`;
    });
    return c.json({ ok: true });
  });

  platform.delete("/messaging/gateway/:channel", can("settings"), async (c) => {
    const channel = c.req.param("channel");
    await change(c, { action: "messaging.gateway_removed", target: channel }, async (tx) => {
      const r = await tx`DELETE FROM platform_message_gateways WHERE channel = ${channel}`;
      if (!r.count) throw new PlatformError("not_found", "Not found");
    });
    return c.json({ ok: true });
  });

  /** Really sends one SMS (or plays one recording) to the number the admin typed. */
  platform.post(
    "/messaging/test",
    can("settings"),
    zValidator("json", z.object({ channel: z.enum(["sms", "voice"]), number: z.string().trim().max(20), audioUrl: z.url().max(500).optional() })),
    async (c) => {
      const b = c.req.valid("json");
      const phone = normalizeBdPhone(b.number);
      if (!phone) throw new CodedError(400, "sms_bad_number", "Enter a Bangladeshi mobile number");
      if (b.channel === "voice" && !b.audioUrl) throw new CodedError(400, "voice_no_audio", "Give the address of a recording");
      if (hit(c.get("deps"), "gw-test:platform", 20, 10 * 60_000)) throw new CodedError(409, "gw_test_limit", "Too many tests. Wait a few minutes");
      const [g] = await platformDb(c)<{ config_enc: Buffer }[]>`SELECT config_enc FROM platform_message_gateways WHERE channel = ${b.channel}`;
      if (!g) throw new CodedError(404, "not_found", "Not found");
      const a = await callGateway(openConfig(g.config_enc, c.get("deps").kek), sendVars(phone, { message: "Test SMS", unicode8: "", audio: b.audioUrl ?? "", id: "test" }));
      await change(c, { action: "messaging.gateway_tested", target: b.channel, detail: { to: phone, ok: a.ok } }, async () => {});
      return c.json({ ok: a.ok, note: a.note });
    },
  );
}
