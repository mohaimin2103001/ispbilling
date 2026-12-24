import http from "node:http";
import https from "node:https";
import { decrypt, encrypt } from "@isp/crypto";
import { checkDeviceHost, checkPublicHost, DeviceHostError, deviceLookup, publicLookup } from "./device-host.js";

/**
 * How to ask an outside company for something over HTTP: send an SMS, play a voice message, start a call.
 * The merchant describes the request once; {number}, {message} and so on are filled in for every send.
 */
export type GatewayPlace = "query" | "body" | "header";
export interface GatewayField { in: GatewayPlace; key: string; value: string }
export interface GatewayConfig {
  method: "GET" | "POST";
  url: string;
  format: "form" | "json" | "raw_json";
  fields: GatewayField[];
  /** The whole JSON body, for `raw_json`. */
  body?: string;
  /** Text the answer must contain. Empty: any 2xx answer counts. */
  successText: string;
}

const PLACEHOLDER = /\{(\w+)\}/g;
export const hasPlaceholder = (v: string) => /\{\w+\}/.test(v);
export const gatewayHost = (url: string) => {
  try { return new URL(url.replace(PLACEHOLDER, "x")).host; } catch { return ""; }
};

export interface GatewayPreset { code: string; channel: "sms" | "voice"; name: string; docs: string; config: GatewayConfig; asks: { key: string; label: "api_key" | "sender_id"; optional?: boolean }[] }

/** Only companies whose public API pages were read (24 December 2026). Every other company uses the general form. */
export const GATEWAY_PRESETS: GatewayPreset[] = [
  {
    code: "alpha_sms", channel: "sms", name: "Alpha SMS (sms.net.bd)", docs: "https://sms.net.bd/api",
    asks: [{ key: "api_key", label: "api_key" }, { key: "sender_id", label: "sender_id", optional: true }],
    config: {
      method: "POST", url: "https://api.sms.net.bd/sendsms", format: "form", successText: "\"error\":0",
      fields: [{ in: "body", key: "api_key", value: "" }, { in: "body", key: "sender_id", value: "" }, { in: "body", key: "to", value: "{number}" }, { in: "body", key: "msg", value: "{message}" }],
    },
  },
  {
    code: "automas", channel: "sms", name: "Automas SMS", docs: "https://sms.automas.com.bd/api",
    asks: [{ key: "apikey", label: "api_key" }, { key: "sender", label: "sender_id" }],
    config: {
      method: "GET", url: "https://api.automas.com.bd/smsapiv3", format: "form", successText: "\"status\":0",
      fields: [
        { in: "query", key: "apikey", value: "" }, { in: "query", key: "sender", value: "" }, { in: "query", key: "msisdn", value: "{number}" },
        { in: "query", key: "smstext", value: "{message}" }, { in: "query", key: "smsformat", value: "{unicode8}" },
      ],
    },
  },
];

const jsonInner = (v: string) => JSON.stringify(v).slice(1, -1);
const fill = (tpl: string, vars: Record<string, string>, as: (v: string) => string = (v) => v) =>
  tpl.replace(PLACEHOLDER, (m, k: string) => (k in vars ? as(vars[k]!) : m));

export interface BuiltRequest { method: string; url: URL; headers: Record<string, string>; body: string | null }

export function buildGatewayRequest(cfg: GatewayConfig, vars: Record<string, string>): BuiltRequest {
  const url = new URL(fill(cfg.url, vars, encodeURIComponent));
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("only http and https addresses work");
  const headers: Record<string, string> = { accept: "application/json, text/plain, */*", "user-agent": "isp-billing" };
  const body: [string, string][] = [];
  for (const f of cfg.fields) {
    const v = fill(f.value, vars);
    if (v === "" && (f.value === "" || hasPlaceholder(f.value))) continue; // an unused optional field is left out
    if (f.in === "query") url.searchParams.append(f.key, v);
    else if (f.in === "header") headers[f.key.toLowerCase()] = v.replace(/[\r\n]+/g, " ");
    else body.push([f.key, v]);
  }
  if (cfg.method === "GET") return { method: "GET", url, headers, body: null };
  if (cfg.format === "form") {
    headers["content-type"] ??= "application/x-www-form-urlencoded";
    return { method: "POST", url, headers, body: new URLSearchParams(body).toString() };
  }
  headers["content-type"] ??= "application/json";
  return { method: "POST", url, headers, body: cfg.format === "json" ? JSON.stringify(Object.fromEntries(body)) : fill(cfg.body ?? "{}", vars, jsonInner) };
}

