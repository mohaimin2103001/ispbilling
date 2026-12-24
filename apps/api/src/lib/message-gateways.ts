import { gatewayHost, GATEWAY_PRESETS, type GatewayConfig } from "@isp/db";
import type { Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { CodedError } from "./errors.js";

/** Where outside companies reach our API: for the recording a voice gateway fetches and for PBX call notices. */
export function publicApiBase(c: Context<AppEnv>): string {
  const set = process.env["PUBLIC_API_URL"]?.trim();
  if (set) return set.replace(/\/+$/, "");
  const u = new URL(c.req.url);
  return `${c.get("deps").secureCookies ? "https:" : u.protocol}//${u.host}`;
}

export const GatewayRequest = z.object({
  method: z.enum(["GET", "POST"]),
  format: z.enum(["form", "json", "raw_json"]).default("form"),
  /** Empty when editing: keep the saved address. */
  url: z.string().trim().max(500).default(""),
  fields: z.array(z.object({
    in: z.enum(["query", "body", "header"]),
    key: z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9_.[\]-]+$/),
    value: z.string().max(1000),
    /** The value was typed in earlier and is kept as it is. */
    saved: z.boolean().default(false),
  })).max(30),
  /** Missing when editing: keep the saved body. */
  body: z.string().trim().max(4000).optional(),
  successText: z.string().trim().max(120).default(""),
});
export const GatewayInput = GatewayRequest.extend({
  channel: z.enum(["sms", "voice"]),
  name: z.string().trim().min(2).max(60),
  preset: z.string().max(30).refine((p) => p === "custom" || GATEWAY_PRESETS.some((x) => x.code === p)).default("custom"),
});

/**
 * The typed form plus what was saved before. Saved keys are only carried over to the same company: otherwise changing
 * the address would hand the old company's key to another server.
 */
export function mergeGateway(b: z.infer<typeof GatewayRequest>, old: GatewayConfig | null, needs: string[]): GatewayConfig {
  let url = b.url.split("#")[0]!;
  const fields: GatewayConfig["fields"] = [];
  const cut = url.indexOf("?");
  if (cut >= 0) {
    for (const [key, value] of new URLSearchParams(url.slice(cut + 1))) fields.push({ in: "query", key, value });
    url = url.slice(0, cut);
  }
  const sameHost = !url || (old !== null && gatewayHost(old.url) === gatewayHost(url));
  if (!url) url = old?.url ?? "";
  if (!/^https?:\/\//i.test(url) || !gatewayHost(url)) throw new CodedError(400, "gw_url", "Enter the full web address, starting with https://");
  for (const f of b.fields) {
    if (!f.saved) fields.push({ in: f.in, key: f.key, value: f.value.trim() });
    else {
      const was = sameHost ? old?.fields.find((x) => x.in === f.in && x.key === f.key) : undefined;
      if (!was) throw new CodedError(400, "gw_retype", "The address changed, so type the keys again");
      fields.push({ in: f.in, key: f.key, value: was.value });
    }
  }
  if (b.body === undefined && b.format === "raw_json" && old?.body && !sameHost) throw new CodedError(400, "gw_retype", "The address changed, so type the keys again");
  const body = b.body ?? (sameHost ? old?.body : undefined);
  const cfg: GatewayConfig = { method: b.method, url, format: b.format, fields, successText: b.successText, ...(b.format === "raw_json" && body ? { body } : {}) };
  if (cfg.body) {
    try {
      JSON.parse(cfg.body);
    } catch {
      throw new CodedError(400, "gw_json", "The JSON body is not valid");
    }
  }
  const sent = [cfg.url, ...cfg.fields.filter((f) => !(cfg.method === "GET" && f.in === "body")).map((f) => f.value), cfg.format === "raw_json" ? cfg.body ?? "" : ""].join("\n");
  const has = (k: string) => sent.includes(`{${k}}`);
  if (!has("number") && !has("number11")) throw new CodedError(400, "gw_no_number", "Put {number} where the phone number goes");
  for (const k of needs) if (!has(k)) throw new CodedError(400, `gw_no_${k}`, `Put {${k}} where it goes`);
  return cfg;
}
