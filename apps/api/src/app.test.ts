import { generateKey } from "@isp/crypto";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.js";

// A sql stub that fails loudly if any guarded route reaches the database.
const sql = (() => {
  throw new Error("db must not be reached");
}) as never;

const app = createApp({ sql, kek: generateKey(), webOrigin: "http://localhost:3000", secureCookies: false });

describe("api guards (no database needed)", () => {
  it("rejects unauthenticated merchant routes with problem+json", async () => {
    const res = await app.request("/v1/merchant/clients");
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ title: "unauthenticated", status: 401 });
  });
  it("validates login input before touching the database", async () => {
    const res = await app.request("/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "not-an-email", password: "" }),
    });
    expect(res.status).toBe(400);
  });
  it("blocks cross-origin cookie mutations", async () => {
    const res = await app.request("/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ email: "a@b.co", password: "x" }),
    });
    expect(res.status).toBe(403);
  });
  it("sets security headers and a request id", async () => {
    const res = await app.request("/nope");
    expect(res.status).toBe(404);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-request-id")).toBeTruthy();
  });
});