export interface GatewayAnswer {
  ok: boolean;
  /** What the company answered, or why it could not be reached. Our own saved values are taken out. */
  note: string;
  /** Nothing reached the company, so sending again cannot send twice. */
  notReached: boolean;
}

/** Never show a saved key again, even when the company repeats it in its answer. */
function clean(text: string, cfg: GatewayConfig): string {
  let out = text;
  for (const f of cfg.fields) if (f.value.length >= 4 && !hasPlaceholder(f.value)) out = out.split(f.value).join("••••");
  return out.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
}

export interface CallOptions { timeoutMs?: number; /** A PBX may stand in the merchant's own network; an SMS company never does. */ allowPrivate?: boolean }

export async function callGateway(cfg: GatewayConfig, vars: Record<string, string>, opts: CallOptions = {}): Promise<GatewayAnswer> {
  let req: BuiltRequest;
  try {
    req = buildGatewayRequest(cfg, vars);
    (opts.allowPrivate ? checkDeviceHost : checkPublicHost)(req.url.hostname);
  } catch (e) {
    return { ok: false, note: clean(e instanceof Error ? e.message : "bad request", cfg), notReached: false };
  }
  return new Promise((resolve) => {
    let connected = false;
    const done = (a: GatewayAnswer) => resolve({ ...a, note: clean(a.note, cfg) });
    const r = (req.url.protocol === "https:" ? https : http).request(
      req.url,
      {
        method: req.method,
        headers: { ...req.headers, ...(req.body === null ? {} : { "content-length": String(Buffer.byteLength(req.body)) }) },
        lookup: opts.allowPrivate ? deviceLookup : publicLookup,
        agent: false,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      },
      (res) => {
        const parts: Buffer[] = [];
        let size = 0;
        res.on("data", (d: Buffer) => {
          if (size < 20_000) parts.push(d);
          size += d.length;
          if (size > 200_000) res.destroy();
        });
        const finish = () => {
          const text = Buffer.concat(parts).toString("utf8");
          const good = res.statusCode! >= 200 && res.statusCode! < 300;
          // {"error": 0} and {"error":0} are the same answer.
          const squeeze = (s: string) => s.replace(/\s+/g, "").toLowerCase();
          const ok = good && (!cfg.successText || squeeze(text).includes(squeeze(cfg.successText)));
          done({ ok, note: `HTTP ${res.statusCode}${text ? `: ${text}` : ""}`, notReached: false });
        };
        res.on("end", finish);
        res.on("close", () => !res.complete && finish());
        res.on("error", () => {});
      },
    );
    r.on("socket", (s) => s.once("connect", () => (connected = true)));
    r.on("error", (e: Error & { code?: string }) => {
      const timedOut = e.name === "AbortError" || e.name === "TimeoutError";
      const refused = e instanceof DeviceHostError;
      done({ ok: false, note: timedOut ? "no answer in time" : refused ? e.message : (e.code ?? e.message), notReached: !connected && !refused });
    });
    r.end(req.body ?? undefined);
  });
}

export const sealConfig = (cfg: GatewayConfig, key: Buffer) => encrypt(JSON.stringify(cfg), key);
export const openConfig = (blob: Buffer, key: Buffer) => JSON.parse(decrypt(blob, key).toString("utf8")) as GatewayConfig;

/** For the edit form: which fields there are, but no value that was typed in, and not the full address. */
export function describeConfig(cfg: GatewayConfig) {
  return {
    method: cfg.method,
    format: cfg.format,
    host: gatewayHost(cfg.url),
    successText: cfg.successText,
    hasBody: Boolean(cfg.body),
    fields: cfg.fields.map((f) => (hasPlaceholder(f.value) || f.value === "" ? { ...f, saved: false } : { in: f.in, key: f.key, value: "", saved: true })),
  };
}

/** The number in the two ways Bangladeshi companies ask for it, and the usual placeholders. */
export function sendVars(phone: string, extra: Record<string, string> = {}): Record<string, string> {
  const digits = phone.replace(/\D/g, "");
  const full = digits.startsWith("880") ? digits : `88${digits}`;
  return { number: full, number11: full.slice(2), ...extra };
}
