import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;

/* ───────── Envelope encryption (AES-256-GCM) ─────────
 * Per-tenant data key (DEK) is wrapped by the master key (KEK). Ciphertext layout:
 *   [1B key version][12B iv][16B tag][ciphertext]
 */
export const KEY_VERSION = 1;

export function generateKey(): Buffer {
  return randomBytes(32);
}

export function keyFromBase64(b64: string): Buffer {
  const k = Buffer.from(b64, "base64");
  if (k.length !== 32) throw new Error("key must be 32 bytes (base64)");
  return k;
}

export function encrypt(plaintext: string | Buffer, key: Buffer, version = KEY_VERSION): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([Buffer.from([version]), iv, c.getAuthTag(), ct]);
}

export function decrypt(blob: Buffer, key: Buffer): Buffer {
  if (blob.length < 29) throw new Error("ciphertext too short");
  const iv = blob.subarray(1, 13);
  const tag = blob.subarray(13, 29);
  const d = createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(blob.subarray(29)), d.final()]);
}

export const wrapKey = (dek: Buffer, kek: Buffer) => encrypt(dek, kek);
export const unwrapKey = (wrapped: Buffer, kek: Buffer) => decrypt(wrapped, kek);

/* ───────── Secret<T>: refuses to be serialized into logs, JSON or errors ───────── */
export class Secret<T = string> {
  readonly #v: T;
  constructor(v: T) {
    this.#v = v;
  }
  reveal(): T {
    return this.#v;
  }
  toJSON(): string {
    return "[REDACTED]";
  }
  toString(): string {
    return "[REDACTED]";
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "Secret([REDACTED])";
  }
}

/* ───────── Password hashing (scrypt; swap for argon2id when native deps are approved) ───────── */
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const dk = await scrypt(password, salt, 64, SCRYPT);
  return `scrypt$${salt.toString("base64")}$${dk.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltB64, hashB64] = stored.split("$");
  if (scheme !== "scrypt" || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, "base64");
  const dk = await scrypt(password, Buffer.from(saltB64, "base64"), expected.length, SCRYPT);
  return dk.length === expected.length && timingSafeEqual(dk, expected);
}

/* ───────── Opaque session tokens: DB stores only the SHA-256 ───────── */
export function newSessionToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: sha256Hex(token) };
}
export const sha256Hex = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

/* ───────── Tamper-evident activity log: hash(prev ‖ canonical(row)) ───────── */
export const GENESIS_HASH = "0".repeat(64);

function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(",")}}`;
}

export function chainHash(prevHash: string, entry: unknown): string {
  return sha256Hex(prevHash + canonical(entry));
}

export function verifyChain(entries: { hash: string; prevHash: string; body: unknown }[]): { ok: true } | { ok: false; brokenAt: number } {
  let prev = GENESIS_HASH;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.prevHash !== prev || chainHash(prev, e.body) !== e.hash) return { ok: false, brokenAt: i };
    prev = e.hash;
  }
  return { ok: true };
}

/* ───────── Webhook signatures: HMAC-SHA256 over "<timestamp>.<body>", 5-minute replay window ───────── */
import { createHmac } from "node:crypto";

export function signWebhook(secret: string, timestampSec: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestampSec}.${body}`).digest("hex");
}

export function verifyWebhook(
  secret: string,
  timestampSec: number,
  body: string,
  signatureHex: string,
  nowSec = Math.floor(Date.now() / 1000),
  toleranceSec = 300,
): boolean {
  if (!Number.isFinite(timestampSec) || Math.abs(nowSec - timestampSec) > toleranceSec) return false;
  const expected = Buffer.from(signWebhook(secret, timestampSec, body), "hex");
  let given: Buffer;
  try {
    given = Buffer.from(signatureHex, "hex");
  } catch {
    return false;
  }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Last-resort redaction for anything headed to logs. */
const SENSITIVE = /(pass(word)?|secret|token|authorization|api[_-]?key)/i;
export function redact<T>(v: T): T {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(redact) as T;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = SENSITIVE.test(k) ? "[REDACTED]" : redact(val);
  return out as T;
}

export * from "./totp.js";
