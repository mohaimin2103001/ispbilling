import { sha256Hex } from "@isp/crypto";
import { flattenEvent, readCallEvent, recordCallEvent, tenantTx } from "@isp/db";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "../context.js";
import { rateLimit } from "../lib/rate-limit.js";

/** Addresses outside companies open. The long random part of the address is the only key. */
export const voiceAudio = new Hono<AppEnv>();
export const pbxHook = new Hono<AppEnv>();

const TOKEN = /^[A-Za-z0-9_-]{30,80}$/;
const gone = () => new HTTPException(404, { message: "not found" });

/** The recording a voice gateway plays. */
voiceAudio.get("/voice-audio/:token", rateLimit("voice-audio", 600, 60_000), async (c) => {
  const token = c.req.param("token");
  if (!TOKEN.test(token)) throw gone();
  const [r] = await c.get("deps").sql<{ data_url: string | null }[]>`SELECT data_url FROM public_voice_audio(${token})`;
  const m = /^data:[^,]*;base64,(.+)$/s.exec(r?.data_url ?? "");
  if (!m) throw gone();
  const buf = Buffer.from(m[1]!, "base64");
  c.header("content-type", buf.toString("latin1", 0, 4) === "RIFF" ? "audio/wav" : "audio/mpeg");
  c.header("x-content-type-options", "nosniff");
  c.header("cache-control", "private, max-age=300");
  c.header("cross-origin-resource-policy", "cross-origin");
  return c.body(new Uint8Array(buf));
});

/** A call notice from the merchant's phone company, in whatever shape it sends: JSON, a form, or the address itself. */
pbxHook.on(["GET", "POST"], "/:token", rateLimit("pbx-hook", 600, 60_000), async (c) => {
  const token = c.req.param("token");
  if (!TOKEN.test(token)) throw gone();
  const { sql } = c.get("deps");
  const [cfg] = await sql<{ tenant_id: string; field_map: Record<string, string>; status_map: Record<string, string> }[]>`SELECT * FROM public_pbx_by_hook(${sha256Hex(token)})`;
  if (!cfg) throw gone();
  const fields = flattenEvent(c.req.query());
  if (c.req.method === "POST") {
    const raw = (await c.req.text()).slice(0, 64_000);
    const type = c.req.header("content-type") ?? "";
    try {
      if (/json/i.test(type) || /^\s*[{[]/.test(raw)) flattenEvent(JSON.parse(raw), "", fields);
      else if (/multipart/i.test(type)) flattenEvent(Object.fromEntries([...raw.matchAll(/name="([^"]{1,80})"\r?\n\r?\n([^\r\n]*)/g)].map((m) => [m[1]!, m[2]!])), "", fields);
      else flattenEvent(Object.fromEntries(new URLSearchParams(raw)), "", fields);
    } catch {
      throw new HTTPException(400, { message: "the notice is not valid JSON" });
    }
  }
  const ev = readCallEvent(fields, cfg.field_map, cfg.status_map);
  await tenantTx(sql, { tenantId: cfg.tenant_id }, async (tx) => {
    await tx`UPDATE pbx_settings SET last_event_at = now(), last_event_ok = ${Boolean(ev)}, last_event_fields = ${tx.json(fields)} WHERE tenant_id = ${cfg.tenant_id}`;
    if (ev) await recordCallEvent(tx, cfg.tenant_id, ev);
  });
  if (!ev) return c.json({ ok: false, message: "call id, caller or status was not found; set the field names in the call center settings" }, 422);
  return c.json({ ok: true });
});
