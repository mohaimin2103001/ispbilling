import { describe, expect, it } from "vitest";
import { GENESIS_HASH, Secret, chainHash, decrypt, encrypt, generateKey, hashPassword, newSessionToken, redact, unwrapKey, verifyChain, verifyPassword, wrapKey } from "./index.js";

describe("envelope encryption", () => {
  it("round-trips and uses a fresh IV each time", () => {
    const k = generateKey();
    const a = encrypt("pppoe-pass-123", k);
    const b = encrypt("pppoe-pass-123", k);
    expect(a.equals(b)).toBe(false);
    expect(decrypt(a, k).toString()).toBe("pppoe-pass-123");
  });
  it("detects tampering and wrong keys", () => {
    const k = generateKey();
    const blob = encrypt("x", k);
    blob[blob.length - 1] ^= 1;
    expect(() => decrypt(blob, k)).toThrow();
    expect(() => decrypt(encrypt("x", k), generateKey())).toThrow();
  });
  it("wraps tenant data keys with the master key", () => {
    const kek = generateKey();
    const dek = generateKey();
    expect(unwrapKey(wrapKey(dek, kek), kek).equals(dek)).toBe(true);
  });
});

describe("Secret", () => {
  it("never leaks through JSON, string or logging", () => {
    const s = new Secret("hunter2");
    expect(JSON.stringify({ s })).toBe('{"s":"[REDACTED]"}');
    expect(`${s}`).toBe("[REDACTED]");
    expect(s.reveal()).toBe("hunter2");
  });
  it("redact masks sensitive keys deeply", () => {
    expect(redact({ user: "a", nested: { password: "p", Authorization: "Bearer x" } })).toEqual({
      user: "a",
      nested: { password: "[REDACTED]", Authorization: "[REDACTED]" },
    });
  });
});

describe("passwords and sessions", () => {
  it("verifies correct and rejects wrong passwords", async () => {
    const h = await hashPassword("correct horse");
    expect(await verifyPassword("correct horse", h)).toBe(true);
    expect(await verifyPassword("wrong", h)).toBe(false);
    expect(await verifyPassword("x", "garbage")).toBe(false);
  });
  it("session token hash differs from token", () => {
    const { token, hash } = newSessionToken();
    expect(hash).not.toBe(token);
    expect(hash).toHaveLength(64);
  });
});

describe("webhook signatures", async () => {
  const { signWebhook, verifyWebhook } = await import("./index.js");
  const body = '{"trx":"A1","amount":800}';
  it("accepts a valid signature inside the window", () => {
    const sig = signWebhook("s3cret", 1_000_000, body);
    expect(verifyWebhook("s3cret", 1_000_000, body, sig, 1_000_100)).toBe(true);
  });
  it("rejects tampered body, wrong secret, stale timestamp, and junk signatures", () => {
    const sig = signWebhook("s3cret", 1_000_000, body);
    expect(verifyWebhook("s3cret", 1_000_000, body + " ", sig, 1_000_100)).toBe(false);
    expect(verifyWebhook("other", 1_000_000, body, sig, 1_000_100)).toBe(false);
    expect(verifyWebhook("s3cret", 1_000_000, body, sig, 1_000_000 + 301)).toBe(false);
    expect(verifyWebhook("s3cret", 1_000_000, body, "zz", 1_000_100)).toBe(false);
  });
});

describe("hash-chained activity log", () => {
  const build = () => {
    const bodies = [{ a: 1, who: "x" }, { a: 2, who: "y" }, { a: 3, who: "z" }];
    let prev = GENESIS_HASH;
    return bodies.map((body) => {
      const hash = chainHash(prev, body);
      const e = { prevHash: prev, hash, body };
      prev = hash;
      return e;
    });
  };
  it("verifies an intact chain regardless of key order", () => {
    expect(verifyChain(build())).toEqual({ ok: true });
    expect(chainHash("p", { a: 1, b: 2 })).toBe(chainHash("p", { b: 2, a: 1 }));
  });
  it("pinpoints tampering", () => {
    const c = build();
    c[1]!.body = { a: 999, who: "y" };
    expect(verifyChain(c)).toEqual({ ok: false, brokenAt: 1 });
  });
});
