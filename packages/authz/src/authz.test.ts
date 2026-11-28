import { describe, expect, it } from "vitest";
import { ROLE_PRESETS, can, clampLimit, clientQueryPolicy, effectivePermissions, validateGrant, type Principal } from "./index.js";

const principal = (role: keyof typeof ROLE_PRESETS): Principal => ({ granted: ROLE_PRESETS[role], entitlements: new Set() });

describe("authz", () => {
  it("only the merchant can restore backups", () => {
    expect(can(principal("merchant"), "backup.restore")).toBe(true);
    expect(can(principal("manager"), "backup.restore")).toBe(false);
  });
  it("child permissions are the intersection with the parent", () => {
    const parent = new Set(["clients.view", "billing.collect"] as const);
    const child = new Set(["clients.view", "billing.collect", "billing.discount"] as const);
    expect([...effectivePermissions(child, parent)].sort()).toEqual(["billing.collect", "clients.view"]);
  });
  it("cannot grant what you do not have, or non-delegable permissions", () => {
    const reseller = ROLE_PRESETS.reseller;
    expect(validateGrant(reseller, ["clients.view"])).toEqual({ ok: true });
    expect(validateGrant(reseller, ["billing.discount", "backup.restore"])).toEqual({
      ok: false,
      denied: ["billing.discount", "backup.restore"],
    });
  });
  it("clamps limits to parent and absolute max", () => {
    expect(clampLimit(5, 3, 5)).toBe(3);
    expect(clampLimit(9, 9, 5)).toBe(5);
  });
  it("List Access: no list permission means search-only with a minimum query", () => {
    const noList: Principal = { granted: new Set(["clients.view"]), entitlements: new Set() };
    expect(clientQueryPolicy(noList, undefined)).toEqual({ allowed: false, reason: "query_too_short" });
    expect(clientQueryPolicy(noList, "ra")).toEqual({ allowed: false, reason: "query_too_short" });
    expect(clientQueryPolicy(noList, "rahim")).toEqual({ allowed: true, mode: "search", limit: 10 });
    expect(clientQueryPolicy(principal("support"), undefined)).toMatchObject({ allowed: true, mode: "list" });
    expect(clientQueryPolicy({ granted: new Set(), entitlements: new Set() }, "rahim")).toEqual({ allowed: false, reason: "no_access" });
  });
});
