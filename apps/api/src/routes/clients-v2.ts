import { isResellerRole, type Permission } from "@isp/authz";
import { decrypt, encrypt } from "@isp/crypto";
import {
  allocateClientCode,
  appendActivity,
  collectPaymentV2,
  createProRataFirstInvoice,
  messageRoute,
  sendTemplated,
  enqueue,
  getEligiblePackagesForClient,
  moveClientItem,
  pushClientSecretLive,
  resolveDefaultBranchId,
  resolveHierarchyPath,
  resolveOwnerPromiseDays,
  syncClientFiberInventory,
  tenantTx,
  type Tx,
} from "@isp/db";
import { computeFixedDateRenewal, dhakaToday, normalizeBdPhone, normalizeMac, takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv, AuthUser } from "../context.js";
import {
  BULK_CSV_HEADERS,
  BULK_CSV_REJECTED_HEADERS,
  isUuidLike,
  normalizeBulkMobile,
  parseBulkDate,
  parseCsvMatrix,
  serializeCsvDocument,
} from "../lib/csv.js";
import { assertResellerMaySell, clientPlace } from "../lib/reseller.js";
import { assertClientInScope, getBranchScope, getResellerScopeIds, requirePermission, sanitizeForReseller } from "../middleware.js";
import { tenantDek } from "../secrets.js";

export const clientsV2 = new Hono<AppEnv>();

const TERMINATE_CAUSE_KEY: Record<string, string> = {
  "User-Request": "client_router_or_pppoe_disconnected",
  "Lost-Carrier": "fiber_or_cable_disconnected",
  "Lost-Service": "onu_power_or_link_lost",
  "Session-Timeout": "billing_or_session_timeout",
  "Admin-Reset": "admin_or_auto_expire_reset",
};

function assertValidBdPhone(raw: string): string {
  const n = normalizeBdPhone(raw);
  if (!n) {
    throw new HTTPException(400, {
      message: "Phone: invalid Bangladeshi mobile number (expected 01XXXXXXXXX or +8801XXXXXXXXX)",
    });
  }
  return n;
}

/**
 * Check duplicate PPPoE username for Step 1 of the 3-step wizard.
 */
clientsV2.get("/check-username", requirePermission("clients.create"), async (c) => {
  const user = c.get("user");
  const username = (c.req.query("username") ?? "").trim();
  if (!username) return c.json({ exists: false });

  const [existing] = await tenantTx(c.get("deps").sql, user, (tx) => tx<{
    id: string;
    code: string;
    name: string;
    pppoe_username: string;
  }[]>`
    SELECT id, code, name, pppoe_username
    FROM clients
    WHERE pppoe_username = ${username}
    LIMIT 1`);

  if (!existing) return c.json({ exists: false });
  return c.json({
    exists: true,
    existingClient: {
      id: existing.id,
      code: existing.code,
      name: existing.name,
      pppoeUsername: existing.pppoe_username,
    },
  });
});

/**
 * Full 3-Step Client Add Wizard submission (created atomically on Finish).
 */
clientsV2.post(
  "/full",
  requirePermission("clients.create"),
  zValidator("json", z.object({
    // Step 1 (6 required ★ + optional connectionType / routerId)
    pppoeUsername: z.string().trim().max(64).nullable().optional(),
    pppoePassword: z.string().max(128).nullable().optional(),
    name: z.string().trim().min(1).max(120),
    phone: z.string().trim().min(10).max(20),
    packageId: z.string().uuid(),
    expireDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    connectionType: z.enum(["pppoe", "mac"]).default("pppoe"),
    macAddress: z.string().max(32).nullable().optional(),
    staticIp: z.string().max(45).nullable().optional(),
    routerId: z.string().uuid().nullable().optional(),
    branchId: z.string().uuid().optional(),
    customClientId: z.string().trim().max(40).nullable().optional(),
    // Step 2 (all optional)
    popId: z.string().uuid().nullable().optional(),
    zoneId: z.string().uuid().nullable().optional(),
    areaId: z.string().uuid().nullable().optional(),
    subArea: z.string().max(120).nullable().optional(),
    address: z.string().max(300).nullable().optional(),
    division: z.string().max(80).nullable().optional(),
    district: z.string().max(80).nullable().optional(),
    thana: z.string().max(80).nullable().optional(),
    nidNumber: z.string().max(24).nullable().optional(),
    photoDataUrl: z.string().max(2_000_000).nullable().optional(),
    nidDocBase64: z.string().max(4_000_000).nullable().optional(),
    email: z.string().max(120).nullable().optional(),
    altPhone: z.string().max(20).nullable().optional(),
    latitude: z.number().min(-90).max(90).nullable().optional(),
    longitude: z.number().min(-180).max(180).nullable().optional(),
    googleMapsLink: z.string().max(300).nullable().optional(),
    // Step 3 (all optional)
    billDay: z.number().int().min(1).max(31).optional(),
    billingSystem: z.enum(["fixed_date", "date_to_date"]).default("fixed_date"),
    permanentDiscountTaka: z.number().nonnegative().default(0),
    connectionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), // must be given: BTRC asks for it
    connectionFeeTaka: z.number().nonnegative().default(0),
    clientType: z.enum(["regular", "vip", "free"]).default("regular"),
    resellerId: z.string().uuid().nullable().optional(),
    subResellerId: z.string().uuid().nullable().optional(),
    onuVendor: z.string().max(64).nullable().optional(),
    onuMac: z.string().max(32).nullable().optional(),
    homeRouterVendor: z.string().max(80).nullable().optional(),
    homeRouterRemoteIp: z.string().max(64).nullable().optional(),
    fiberMetersUsed: z.number().int().nonnegative().nullable().optional(),
    fiberItemTypeId: z.string().uuid().nullable().optional(),
    stockItems: z.array(z.object({ itemTypeId: z.string().uuid(), qty: z.number().positive().max(1e6) })).max(10).optional(),
    notes: z.string().max(500).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const normPhone = assertValidBdPhone(b.phone);
    const isMac = b.connectionType === "mac";
    const normMac = b.macAddress ? normalizeMac(b.macAddress) : null;
    if (isMac) {
      if (!normMac) {
        throw new HTTPException(400, { message: "Valid MAC address is required (e.g. AA:BB:CC:DD:EE:FF)" });
      }
    } else {
      if (!b.pppoeUsername || b.pppoeUsername.trim().length < 2) {
        throw new HTTPException(400, { message: "PPPoE username is required" });
      }
      if (!b.pppoePassword || b.pppoePassword.length < 1) {
        throw new HTTPException(400, { message: "PPPoE password is required" });
      }
    }
    const cleanPppoeUser = isMac ? null : b.pppoeUsername!.trim();
    const branchId = getBranchScope(user);
    const billDay = b.billDay ?? Number(b.expireDate.slice(8, 10));

    let lat: number | null = b.latitude ?? null;
    let lng: number | null = b.longitude ?? null;
    if ((lat === null || lng === null) && b.googleMapsLink) {
      const m = b.googleMapsLink.match(/(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/);
      if (m) {
        lat = lat ?? Number(m[1]);
        lng = lng ?? Number(m[2]);
      }
    }

    const created = await tenantTx(c.get("deps").sql, user, async (tx) => {
      let resellerId = user.role === "reseller" ? user.userId : (isResellerRole(user.role) ? null : (b.resellerId ?? null));
      let subResellerId = b.subResellerId ?? null;
      if (user.role === "sub_reseller" || user.role === "retailer") {
        const [meU] = await tx<{ parent_user_id: string | null }[]>`SELECT parent_user_id FROM users WHERE id = ${user.userId}`;
        resellerId = meU?.parent_user_id ?? user.userId;
        subResellerId = user.userId;
      } else if (user.role === "reseller") {
        if (b.subResellerId) {
          const [kid] = await tx<{ id: string }[]>`SELECT id FROM users WHERE id = ${b.subResellerId} AND parent_user_id = ${user.userId}`;
          if (!kid) throw new HTTPException(403, { message: "Forbidden: sub-reseller does not belong to you" });
        }
        resellerId = user.userId;
      }
      const approvalStatus = isResellerRole(user.role)
        ? (await (async () => {
            const [rp] = await tx<{ perm_clients: boolean }[]>`SELECT COALESCE(perm_clients, true) AS perm_clients FROM reseller_profiles WHERE user_id = ${user.userId}`;
            return rp?.perm_clients === false && !user.permissions.has("reseller.csv_import_direct") ? "pending" : "approved";
          })())
        : "approved";
      if (cleanPppoeUser) {
        const [dup] = await tx<{ id: string; code: string; name: string }[]>`
          SELECT id, code, name FROM clients WHERE lower(pppoe_username::text) = lower(${cleanPppoeUser}) AND deleted_at IS NULL LIMIT 1`;
        if (dup) {
          throw new HTTPException(409, { message: `pppoeUsername already belongs to ${dup.name} (${dup.code})` });
        }
      }
      if (isMac && normMac && b.routerId) {
        const [dupMac] = await tx<{ id: string; code: string; name: string }[]>`
          SELECT id, code, name FROM clients
          WHERE tenant_id = ${user.tenantId} AND router_id = ${b.routerId}
            AND lower(mac_address) = lower(${normMac}) AND is_mac_user = true AND deleted_at IS NULL
          LIMIT 1`;
        if (dupMac) {
          throw new HTTPException(409, { message: `MAC address already assigned on this MikroTik to ${dupMac.name} (${dupMac.code})` });
        }
      }

      const [pkg] = await tx<{ id: string; mikrotik_profile: string }[]>`
        SELECT id, mikrotik_profile FROM packages WHERE id = ${b.packageId}`;
      if (!pkg) throw new HTTPException(400, { message: "package not found" });
      await assertResellerMaySell(tx, user, { routerId: b.routerId ?? null, packageId: b.packageId });

      const code = await allocateClientCode(tx, user.tenantId, {
        pppoeUsername: cleanPppoeUser ?? normMac ?? "MAC",
        explicitCode: b.customClientId ?? null,
        resellerId,
        subResellerId,
      }).catch((err: Error) => {
        throw new HTTPException(409, { message: err.message });
      });
      const promiseDays = await resolveOwnerPromiseDays(tx, user.tenantId, resellerId, subResellerId);

      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      const nidEnc = b.nidNumber ? encrypt(b.nidNumber, dek) : null;
      const nidLast4 = b.nidNumber ? b.nidNumber.slice(-4) : null;
      const nidDocEnc = b.nidDocBase64 ? encrypt(b.nidDocBase64, dek) : null;

      const resolved = await resolveHierarchyPath(tx, user.tenantId, await clientPlace(tx, user, b)).catch((e: Error) => {
        throw new HTTPException(400, { message: e.message });
      });
      const finalBranchId = await resolveDefaultBranchId(tx, user.tenantId, {
        explicitBranchId: b.branchId ?? null,
        popBranchId: resolved.branchId,
        routerId: b.routerId ?? null,
        userBranchId: branchId,
      }).catch(() => {
        throw new HTTPException(400, { message: "Invalid branch" });
      });

      const initialStatus =
        b.clientType === "vip" || b.clientType === "free"
          ? "active"
          : b.expireDate < dhakaToday()
            ? "expired"
            : "active";
      const [cl] = await tx<{ id: string }[]>`
        INSERT INTO clients (
          tenant_id, branch_id, reseller_id, sub_reseller_id, router_id, pop_id, zone_id, area_id, sub_area,
          code, name, phone, alt_phone, email, address, division, district, thana, pppoe_username,
          package_id, bill_day, expires_on, grace_days, status, client_type, billing_system, creation_mode,
          is_mac_user, mac_address, discount_paisa, connection_date, connection_fee_paisa,
          latitude, longitude, google_maps_link,
          nid_enc, nid_last4, photo_data_url, nid_doc_enc, onu_vendor, onu_mac,
          home_router_vendor, home_router_remote_ip, fiber_meters_used, notes, approval_status
        )
        VALUES (
          ${user.tenantId}, ${finalBranchId}, ${resellerId}, ${subResellerId}, ${b.routerId ?? null},
          ${resolved.popId}, ${resolved.zoneId}, ${resolved.areaId}, ${b.subArea ?? null},
          ${code}, ${b.name}, ${normPhone}, ${b.altPhone ?? null}, ${b.email ?? null}, ${b.address ?? null},
          ${b.division ?? null}, ${b.district ?? null}, ${b.thana ?? null},
          ${cleanPppoeUser}, ${b.packageId}, ${billDay}, ${b.clientType === "vip" || b.clientType === "free" ? null : b.expireDate}, ${promiseDays},
          ${initialStatus}, ${b.clientType}, ${b.billingSystem}, 'full',
          ${isMac}, ${normMac}, ${takaToPaisa(b.permanentDiscountTaka)},
          ${b.connectionDate}::date, ${takaToPaisa(b.connectionFeeTaka)},
          ${lat}, ${lng}, ${b.googleMapsLink ?? null},
          ${nidEnc}, ${nidLast4}, ${b.photoDataUrl ?? null}, ${nidDocEnc},
          ${b.onuVendor ?? null}, ${b.onuMac ?? null},
          ${b.homeRouterVendor ?? null}, ${b.homeRouterRemoteIp ?? null},
          ${b.fiberMetersUsed ?? null}, ${b.notes ?? null}, ${approvalStatus}
        )
        RETURNING id`;

      if (!isMac && b.pppoePassword) {
        const enc = encrypt(b.pppoePassword, dek);
        await tx`
          INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc)
          VALUES (${cl!.id}, ${user.tenantId}, ${enc})`;
      }
      if (b.staticIp) {
        await tx`UPDATE clients SET static_ip = ${b.staticIp}::inet WHERE id = ${cl!.id}`;
      }

      // A reseller works with its own cable, so only the merchant's side takes from the merchant's stock.
      if (b.fiberMetersUsed && b.fiberMetersUsed > 0 && !isResellerRole(user.role)) {
        await syncClientFiberInventory(tx, user.tenantId, user.userId, cl!.id, 0, b.fiberMetersUsed, b.fiberItemTypeId);
      }
      if (b.stockItems?.length) {
        if (!user.permissions.has("inventory.manage")) throw new HTTPException(403, { message: "missing permission inventory.manage" });
        for (const s of b.stockItems) {
          await moveClientItem(tx, user.tenantId, user.userId, { clientId: cl!.id, itemTypeId: s.itemTypeId, qty: s.qty, reason: "issue", note: "New connection" });
        }
      }

      if (b.routerId) {
        await enqueue(tx, user.tenantId, "net.provision_secret", {
          clientId: cl!.id,
          pppoeUsername: b.pppoeUsername,
          profile: pkg.mikrotik_profile,
        });
      }

      let livePushed = false;
      if (b.routerId) {
        try {
          const res = await pushClientSecretLive(tx, user.tenantId, cl!.id, c.get("deps").kek);
          livePushed = res.pushed;
        } catch {
          // Router unreachable; outbox job already queued
        }
      }

      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "client.created_full",
        entity: "client",
        entityId: cl!.id,
        diff: { pppoeUsername: b.pppoeUsername, clientType: b.clientType, livePushed },
      });

      return {
        id: cl!.id,
        code,
        livePushed,
        ...(b.routerId && !livePushed ? { warning: "Client saved, but the router entry failed." } : {}),
      };
    });

    return c.json(created, 201);
  },
);

/**
 * Module 3: Add Customer (Less Info) — only 6 required fields:
 * PPPoE Username, PPPoE Password, Full Name, Phone, Package, Expire Date.
 * Immediately provisions MikroTik secret via outbox.
 */
clientsV2.post(
  "/less-info",
  requirePermission("clients.create"),
  zValidator("json", z.object({
    pppoeUsername: z.string().trim().max(64).nullable().optional(),
    pppoePassword: z.string().max(128).nullable().optional(),
    name: z.string().trim().min(1).max(120),
    phone: z.string().trim().min(10).max(20),
    packageId: z.string().uuid(),
    expireDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    connectionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), // BTRC asks for it, so nobody is added without it
    connectionType: z.enum(["pppoe", "mac"]).default("pppoe"),
    macAddress: z.string().trim().max(32).nullable().optional(),
    routerId: z.string().uuid().nullable().optional(),
    branchId: z.string().uuid().optional(),
    customClientId: z.string().trim().max(40).nullable().optional(),
    staticIp: z.string().optional(),
    clientType: z.enum(["regular", "free", "vip"]).default("regular"),
    billingSystem: z.enum(["fixed_date", "date_to_date"]).default("fixed_date"),
    proRataFirstBill: z.boolean().default(false),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const normPhone = assertValidBdPhone(b.phone);
    const isMac = b.connectionType === "mac";
    const normMac = b.macAddress ? normalizeMac(b.macAddress) : null;
    if (isMac) {
      if (!normMac) {
        throw new HTTPException(400, { message: "Valid MAC address is required (e.g. AA:BB:CC:DD:EE:FF)" });
      }
    } else {
      if (!b.pppoeUsername || b.pppoeUsername.trim().length < 2) {
        throw new HTTPException(400, { message: "PPPoE username is required" });
      }
      if (!b.pppoePassword || b.pppoePassword.length < 1) {
        throw new HTTPException(400, { message: "PPPoE password is required" });
      }
    }
    const cleanPppoeUser = isMac ? null : b.pppoeUsername!.trim();
    const branchId = getBranchScope(user);
    const billDay = Number(b.expireDate.slice(8, 10));

    const created = await tenantTx(c.get("deps").sql, user, async (tx) => {
      let resellerId = user.role === "reseller" ? user.userId : null;
      let subResellerId: string | null = null;
      if (user.role === "sub_reseller" || user.role === "retailer") {
        const [meU] = await tx<{ parent_user_id: string | null }[]>`SELECT parent_user_id FROM users WHERE id = ${user.userId}`;
        resellerId = meU?.parent_user_id ?? user.userId;
        subResellerId = user.userId;
      }
      const approvalStatus = isResellerRole(user.role)
        ? (await (async () => {
            const [rp] = await tx<{ perm_clients: boolean }[]>`SELECT COALESCE(perm_clients, true) AS perm_clients FROM reseller_profiles WHERE user_id = ${user.userId}`;
            return rp?.perm_clients === false && !user.permissions.has("reseller.csv_import_direct") ? "pending" : "approved";
          })())
        : "approved";
      const [pkg] = await tx<{ id: string; price_paisa: string; mikrotik_profile: string }[]>`
        SELECT id, price_paisa, mikrotik_profile FROM packages WHERE id = ${b.packageId}`;
      if (!pkg) throw new HTTPException(400, { message: "package not found" });
      await assertResellerMaySell(tx, user, { routerId: b.routerId ?? null, packageId: b.packageId });
      const place = await resolveHierarchyPath(tx, user.tenantId, await clientPlace(tx, user, {}));
      if (cleanPppoeUser) {
        const [dupPppoe] = await tx<{ id: string; name: string; code: string }[]>`
          SELECT id, name, code FROM clients WHERE lower(pppoe_username::text) = lower(${cleanPppoeUser}) AND deleted_at IS NULL LIMIT 1`;
        if (dupPppoe) {
          throw new HTTPException(409, { message: `pppoeUsername already belongs to ${dupPppoe.name} (${dupPppoe.code})` });
        }
      }
      if (isMac && normMac && b.routerId) {
        const [dupMac] = await tx<{ id: string; name: string; code: string }[]>`
          SELECT id, name, code FROM clients
          WHERE router_id = ${b.routerId}
            AND lower(mac_address) = lower(${normMac}) AND is_mac_user = true AND deleted_at IS NULL
          LIMIT 1`;
        if (dupMac) {
          throw new HTTPException(409, { message: `MAC address ${normMac} already belongs to ${dupMac.name} (${dupMac.code}) on this router` });
        }
      }

      const code = await allocateClientCode(tx, user.tenantId, {
        pppoeUsername: cleanPppoeUser ?? normMac ?? b.name,
        explicitCode: b.customClientId ?? null,
        resellerId,
        subResellerId,
      }).catch((err: Error) => {
        throw new HTTPException(409, { message: err.message });
      });
      const promiseDays = await resolveOwnerPromiseDays(tx, user.tenantId, resellerId, subResellerId);

      const finalBranchId = await resolveDefaultBranchId(tx, user.tenantId, {
        explicitBranchId: b.branchId ?? null,
        popBranchId: place.branchId,
        routerId: b.routerId ?? null,
        userBranchId: branchId,
      }).catch(() => {
        throw new HTTPException(400, { message: "Invalid branch" });
      });

      const initialStatus =
        b.clientType === "vip" || b.clientType === "free"
          ? "active"
          : b.expireDate < dhakaToday()
            ? "expired"
            : "active";
      const [cl] = await tx<{ id: string }[]>`
        INSERT INTO clients (
          tenant_id, branch_id, reseller_id, sub_reseller_id, router_id, static_ip, code, name, phone, pppoe_username,
          is_mac_user, mac_address, package_id, bill_day, expires_on, grace_days, status, client_type, billing_system, creation_mode, approval_status, connection_date
        )
        VALUES (
          ${user.tenantId}, ${finalBranchId}, ${resellerId}, ${subResellerId}, ${b.routerId ?? null}, ${b.staticIp ?? null}::inet,
          ${code}, ${b.name}, ${normPhone}, ${cleanPppoeUser}, ${isMac}, ${normMac}, ${b.packageId}, ${billDay}, ${b.clientType === "vip" || b.clientType === "free" ? null : b.expireDate}, ${promiseDays},
          ${initialStatus}, ${b.clientType}, ${b.billingSystem}, 'less_info', ${approvalStatus}, ${b.connectionDate}::date
        )
        RETURNING id`;

      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      if (!isMac && b.pppoePassword) {
        const enc = encrypt(b.pppoePassword, dek);
        await tx`
          INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc)
          VALUES (${cl!.id}, ${user.tenantId}, ${enc})`;
      }
      if (b.staticIp) {
        await tx`UPDATE clients SET static_ip = ${b.staticIp}::inet WHERE id = ${cl!.id}`;
      }

      if (b.proRataFirstBill && b.clientType !== "free") {
        await createProRataFirstInvoice(tx, user.tenantId, cl!.id, Number(pkg.price_paisa), dhakaToday(), billDay);
      }

      if (b.routerId) {
        await enqueue(tx, user.tenantId, "net.provision_secret", {
          clientId: cl!.id,
          pppoeUsername: b.pppoeUsername,
          profile: pkg.mikrotik_profile,
        });
      }

      let livePushed = false;
      if (b.routerId) {
        try {
          const res = await pushClientSecretLive(tx, user.tenantId, cl!.id, c.get("deps").kek);
          livePushed = res.pushed;
        } catch {
          // Router unreachable at creation time; outbox job already queued
        }
      }

      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "client.created_less_info",
        entity: "client",
        entityId: cl!.id,
        diff: { pppoeUsername: b.pppoeUsername, clientType: b.clientType, livePushed },
      });

      return {
        id: cl!.id,
        code,
        livePushed,
        ...(b.routerId && !livePushed ? { warning: "Client saved, but the router entry failed." } : {}),
      };
    }).catch((e: unknown) => {
      if (e && typeof e === "object" && "code" in e && e.code === "23505") {
        throw new HTTPException(409, { message: "pppoeUsername already exists" });
      }
      throw e;
    });

    return c.json(created, 201);
  },
);

/**
 * Module 3: Dense Client Profile with completeness indicator, Google Maps URL,
 * session state, ONU link, payment history, activity history, and prev/next navigation.
 */
clientsV2.get("/:id/profile", requirePermission("clients.view"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const branchScope = getBranchScope(user);
  const resellerScope = isResellerRole(user.role) ? user.userId : null;

  const data = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await assertClientInScope(tx, user, id);
    const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
    const [cl] = await tx<Record<string, unknown>[]>`
      SELECT c.id, c.code, c.name, c.phone, c.alt_phone AS "altPhone", c.email, c.address,
             c.division, c.district, c.thana, c.sub_area AS "subArea", c.pppoe_username AS "pppoeUsername",
             c.branch_id AS "branchId", br.name AS "branchName",
             c.pop_id AS "popId", pop.name AS "popName",
             c.zone_id AS "zoneId", z.name AS "zoneName",
             c.area_id AS "areaId", a.name AS "areaName",
             c.splitter_box_id AS "splitterBoxId", sb.name AS "splitterBoxName",
             c.reseller_id AS "resellerId", rs.name AS "resellerName",
             c.sub_reseller_id AS "subResellerId", sr.name AS "subResellerName",
             COALESCE(sr.name, rs.name, 'Merchant') AS "ownerName",
             CASE WHEN c.sub_reseller_id IS NOT NULL THEN 'sub_reseller' WHEN c.reseller_id IS NOT NULL THEN 'reseller' ELSE 'merchant' END AS "ownerType",
             c.status, c.client_type AS "clientType", c.billing_system AS "billingSystem",
             c.creation_mode AS "creationMode", c.bill_day AS "billDay",
             c.due_paisa AS "duePaisa", c.advance_paisa AS "advancePaisa",
             c.discount_paisa AS "discountPaisa", c.grace_days AS "graceDays", c.no_expire AS "noExpire",
             c.is_blocked AS "isBlocked", c.is_inactive AS "isInactive",
             c.is_mac_user AS "isMacUser", c.mac_address AS "macAddress",
             c.last_caller_id_mac AS "lastCallerIdMac", mac_vendor(c.last_caller_id_mac) AS "routerMacVendor",
             c.last_disconnect_reason AS "lastDisconnectReason",
             c.mac_bound AS "macBound", c.mac_bind_mode AS "macBindMode",
             (COALESCE(c.is_mac_user, false) AND c.router_id IS NULL) AS "isMacNoRouter",
             c.is_online AS "isOnline", c.last_seen_at AS "lastSeenAt", c.last_logout_at AS "lastLogoutAt",
             c.created_at AS "createdAt", c.last_terminate_cause AS "lastTerminateCause",
             c.approval_status AS "approvalStatus", c.rejection_reason AS "rejectionReason",
             c.photo_data_url AS "photoDataUrl",
             (c.nid_doc_enc IS NOT NULL) AS "hasNidDoc",
             c.nid_doc_enc AS "_nidDocEnc",
             c.nid_last4 AS "nidLast4",
             c.trade_license_doc_base64 AS "tradeLicenseDocBase64",
             (c.trade_license_doc_base64 IS NOT NULL) AS "hasNidBack",
             c.router_id AS "routerId",
             r.name AS "routerName",
             c.onu_vendor AS "onuVendor", c.onu_mac AS "onuMac",
             c.home_router_vendor AS "homeRouterVendor", c.home_router_remote_ip AS "homeRouterRemoteIp",
             c.fiber_meters_used AS "fiberMetersUsed", c.notes,
             to_char(c.connection_date, 'YYYY-MM-DD') AS "connectionDate",
             c.connection_fee_paisa AS "connectionFeePaisa",
             c.latitude, c.longitude, c.google_maps_link AS "googleMapsLink",
             to_char(c.expires_on, 'YYYY-MM-DD') AS "expiresOn",
             ((c.expires_on - (now() AT TIME ZONE 'Asia/Dhaka')::date)::int) AS "dayLeft",
             to_char(c.due_run_until, 'YYYY-MM-DD') AS "dueRunUntil",
             p.id AS "packageId", p.name AS "packageName", p.price_paisa AS "packagePricePaisa",
             p.real_speed_mbps AS "realSpeedMbps", p.display_speed_mbps AS "displaySpeedMbps"
      FROM clients c
      JOIN packages p ON p.id = c.package_id
      LEFT JOIN branches br ON br.id = c.branch_id
      LEFT JOIN pops pop ON pop.id = c.pop_id
      LEFT JOIN zones z ON z.id = c.zone_id
      LEFT JOIN areas a ON a.id = c.area_id
      LEFT JOIN splitter_boxes sb ON sb.id = c.splitter_box_id
      LEFT JOIN users rs ON rs.id = c.reseller_id
      LEFT JOIN users sr ON sr.id = c.sub_reseller_id
      LEFT JOIN routers r ON r.id = c.router_id
      WHERE c.id = ${id} AND c.deleted_at IS NULL`;
    if (!cl) throw new HTTPException(404, { message: "client not found" });

    let nidDocDataUrl: string | null = null;
    if (cl["_nidDocEnc"]) {
      try {
        const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
        nidDocDataUrl = decrypt(cl["_nidDocEnc"] as Buffer, dek).toString("utf8");
      } catch {}
    }
    if (user.role !== "merchant" && !user.permissions.has("clients.edit.nid")) {
      nidDocDataUrl = null;
      cl["nidLast4"] = null;
      cl["tradeLicenseDocBase64"] = null;
    }
    cl["mayOpenNid"] = user.role === "merchant" || user.permissions.has("clients.edit.nid");
    delete cl["_nidDocEnc"];
    cl["nidDocDataUrl"] = nidDocDataUrl;

    const ticketHistory = await tx`
      SELECT t.id, t.ticket_no AS "ticketNo", tp.name AS topic, t.subject, t.status,
             t.fiber_meters AS "fiberMeters", t.install_map_link AS "installMapLink",
             t.onu_mac AS "onuMac", t.home_router_vendor AS "homeRouterVendor",
             t.resolution_note AS "resolutionNote", t.created_at::text AS "createdAt"
      FROM tickets t
      JOIN ticket_topics tp ON tp.id = t.topic_id
      WHERE t.client_id = ${id} AND t.deleted_at IS NULL
      ORDER BY t.created_at DESC LIMIT 20`;

    const [onu] = await tx<{
      id: string;
      oltId: string;
      oltName: string | null;
      ponPort: string | null;
      onuIndex: number | null;
      macAddress: string | null;
      serialNumber: string | null;
      status: string;
      disabledOnOlt: boolean;
      rxPowerDbm: number | null;
      txPowerDbm: number | null;
      weakSignal: boolean;
    }[]>`
      SELECT o.id, o.olt_id AS "oltId", olt.name AS "oltName", o.pon_port AS "ponPort", o.onu_index AS "onuIndex",
             o.mac_address AS "macAddress", o.serial_number AS "serialNumber",
             COALESCE(NULLIF(o.vendor, 'Unknown'), mac_vendor(o.mac_address)) AS vendor,
             o.status, COALESCE(o.disabled_on_olt, false) AS "disabledOnOlt",
             o.rx_power_dbm AS "rxPowerDbm", o.tx_power_dbm AS "txPowerDbm",
             o.weak_signal AS "weakSignal"
      FROM olt_onus o
      LEFT JOIN olts olt ON olt.id = o.olt_id
      JOIN clients c ON c.id = ${id}
      -- Behind a switch the ONU is linked to one client, but each router seen there has its own.
      WHERE o.client_id = c.id OR upper(c.last_caller_id_mac) = ANY(o.cpe_macs)
      ORDER BY (upper(c.last_caller_id_mac) = ANY(o.cpe_macs)) DESC NULLS LAST, (o.status = 'online') DESC
      LIMIT 1`;

    const rechargedMonthRows = await tx<{ billing_month: string }[]>`
      SELECT DISTINCT billing_month
      FROM payments
      WHERE client_id = ${id} AND billing_month IS NOT NULL AND COALESCE(is_reversed, false) = false
      ORDER BY billing_month DESC LIMIT 12`;

    const payments = await tx<{
      id: string;
      amountPaisa: string;
      vatPercent: number | null;
      vatPaisa: string;
      method: string;
      channel: string;
      trxId: string | null;
      discountPaisa: string;
      receivedAt: string;
      receivedByName: string | null;
      receivedByRole: string | null;
      receivedByPanel: string | null;
    }[]>`
      SELECT p.id, p.amount_paisa AS "amountPaisa",
             p.vat_percent::float AS "vatPercent",
             COALESCE(p.vat_paisa, 0)::text AS "vatPaisa",
             p.method, p.channel, p.trx_id AS "trxId",
             p.discount_paisa AS "discountPaisa", p.received_at AS "receivedAt",
             COALESCE(p.received_by_name, u.name) AS "receivedByName",
             COALESCE(p.received_by_role, u.role) AS "receivedByRole",
             COALESCE(p.received_by_panel, CASE WHEN u.role IN ('reseller', 'sub_reseller') THEN 'reseller' ELSE 'merchant' END) AS "receivedByPanel"
      FROM payments p
      LEFT JOIN users u ON u.id = p.collector_id
      WHERE p.client_id = ${id}
      ORDER BY p.received_at DESC LIMIT 20`;

    const [usageRow] = await tx<{
      this_month_bytes: string;
      last_month_bytes: string;
      lifetime_bytes: string;
      tm_up: string;
      tm_down: string;
      lm_up: string;
      lm_down: string;
      life_up: string;
      life_down: string;
      tm_sessions: string;
      lm_sessions: string;
      life_sessions: string;
    }[]>`
      SELECT
        COALESCE(SUM(upload_bytes + download_bytes) FILTER (WHERE date_trunc('month', day) = date_trunc('month', current_date)), 0) AS this_month_bytes,
        COALESCE(SUM(upload_bytes + download_bytes) FILTER (WHERE date_trunc('month', day) = date_trunc('month', current_date - interval '1 month')), 0) AS last_month_bytes,
        COALESCE(SUM(upload_bytes + download_bytes), 0) AS lifetime_bytes,
        COALESCE(SUM(upload_bytes) FILTER (WHERE date_trunc('month', day) = date_trunc('month', current_date)), 0) AS tm_up,
        COALESCE(SUM(download_bytes) FILTER (WHERE date_trunc('month', day) = date_trunc('month', current_date)), 0) AS tm_down,
        COALESCE(SUM(upload_bytes) FILTER (WHERE date_trunc('month', day) = date_trunc('month', current_date - interval '1 month')), 0) AS lm_up,
        COALESCE(SUM(download_bytes) FILTER (WHERE date_trunc('month', day) = date_trunc('month', current_date - interval '1 month')), 0) AS lm_down,
        COALESCE(SUM(upload_bytes), 0) AS life_up,
        COALESCE(SUM(download_bytes), 0) AS life_down,
        COALESCE(SUM(session_count) FILTER (WHERE date_trunc('month', day) = date_trunc('month', current_date)), 0) AS tm_sessions,
        COALESCE(SUM(session_count) FILTER (WHERE date_trunc('month', day) = date_trunc('month', current_date - interval '1 month')), 0) AS lm_sessions,
        COALESCE(SUM(session_count), 0) AS life_sessions
      FROM bandwidth_daily_aggregates
      WHERE client_id = ${id}`;

    const [liveSess] = await tx<{ rxBps: string | null; txBps: string | null; assignedIp: string | null; startedAt: string; uploadBytes: string; downloadBytes: string }[]>`
      SELECT rx_bps::text AS "rxBps", tx_bps::text AS "txBps", host(assigned_ip) AS "assignedIp",
             started_at AS "startedAt", upload_bytes::text AS "uploadBytes", download_bytes::text AS "downloadBytes"
      FROM open_sessions WHERE client_id = ${id} ORDER BY last_seen_at DESC LIMIT 1`;

    const dailyUsage = (await tx<{ day: string; uploadBytes: string; downloadBytes: string }[]>`
      SELECT to_char(day, 'YYYY-MM-DD') AS day,
             COALESCE(upload_bytes, 0)::text AS "uploadBytes",
             COALESCE(download_bytes, 0)::text AS "downloadBytes"
      FROM bandwidth_daily_aggregates
      WHERE client_id = ${id}
      ORDER BY day DESC LIMIT 14`).reverse();

    const ledger = await tx<{
      id: string;
      kind: string;
      title: string;
      amountPaisa: string;
      direction: string;
      methodOrRef: string | null;
      ts: string;
    }[]>`
      SELECT ('inv:' || i.id::text) AS id, 'invoice' AS kind,
             ('Bill ' || to_char(i.period, 'YYYY-MM')) AS title,
             i.total_paisa::text AS "amountPaisa", 'debit' AS direction,
             COALESCE(i.invoice_no, i.status) AS "methodOrRef", i.created_at::text AS ts
      FROM invoices i WHERE i.client_id = ${id} AND i.status <> 'void'
      UNION ALL
      SELECT ('pay:' || p.id::text) AS id, 'payment' AS kind,
             COALESCE('Payment ' || p.billing_month, 'Payment') AS title,
             p.amount_paisa::text AS "amountPaisa", 'credit' AS direction,
             COALESCE(p.receipt_no, p.trx_id, p.method::text) AS "methodOrRef", p.received_at::text AS ts
      FROM payments p WHERE p.client_id = ${id} AND COALESCE(p.is_reversed, false) = false
      UNION ALL
      SELECT ('disc:' || d.id::text) AS id, 'discount' AS kind,
             ('Discount (' || d.discount_type || ')') AS title,
             d.amount_paisa::text AS "amountPaisa", 'credit' AS direction,
             d.reason AS "methodOrRef", d.created_at::text AS ts
      FROM client_discounts d WHERE d.client_id = ${id}
      ORDER BY ts DESC LIMIT 100`;

    const clientNotes = await tx<{
      id: string;
      noteType: string;
      body: string;
      createdByName: string | null;
      createdAt: string;
    }[]>`
      SELECT n.id, n.note_type AS "noteType", n.body, u.name AS "createdByName", n.created_at AS "createdAt"
      FROM client_notes n
      LEFT JOIN users u ON u.id = n.created_by
      WHERE n.client_id = ${id}
      ORDER BY n.created_at DESC
      LIMIT 50`;

    const [curInv] = await tx<{ due_paisa: string }[]>`
      SELECT COALESCE(due_paisa, 0) AS due_paisa FROM invoices
      WHERE client_id = ${id} AND date_trunc('month', period) = date_trunc('month', current_date)
        AND status IN ('open', 'partial')
      ORDER BY period DESC LIMIT 1`;

    const opticalHistory = onu?.id
      ? await tx<{ granularity: string; rxPowerDbm: number | null; txPowerDbm: number | null; recordedAt: string }[]>`
          SELECT granularity, rx_power_dbm AS "rxPowerDbm", tx_power_dbm AS "txPowerDbm", recorded_at AS "recordedAt"
          FROM olt_optical_history
          WHERE onu_id = ${onu.id}
          ORDER BY recorded_at ASC LIMIT 60`
      : [];

    const activities = await tx`
      SELECT id, seq, actor_id AS "actorId", action, diff, created_at AS "createdAt"
      FROM activity_log WHERE entity = 'client' AND entity_id = ${id}
      ORDER BY seq DESC LIMIT 25`;

    const [nav] = await tx<{ prev_id: string | null; next_id: string | null }[]>`
      SELECT
        (SELECT id FROM clients WHERE deleted_at IS NULL AND code < ${String(cl["code"])}
           AND (${branchScope}::uuid IS NULL OR branch_id = ${branchScope})
           AND (${ownerIds}::uuid[] IS NULL OR sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND reseller_id = ANY(${ownerIds}::uuid[]) AND sub_reseller_id IS NULL))
         ORDER BY code DESC LIMIT 1) AS prev_id,
        (SELECT id FROM clients WHERE deleted_at IS NULL AND code > ${String(cl["code"])}
           AND (${branchScope}::uuid IS NULL OR branch_id = ${branchScope})
           AND (${ownerIds}::uuid[] IS NULL OR sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND reseller_id = ANY(${ownerIds}::uuid[]) AND sub_reseller_id IS NULL))
         ORDER BY code ASC LIMIT 1) AS next_id`;

    const eligiblePackages = await getEligiblePackagesForClient(tx, user.tenantId, id);

    return {
      cl,
      onu: onu ?? null,
      rechargedMonths: rechargedMonthRows.map((m) => m.billing_month),
      eligiblePackages,
      opticalHistory,
      payments: payments.map((p) => ({
        id: p.id,
        amountPaisa: p.amountPaisa,
        vatPercent: p.vatPercent ?? 0,
        vatPaisa: p.vatPaisa ?? "0",
        method: p.method,
        channel: p.channel,
        trxId: p.trxId,
        discountPaisa: p.discountPaisa,
        receivedAt: p.receivedAt,
        receivedBy: p.receivedByName
          ? { name: p.receivedByName, role: p.receivedByRole, panel: p.receivedByPanel }
          : null,
      })),
      usage: {
        thisMonthBytes: Number(usageRow?.this_month_bytes ?? 0),
        lastMonthBytes: Number(usageRow?.last_month_bytes ?? 0),
        lifetimeBytes: Number(usageRow?.lifetime_bytes ?? 0),
        thisMonthUploadBytes: Number(usageRow?.tm_up ?? 0),
        thisMonthDownloadBytes: Number(usageRow?.tm_down ?? 0),
        lastMonthUploadBytes: Number(usageRow?.lm_up ?? 0),
        lastMonthDownloadBytes: Number(usageRow?.lm_down ?? 0),
        lifetimeUploadBytes: Number(usageRow?.life_up ?? 0),
        lifetimeDownloadBytes: Number(usageRow?.life_down ?? 0),
        thisMonthSessions: Number(usageRow?.tm_sessions ?? 0),
        lastMonthSessions: Number(usageRow?.lm_sessions ?? 0),
        lifetimeSessions: Number(usageRow?.life_sessions ?? 0),
        liveRxBps: liveSess?.rxBps != null ? Number(liveSess.rxBps) : null,
        liveTxBps: liveSess?.txBps != null ? Number(liveSess.txBps) : null,
        dailyUsage: dailyUsage.map((d) => ({
          day: d.day,
          uploadBytes: Number(d.uploadBytes || 0),
          downloadBytes: Number(d.downloadBytes || 0),
        })),
      },
      assignedIp: liveSess?.assignedIp ?? null,
      session: liveSess ? { startedAt: liveSess.startedAt, uploadBytes: Number(liveSess.uploadBytes), downloadBytes: Number(liveSess.downloadBytes) } : null,
      ledger: ledger.map((l) => ({ ...l, amountPaisa: Number(l.amountPaisa || 0) })),
      clientNotes,
      billPaisa: String(cl["clientType"]) === "free"
        ? 0
        : Math.max(0, Number(cl["packagePricePaisa"] ?? 0) - Number(cl["discountPaisa"] ?? 0)),
      activities,
      tickets: ticketHistory,
      nav: { prevId: nav?.prev_id ?? null, nextId: nav?.next_id ?? null },
    };
  });

  // Completeness indicator
  const missingFields: string[] = [];
  if (!data.cl["address"]) missingFields.push("address");
  if (!data.cl["popId"]) missingFields.push("popId");
  if (!data.cl["areaId"]) missingFields.push("areaId");
  if (data.cl["latitude"] == null || data.cl["longitude"] == null) missingFields.push("location");
  const completenessPercent = Math.round(((4 - missingFields.length) / 4) * 100);

  const lat = data.cl["latitude"] as number | null;
  const lng = data.cl["longitude"] as number | null;
  const googleMapsUrl =
    (data.cl["googleMapsLink"] as string | null) ??
    (lat != null && lng != null ? `https://www.google.com/maps?q=${lat},${lng}` : null);

  const isOnline = data.cl["isOnline"] === true;
  const terminateCause = (data.cl["lastTerminateCause"] as string | null) ?? null;
  const sessionState = isOnline
    ? { state: "online" as const, assignedIp: data.assignedIp, ...data.session, lastLogoutAt: data.cl["lastLogoutAt"] }
    : {
        state: data.cl["isOnline"] === null ? ("unknown" as const) : ("offline" as const),
        assignedIp: data.assignedIp,
        lastLogoutAt: data.cl["lastLogoutAt"],
        terminateCause,
        probableReasonKey: terminateCause ? (TERMINATE_CAUSE_KEY[terminateCause] ?? "unknown") : "unknown",
      };

  const rxDbm = data.onu?.rxPowerDbm != null ? Number(data.onu.rxPowerDbm) : null;
  const documents = {
    photo: Boolean(data.cl["photoDataUrl"]),
    nid: Boolean(data.cl["hasNidDoc"]),
    tradeLicense: Boolean(data.cl["hasNidBack"]),
  };
  const connectionPath = {
    routerName: (data.cl["routerName"] as string | null) ?? null,
    oltName: data.onu?.oltName ?? null,
    ponPort: data.onu?.ponPort ?? null,
    onuSerial: data.onu?.serialNumber ?? data.onu?.macAddress ?? null,
    rxPowerDbm: rxDbm,
    signalStatus: rxDbm === null ? "unknown" : rxDbm < -27 ? "weak" : "ok",
  };
  const money = {
    billPaisa: data.billPaisa,
    duePaisa: Number(data.cl["duePaisa"] ?? 0),
    advancePaisa: Number(data.cl["advancePaisa"] ?? 0),
  };

  return c.json({
    client: sanitizeForReseller(user, data.cl),
    completeness: { missingFields, completenessPercent },
    documents,
    connectionPath,
    usage: data.usage,
    clientNotes: data.clientNotes,
    money,
    googleMapsUrl,
    sessionState,
    onu: data.onu,
    opticalHistory: data.opticalHistory,
    eligiblePackages: data.eligiblePackages,
    payments: data.payments,
    rechargedMonths: data.rechargedMonths,
    tickets: data.tickets,
    ledger: data.ledger,
    activities: data.activities,
    navigation: data.nav,
  });
});

/** Module 3: Block / Unblock — ONLY Merchant can Block and re-activate a Blocked client. */
clientsV2.post("/:id/block", requirePermission("clients.block"), async (c) => {
  const user = c.get("user");
  if (user.role !== "merchant") throw new HTTPException(403, { message: "only merchant can block a client" });
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cl] = await tx<{ status: string }[]>`
      UPDATE clients
      SET is_blocked = true, blocked_at = now(), blocked_by = ${user.userId},
          status = 'blocked', version = version + 1
      WHERE id = ${id} AND deleted_at IS NULL
      RETURNING status`;
    if (!cl) throw new HTTPException(404, { message: "client not found" });
    await enqueue(tx, user.tenantId, "net.disable", { clientId: id, reason: "blocked" });
    try { await pushClientSecretLive(tx, user.tenantId, id, c.get("deps").kek, { clearActiveSession: true }); } catch { /* outbox fallback */ }
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.blocked", entity: "client", entityId: id });
  });
  return c.json({ ok: true, status: "blocked" });
});

clientsV2.post("/:id/unblock", requirePermission("clients.block"), async (c) => {
  const user = c.get("user");
  if (user.role !== "merchant") throw new HTTPException(403, { message: "only merchant can reactivate a blocked client" });
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cl] = await tx<{ is_inactive: boolean }[]>`
      UPDATE clients
      SET is_blocked = false, blocked_at = NULL, blocked_by = NULL,
          status = CASE WHEN is_inactive THEN 'inactive' ELSE 'active' END,
          version = version + 1
      WHERE id = ${id} AND deleted_at IS NULL
      RETURNING is_inactive`;
    if (!cl) throw new HTTPException(404, { message: "client not found" });
    if (!cl.is_inactive) {
      await enqueue(tx, user.tenantId, "net.enable", { clientId: id, reason: "unblocked" });
      try { await pushClientSecretLive(tx, user.tenantId, id, c.get("deps").kek); } catch { /* outbox fallback */ }
    }
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.unblocked", entity: "client", entityId: id });
  });
  return c.json({ ok: true });
});

/** Module 3: Inactive (separate from Block — never merged). */
clientsV2.post("/:id/inactive", requirePermission("clients.edit"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    await assertClientInScope(tx, user, id);
    const [cl] = await tx<{ is_blocked: boolean }[]>`
      SELECT is_blocked FROM clients WHERE id = ${id} AND deleted_at IS NULL FOR UPDATE`;
    if (!cl) throw new HTTPException(404, { message: "client not found" });
    await tx`
      UPDATE clients SET is_inactive = true, inactive_at = now(),
        status = CASE WHEN is_blocked THEN 'blocked' ELSE 'inactive' END,
        version = version + 1
      WHERE id = ${id}`;
    await enqueue(tx, user.tenantId, "net.disable", { clientId: id, reason: "inactive" });
    try { await pushClientSecretLive(tx, user.tenantId, id, c.get("deps").kek, { clearActiveSession: true }); } catch { /* outbox fallback */ }
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.made_inactive", entity: "client", entityId: id });
  });
  return c.json({ ok: true });
});

clientsV2.post("/:id/reactivate", requirePermission("clients.edit"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    await assertClientInScope(tx, user, id);
    const [cl] = await tx<{ is_blocked: boolean }[]>`
      SELECT is_blocked FROM clients WHERE id = ${id} AND deleted_at IS NULL FOR UPDATE`;
    if (!cl) throw new HTTPException(404, { message: "client not found" });
    if (cl.is_blocked) {
      throw new HTTPException(403, { message: "blocked client can only be reactivated by merchant unblock" });
    }
    await tx`
      UPDATE clients SET is_inactive = false, inactive_at = NULL, status = 'active', version = version + 1
      WHERE id = ${id}`;
    await enqueue(tx, user.tenantId, "net.enable", { clientId: id, reason: "reactivated" });
    try { await pushClientSecretLive(tx, user.tenantId, id, c.get("deps").kek); } catch { /* outbox fallback */ }
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.reactivated", entity: "client", entityId: id });
  });
  return c.json({ ok: true });
});

/** Module 3: PPPoE password change — encrypts + syncs to router immediately. */
clientsV2.post(
  "/:id/pppoe-password",
  requirePermission("clients.edit"),
  zValidator("json", z.object({ newPassword: z.string().min(4).max(128) })),
  async (c) => {
    const user = c.get("user");
    if (user.role !== "merchant" && !user.permissions.has("clients.edit.password")) {
      throw new HTTPException(403, { message: "Missing password edit permission (clients.edit.password)" });
    }
    const id = c.req.param("id");
    const { newPassword } = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await assertClientInScope(tx, user, id);
      const [cl] = await tx<{ pppoe_username: string }[]>`
        SELECT pppoe_username FROM clients WHERE id = ${id} AND deleted_at IS NULL`;
      if (!cl) throw new HTTPException(404, { message: "client not found" });
      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      const enc = encrypt(newPassword, dek);
      await tx`
        INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc)
        VALUES (${id}, ${user.tenantId}, ${enc})
        ON CONFLICT (client_id) DO UPDATE SET pppoe_password_enc = EXCLUDED.pppoe_password_enc`;
      await enqueue(tx, user.tenantId, "net.update_password", { clientId: id, pppoeUsername: cl.pppoe_username });
      try { await pushClientSecretLive(tx, user.tenantId, id, c.get("deps").kek, { clearActiveSession: true }); } catch { /* outbox fallback */ }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "client.pppoe_password_changed",
        entity: "client",
        entityId: id,
        diff: { passwordChanged: true },
      });
    });
    return c.json({ ok: true });
  },
);

clientsV2.post(
  "/:id/mac-bind",
  requirePermission("clients.mac_bind"),
  zValidator("json", z.object({
    bind: z.boolean(),
    macAddress: z.string().trim().max(32).optional(),
    mode: z.enum(["warn", "block"]).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
      await assertClientInScope(tx, user, id);
      const [cl] = await tx<{ id: string; mac_address: string | null; last_caller_id_mac: string | null; mac_bind_mode: string }[]>`
        SELECT id, mac_address, last_caller_id_mac, mac_bind_mode FROM clients WHERE id = ${id} AND deleted_at IS NULL`;
      if (!cl) throw new HTTPException(404, { message: "client not found" });
      const targetMac = b.bind ? normalizeMac(b.macAddress ?? cl.last_caller_id_mac ?? cl.mac_address) : cl.mac_address;
      if (b.bind && !targetMac) {
        throw new HTTPException(400, { message: "No caller-id / router MAC captured yet for this client" });
      }
      const nextMode = b.mode ?? (cl.mac_bind_mode === "block" ? "block" : "warn");
      await tx`
        UPDATE clients
        SET mac_bound = ${b.bind},
            mac_bind_mode = ${nextMode},
            mac_address = COALESCE(${targetMac}, mac_address),
            version = version + 1
        WHERE id = ${id}`;
      let pushStatus: "pushed" | "queued_unreachable" | "no_router" = "no_router";
      try {
        const pushRes = await pushClientSecretLive(tx, user.tenantId, id, c.get("deps").kek);
        pushStatus = pushRes.pushed ? "pushed" : (pushRes.reasonKey === "no_router_assigned" ? "no_router" : "queued_unreachable");
      } catch {
        pushStatus = "queued_unreachable";
        await enqueue(tx, user.tenantId, "net.recreate_secret", { clientId: id, reason: "mac_bind_retry" });
      }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: b.bind ? "client.mac_bound" : "client.mac_unbound",
        entity: "client",
        entityId: id,
        diff: { bind: b.bind, macAddress: targetMac, mode: nextMode, pushStatus },
      });
      return { ok: true, macBound: b.bind, macAddress: targetMac, macBindMode: nextMode, pushStatus };
    });
    return c.json(out);
  },
);

clientsV2.get("/:id/bandwidth", requirePermission("clients.view"), async (c) => {
  const id = c.req.param("id");
  return c.json({
    clientId: id,
    unit: "kbps",
    samples: [],
    noteKey: "live_router_telemetry_interface",
  });
});

clientsV2.get("/:id/subscriber-form", requirePermission("clients.view"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await assertClientInScope(tx, user, id);
    const [cl] = await tx`
      SELECT c.code, c.name, c.phone, c.alt_phone AS "altPhone", c.email, c.address,
             c.division, c.district, c.thana, c.pppoe_username AS "pppoeUsername",
             COALESCE(c.is_mac_user, false) AS "isMacUser", c.mac_address AS "macAddress",
             host(c.static_ip) AS "staticIp", c.nid_last4 AS "nidLast4",
             to_char(COALESCE(c.connection_date, c.created_at::date), 'YYYY-MM-DD') AS "connectionDate",
             pop.name AS "popName", z.name AS "zoneName", a.name AS "areaName",
             p.name AS "packageName", p.display_speed_mbps AS "displaySpeedMbps", p.price_paisa AS "pricePaisa",
             COALESCE(mp.company_name, 'AutoNovaQ ISP') AS "ispName"
      FROM clients c
      JOIN packages p ON p.id = c.package_id
      LEFT JOIN pops pop ON pop.id = c.pop_id
      LEFT JOIN zones z ON z.id = c.zone_id
      LEFT JOIN areas a ON a.id = c.area_id
      LEFT JOIN merchant_profiles mp ON mp.tenant_id = c.tenant_id
      WHERE c.id = ${id} AND c.deleted_at IS NULL`;
    if (!cl) throw new HTTPException(404, { message: "client not found" });
    return cl;
  });
  return c.json({ formType: "subscriber_form_v1", subscriber: row });
});

/** Module 3: Client views/filters (new, unauthorized, due-report, session-log, counts) + POP/Box filters. */
clientsV2.get("/views/:view", requirePermission("clients.list"), async (c) => {
  const user = c.get("user");
  const view = c.req.param("view");
  const branchScope = getBranchScope(user);
  const resellerScope = isResellerRole(user.role) ? user.userId : null;
  const popId = c.req.query("popId") ?? null;
  const boxId = c.req.query("boxId") ?? null;

  const data = await tenantTx(c.get("deps").sql, user, async (tx) => {
    if (view === "unauthorized") {
      return tx`
        SELECT id, router_id AS "routerId", pppoe_username AS "pppoeUsername",
               mac_address AS "macAddress", ip_address::text AS "ipAddress",
               detected_at AS "detectedAt", resolved
        FROM unauthorized_logins WHERE resolved = false ORDER BY detected_at DESC LIMIT 100`;
    }
    if (view === "counts") {
      const [cnt] = await tx`
        SELECT
          COUNT(*) FILTER (WHERE status = 'active' AND is_inactive = false) AS active,
          COUNT(*) FILTER (WHERE is_inactive = true) AS inactive,
          COUNT(*) FILTER (WHERE created_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Dhaka')) AS "newThisMonth"
        FROM clients
        WHERE deleted_at IS NULL
          AND (${branchScope}::uuid IS NULL OR branch_id = ${branchScope})
          AND (${resellerScope}::uuid IS NULL OR reseller_id = ${resellerScope})
          AND (${popId}::uuid IS NULL OR pop_id = ${popId})
          AND (${boxId}::uuid IS NULL OR splitter_box_id = ${boxId})`;
      return cnt;
    }
    if (view === "due-report") {
      return tx`
        SELECT id, code, name, phone, pppoe_username AS "pppoeUsername", due_paisa AS "duePaisa",
               status, to_char(expires_on, 'YYYY-MM-DD') AS "expiresOn"
        FROM clients
        WHERE deleted_at IS NULL AND client_type <> 'free' AND due_paisa > 0
          AND (${branchScope}::uuid IS NULL OR branch_id = ${branchScope})
          AND (${resellerScope}::uuid IS NULL OR reseller_id = ${resellerScope})
          AND (${popId}::uuid IS NULL OR pop_id = ${popId})
          AND (${boxId}::uuid IS NULL OR splitter_box_id = ${boxId})
        ORDER BY due_paisa DESC LIMIT 200`;
    }
    if (view === "session-log") {
      return tx`
        SELECT id, router_id AS "routerId", client_id AS "clientId", pppoe_username AS "pppoeUsername",
               assigned_ip::text AS "assignedIp", mac_address AS "macAddress",
               started_at AS "startedAt", ended_at AS "endedAt", terminate_cause AS "terminateCause"
        FROM ip_sessions ORDER BY started_at DESC LIMIT 200`;
    }
    // "new" or default
    return tx`
      SELECT id, code, name, phone, pppoe_username AS "pppoeUsername", status, created_at AS "createdAt"
      FROM clients
      WHERE deleted_at IS NULL
        AND (${branchScope}::uuid IS NULL OR branch_id = ${branchScope})
        AND (${resellerScope}::uuid IS NULL OR reseller_id = ${resellerScope})
        AND (${popId}::uuid IS NULL OR pop_id = ${popId})
        AND (${boxId}::uuid IS NULL OR splitter_box_id = ${boxId})
      ORDER BY created_at DESC LIMIT 100`;
  });

  return c.json({ view, items: Array.isArray(data) ? data.map((r) => sanitizeForReseller(user, r as Record<string, unknown>)) : data });
});

/** Module 3: Bulk import keyed on PPPoE Username. */
clientsV2.post(
  "/import",
  requirePermission("clients.create"),
  zValidator("json", z.object({
    items: z.array(z.object({
      pppoeUsername: z.string().trim().min(2).max(64),
      pppoePassword: z.string().min(1).max(128),
      name: z.string().trim().min(1).max(120),
      phone: z.string().trim().min(10).max(20),
      packageId: z.string().uuid(),
      billDay: z.number().int().min(1).max(31).default(1),
      clientType: z.enum(["regular", "free", "vip"]).default("regular"),
    })).min(1).max(500),
  })),
  async (c) => {
    const user = c.get("user");
    const { items } = c.req.valid("json");
    const branchId = getBranchScope(user);
    const resellerId = isResellerRole(user.role) ? user.userId : null;

    const result = await tenantTx(c.get("deps").sql, user, async (tx) => {
      for (const packageId of new Set(items.map((i) => i.packageId))) await assertResellerMaySell(tx, user, { routerId: null, packageId });
      const place = await resolveHierarchyPath(tx, user.tenantId, await clientPlace(tx, user, {}));
      const resolvedBranchId = await resolveDefaultBranchId(tx, user.tenantId, { popBranchId: place.branchId, userBranchId: branchId });
      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      let imported = 0;
      let skipped = 0;
      for (const item of items) {
        const code = await allocateClientCode(tx, user.tenantId, {
          pppoeUsername: item.pppoeUsername,
          resellerId,
        });
        const ins = await tx<{ id: string }[]>`
          INSERT INTO clients (
            tenant_id, branch_id, reseller_id, code, name, phone, pppoe_username,
            package_id, bill_day, client_type
          )
          VALUES (
            ${user.tenantId}, ${resolvedBranchId}, ${resellerId}, ${code}, ${item.name}, ${item.phone},
            ${item.pppoeUsername}, ${item.packageId}, ${item.billDay}, ${item.clientType}
          )
          ON CONFLICT (tenant_id, pppoe_username) DO NOTHING
          RETURNING id`;
        if (ins.length === 0) {
          skipped++;
          continue;
        }
        const enc = encrypt(item.pppoePassword, dek);
        await tx`
          INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc)
          VALUES (${ins[0]!.id}, ${user.tenantId}, ${enc})`;
        imported++;
      }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "clients.imported",
        entity: "client",
        diff: { imported, skipped },
      });
      return { imported, skipped };
    });

    return c.json(result, 201);
  },
);

/**
 * Part 3 — Lock / Unlock rule:
 * Merchant, Reseller and Sub-Reseller can Lock and Unlock their OWN clients.
 * An Employee can NEVER Lock/Unlock. No hierarchy block on Unlock.
 */
function assertCanLockUnlock(user: { role: string; permissions: ReadonlySet<string> }) {
  if (user.role === "merchant" || user.role === "reseller" || user.role === "sub_reseller") return;
  if (user.permissions.has("clients.lock")) return;
  throw new HTTPException(403, { message: "employees cannot lock or unlock clients" });
}

clientsV2.post("/:id/lock", requirePermission("clients.view"), async (c) => {
  const user = c.get("user");
  assertCanLockUnlock(user);
  const id = c.req.param("id");

  await tenantTx(c.get("deps").sql, user, async (tx) => {
    await assertClientInScope(tx, user, id);
    const [cl] = await tx<{ id: string }[]>`
      UPDATE clients
      SET is_blocked = true, blocked_at = now(), blocked_by = ${user.userId},
          status = 'blocked', version = version + 1
      WHERE id = ${id} AND deleted_at IS NULL
      RETURNING id`;
    if (!cl) throw new HTTPException(404, { message: "client not found" });
    await enqueue(tx, user.tenantId, "net.disable", { clientId: id, reason: "locked" });
    try { await pushClientSecretLive(tx, user.tenantId, id, c.get("deps").kek, { clearActiveSession: true }); } catch { /* outbox */ }
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.locked", entity: "client", entityId: id });
  });
  return c.json({ ok: true, status: "blocked" });
});

clientsV2.post("/:id/unlock", requirePermission("clients.view"), async (c) => {
  const user = c.get("user");
  assertCanLockUnlock(user);
  const id = c.req.param("id");

  await tenantTx(c.get("deps").sql, user, async (tx) => {
    await assertClientInScope(tx, user, id);
    const [cl] = await tx<{ is_inactive: boolean }[]>`
      UPDATE clients
      SET is_blocked = false, blocked_at = NULL, blocked_by = NULL,
          status = CASE WHEN is_inactive THEN 'inactive' ELSE 'active' END,
          version = version + 1
      WHERE id = ${id} AND deleted_at IS NULL
      RETURNING is_inactive`;
    if (!cl) throw new HTTPException(404, { message: "client not found" });
    if (!cl.is_inactive) {
      await enqueue(tx, user.tenantId, "net.enable", { clientId: id, reason: "unlocked" });
      try { await pushClientSecretLive(tx, user.tenantId, id, c.get("deps").kek); } catch { /* outbox */ }
    }
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "client.unlocked", entity: "client", entityId: id });
  });
  return c.json({ ok: true });
});

/**
 * Part 4.2 — Bulk Data (Excel) update matched by PPPoE Username.
 * Rows that match nobody are reported in `unmatched`, never silently dropped.
 */
clientsV2.post(
  "/bulk-data",
  requirePermission("clients.edit"),
  zValidator("json", z.object({
    rows: z.array(z.object({
      pppoeUsername: z.string().trim().min(1),
      pppoePassword: z.string().min(1).max(128).optional(),
      packageId: z.string().uuid().optional(),
      connectionType: z.enum(["pppoe", "mac"]).optional(),
      name: z.string().trim().min(1).max(120).optional(),
      phone: z.string().trim().min(6).max(30).optional(),
      address: z.string().max(300).optional(),
      billDay: z.number().int().min(1).max(31).optional(),
      expireDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      popId: z.string().uuid().optional(),
      zoneId: z.string().uuid().optional(),
      areaId: z.string().uuid().optional(),
    })).min(1).max(2000),
  })),
  async (c) => {
    const user = c.get("user");
    const { rows } = c.req.valid("json");
    const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      let updatedCount = 0;
      const unmatched: { pppoeUsername: string; reason: string }[] = [];
      for (const r of rows) {
        const [cl] = await tx<{ id: string }[]>`
          SELECT id FROM clients
          WHERE LOWER(pppoe_username::text) = LOWER(${r.pppoeUsername}) AND deleted_at IS NULL`;
        if (!cl) {
          unmatched.push({ pppoeUsername: r.pppoeUsername, reason: "pppoe_username_not_found" });
          continue;
        }
        try {
          await assertClientInScope(tx, user, cl.id);
        } catch {
          unmatched.push({ pppoeUsername: r.pppoeUsername, reason: "forbidden_other_owner" });
          continue;
        }
        if (r.packageId) {
          const [pkg] = await tx`SELECT id FROM packages WHERE id = ${r.packageId}`;
          if (!pkg) {
            unmatched.push({ pppoeUsername: r.pppoeUsername, reason: "package_id_not_found" });
            continue;
          }
        }
        const hasHierarchy = Boolean(r.popId || r.zoneId || r.areaId);
        let hPath: { branchId: string | null; popId: string | null; zoneId: string | null; areaId: string | null } | null = null;
        if (hasHierarchy) {
          try {
            hPath = await resolveHierarchyPath(tx, user.tenantId, {
              popId: r.popId ?? null,
              zoneId: r.zoneId ?? null,
              areaId: r.areaId ?? null,
            });
          } catch {
            unmatched.push({ pppoeUsername: r.pppoeUsername, reason: "invalid_hierarchy_path" });
            continue;
          }
        }
        const isMac = r.connectionType ? r.connectionType === "mac" : null;
        await tx`
          UPDATE clients
          SET name = COALESCE(${r.name ?? null}, name),
              phone = COALESCE(${r.phone ?? null}, phone),
              address = COALESCE(${r.address ?? null}, address),
              bill_day = COALESCE(${r.billDay ?? null}, bill_day),
              expires_on = COALESCE(${r.expireDate ?? null}::date, expires_on),
              package_id = COALESCE(${r.packageId ?? null}::uuid, package_id),
              is_mac_user = COALESCE(${isMac}, is_mac_user),
              branch_id = CASE WHEN ${hasHierarchy}::boolean THEN COALESCE(${hPath?.branchId ?? null}::uuid, branch_id) ELSE branch_id END,
              pop_id = CASE WHEN ${hasHierarchy}::boolean THEN ${hPath?.popId ?? null}::uuid ELSE pop_id END,
              zone_id = CASE WHEN ${hasHierarchy}::boolean THEN ${hPath?.zoneId ?? null}::uuid ELSE zone_id END,
              area_id = CASE WHEN ${hasHierarchy}::boolean THEN ${hPath?.areaId ?? null}::uuid ELSE area_id END,
              version = version + 1
          WHERE id = ${cl.id}`;
        if (r.pppoePassword) {
          const enc = encrypt(r.pppoePassword, dek);
          await tx`
            INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc)
            VALUES (${cl.id}, ${user.tenantId}, ${enc})
            ON CONFLICT (client_id) DO UPDATE SET pppoe_password_enc = EXCLUDED.pppoe_password_enc`;
        }
        updatedCount++;
      }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "clients.bulk_data_update",
        entity: "client",
        diff: { total: rows.length, updatedCount, unmatchedCount: unmatched.length },
      });
      return { updatedCount, unmatched };
    });
    return c.json(res);
  },
);

/**
 * Part 3 — Bulk Actions: preview -> confirm -> run -> summary report + Activity Log.
 */
const BulkActionEnum = z.enum([
  "connection_date",
  "expire_update",
  "bill_date_change",
  "bulk_recharge",
  "package_change",
  "zone_transfer",
  "pop_transfer",
  "area_transfer",
  "box_assign",
  "reseller_assign",
  "line_enable",
  "line_disable",
  "make_inactive",
  "mikrotik_resync",
  "sms",
  "export_csv",
  "trash",
]);
type BulkAction = z.infer<typeof BulkActionEnum>;

/** What the same action needs on one client: doing it to many must not need less. */
const BULK_NEEDS: Partial<Record<BulkAction, Permission>> = {
  bulk_recharge: "billing.collect",
  package_change: "clients.edit.package_fee",
  zone_transfer: "clients.edit.zone",
  pop_transfer: "clients.edit.zone",
  area_transfer: "clients.edit.zone",
  box_assign: "clients.edit.zone",
  reseller_assign: "resellers.manage",
  mikrotik_resync: "mikrotik.sync",
  sms: "sms.send",
  trash: "clients.delete",
};
function assertBulkAllowed(user: { role: string; permissions: ReadonlySet<string> }, action: BulkAction) {
  const need = BULK_NEEDS[action];
  if (need && user.role !== "merchant" && !user.permissions.has(need)) {
    throw new HTTPException(403, { message: `missing permission ${need}` });
  }
}
const BULK_MAX = 10_000; // the most rows a list shows at once

clientsV2.post(
  "/bulk/preview",
  requirePermission("clients.edit"),
  zValidator("json", z.object({
    action: BulkActionEnum,
    clientIds: z.array(z.string().uuid()).min(1).max(BULK_MAX),
  })),
  async (c) => {
    const user = c.get("user");
    const { action, clientIds } = c.req.valid("json");
    assertBulkAllowed(user, action);
    const preview = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const branchScope = getBranchScope(user);
      const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
      const cls = await tx<{ id: string; price_paisa: string; discount_paisa: string }[]>`
        SELECT c.id, p.price_paisa, c.discount_paisa
        FROM clients c
        JOIN packages p ON p.id = c.package_id
        WHERE c.id = ANY(${clientIds}::uuid[]) AND c.deleted_at IS NULL
          AND (${branchScope}::uuid IS NULL OR c.branch_id = ${branchScope})
          AND (${ownerIds}::uuid[] IS NULL OR c.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND c.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND c.reseller_id = ANY(${ownerIds}::uuid[]) AND c.sub_reseller_id IS NULL))`;
      const grandTotalPaisa =
        action === "bulk_recharge"
          ? cls.reduce((sum, r) => sum + Math.max(0, Number(r.price_paisa) - Number(r.discount_paisa)), 0)
          : 0;
      const [wallet] = await tx<{ balance_paisa: string }[]>`
        SELECT balance_paisa FROM sms_wallets WHERE tenant_id = ${user.tenantId}`;
      const { ratePaisa: smsUnitPaisa } = await messageRoute(tx, user.tenantId, "sms");
      return {
        action,
        totalSelected: cls.length,
        grandTotalPaisa,
        estimatedSmsCostPaisa: action === "sms" ? cls.length * smsUnitPaisa : 0,
        smsWalletBalancePaisa: Number(wallet?.balance_paisa ?? 0),
      };
    });
    return c.json(preview);
  },
);

clientsV2.post(
  "/bulk/run",
  requirePermission("clients.edit"),
  zValidator("json", z.object({
    action: BulkActionEnum,
    clientIds: z.array(z.string().uuid()).min(1).max(BULK_MAX),
    expireDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    connectionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    billDay: z.number().int().min(1).max(31).optional(),
    packageId: z.string().uuid().optional(),
    zoneId: z.string().uuid().optional(),
    popId: z.string().uuid().optional(),
    areaId: z.string().uuid().optional(),
    boxId: z.string().uuid().optional(),
    resellerId: z.string().uuid().nullable().optional(),
    templateCode: z.string().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    assertBulkAllowed(user, b.action);
    const newValue: Partial<Record<BulkAction, unknown>> = {
      connection_date: b.connectionDate, expire_update: b.expireDate, bill_date_change: b.billDay, package_change: b.packageId,
      zone_transfer: b.zoneId, pop_transfer: b.popId, area_transfer: b.areaId, box_assign: b.boxId,
    };
    if (b.action in newValue && newValue[b.action] === undefined) throw new HTTPException(400, { message: "Choose the new value first" });
    const today = dhakaToday();

    const summary = await tenantTx(c.get("deps").sql, user, async (tx) => {
      let succeededCount = 0;
      const failures: { clientId: string; reason: string }[] = [];
      const [job] = await tx<{ id: string }[]>`
        INSERT INTO bulk_jobs (tenant_id, actor_id, action, total_count, status)
        VALUES (${user.tenantId}, ${user.userId}, ${b.action}, ${b.clientIds.length}, 'running')
        RETURNING id`;

      for (const cid of b.clientIds) {
        try {
          await assertClientInScope(tx, user, cid);
          const [cl] = await tx<{
            id: string;
            is_blocked: boolean;
            price_paisa: string;
            discount_paisa: string;
          }[]>`
            SELECT c.id, c.is_blocked, p.price_paisa, c.discount_paisa
            FROM clients c
            JOIN packages p ON p.id = c.package_id
            WHERE c.id = ${cid} AND c.deleted_at IS NULL`;
          if (!cl) {
            failures.push({ clientId: cid, reason: "client_not_found" });
            continue;
          }
          if (cl.is_blocked && (b.action === "line_enable" || b.action === "line_disable")) {
            failures.push({ clientId: cid, reason: "locked_client_skipped" });
            continue;
          }

          if (b.action === "connection_date" && b.connectionDate) {
            await tx`UPDATE clients SET connection_date = ${b.connectionDate}::date, version = version + 1 WHERE id = ${cid}`;
          } else if (b.action === "expire_update" && b.expireDate) {
            await tx`UPDATE clients SET expires_on = ${b.expireDate}::date, version = version + 1 WHERE id = ${cid}`;
          } else if (b.action === "bill_date_change" && b.billDay) {
            await tx`UPDATE clients SET bill_day = ${b.billDay}, version = version + 1 WHERE id = ${cid}`;
          } else if (b.action === "bulk_recharge") {
            const payable = Math.max(0, Number(cl.price_paisa) - Number(cl.discount_paisa));
            if (payable > 0) {
              await collectPaymentV2(tx, {
                tenantId: user.tenantId,
                clientId: cid,
                amountPaisa: payable,
                method: "cash",
                channel: "manual",
                collectorId: user.userId,
                idempotencyKey: `bulk:${job!.id}:${cid}`,
                paymentDate: today,
              });
            }
          } else if (b.action === "package_change" && b.packageId) {
            const eligible = await getEligiblePackagesForClient(tx, user.tenantId, cid);
            if (!eligible.some((p) => p.id === b.packageId)) {
              failures.push({ clientId: cid, reason: "package_not_available_on_client_mikrotik_or_owner" });
              continue;
            }
            await tx`UPDATE clients SET package_id = ${b.packageId}, version = version + 1 WHERE id = ${cid}`;
          } else if (b.action === "zone_transfer" && b.zoneId) {
            const h = await resolveHierarchyPath(tx, user.tenantId, { zoneId: b.zoneId });
            await tx`
              UPDATE clients
              SET zone_id = ${h.zoneId}, pop_id = ${h.popId}, branch_id = COALESCE(${h.branchId}, branch_id),
                  area_id = NULL, version = version + 1
              WHERE id = ${cid}`;
          } else if (b.action === "pop_transfer" && b.popId) {
            const h = await resolveHierarchyPath(tx, user.tenantId, { popId: b.popId });
            await tx`
              UPDATE clients
              SET pop_id = ${h.popId}, branch_id = COALESCE(${h.branchId}, branch_id),
                  zone_id = NULL, area_id = NULL, version = version + 1
              WHERE id = ${cid}`;
          } else if (b.action === "area_transfer" && b.areaId) {
            const h = await resolveHierarchyPath(tx, user.tenantId, { areaId: b.areaId });
            await tx`
              UPDATE clients
              SET area_id = ${h.areaId}, zone_id = ${h.zoneId}, pop_id = ${h.popId},
                  branch_id = COALESCE(${h.branchId}, branch_id), version = version + 1
              WHERE id = ${cid}`;
          } else if (b.action === "box_assign" && b.boxId) {
            await tx`UPDATE clients SET splitter_box_id = ${b.boxId}, version = version + 1 WHERE id = ${cid}`;
          } else if (b.action === "reseller_assign") {
            await tx`UPDATE clients SET reseller_id = ${b.resellerId ?? null}, version = version + 1 WHERE id = ${cid}`;
          } else if (b.action === "line_disable") {
            await tx`UPDATE clients SET status = 'expired', version = version + 1 WHERE id = ${cid}`;
            await enqueue(tx, user.tenantId, "net.disable", { clientId: cid, reason: "bulk_disable" });
          } else if (b.action === "line_enable") {
            await tx`UPDATE clients SET status = 'active', version = version + 1 WHERE id = ${cid}`;
            await enqueue(tx, user.tenantId, "net.enable", { clientId: cid, reason: "bulk_enable" });
          } else if (b.action === "make_inactive") {
            await tx`
              UPDATE clients SET is_inactive = true, inactive_at = now(),
                status = CASE WHEN is_blocked THEN 'blocked' ELSE 'inactive' END, version = version + 1
              WHERE id = ${cid}`;
            await enqueue(tx, user.tenantId, "net.disable", { clientId: cid, reason: "inactive" });
          } else if (b.action === "mikrotik_resync") {
            await pushClientSecretLive(tx, user.tenantId, cid, c.get("deps").kek);
          } else if (b.action === "sms") {
            await sendTemplated(tx, user.tenantId, b.templateCode ?? "bill_reminder", cid, {}, user.userId);
          } else if (b.action === "trash") {
            await tx`UPDATE clients SET deleted_at = now(), version = version + 1 WHERE id = ${cid}`;
            await enqueue(tx, user.tenantId, "net.disable", { clientId: cid, reason: "trashed" });
          }
          succeededCount++;
        } catch (e) {
          failures.push({ clientId: cid, reason: e instanceof Error ? e.message : "failed" });
        }
      }

      await tx`
        UPDATE bulk_jobs
        SET processed_count = ${b.clientIds.length},
            succeeded_count = ${succeededCount},
            failed_count = ${failures.length},
            status = 'done',
            failures = ${tx.json(failures as unknown as never)},
            finished_at = now()
        WHERE id = ${job!.id}`;

      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: `clients.bulk_${b.action}`,
        entity: "client",
        diff: { jobId: job!.id, total: b.clientIds.length, succeededCount, failedCount: failures.length },
      });
      const who = new Map((await tx<{ id: string; code: string; name: string }[]>`
        SELECT id, code, name FROM clients WHERE id = ANY(${failures.map((f) => f.clientId)}::uuid[])`).map((x) => [x.id, x]));

      return {
        jobId: job!.id,
        action: b.action,
        totalCount: b.clientIds.length,
        succeededCount,
        failedCount: failures.length,
        failures: failures.map((f) => ({ ...f, code: who.get(f.clientId)?.code, name: who.get(f.clientId)?.name })),
      };
    });

    return c.json(summary);
  },
);

clientsV2.get("/bulk/jobs/:jobId", requirePermission("clients.view"), async (c) => {
  const jobId = c.req.param("jobId");
  const [job] = await tenantTx(c.get("deps").sql, c.get("user"), (tx) => tx`
    SELECT id, action, total_count AS "totalCount", processed_count AS "processedCount",
           succeeded_count AS "succeededCount", failed_count AS "failedCount",
           status, failures, created_at AS "createdAt", finished_at AS "finishedAt"
    FROM bulk_jobs WHERE id = ${jobId}`);
  if (!job) throw new HTTPException(404, { message: "bulk job not found" });
  return c.json(job);
});

clientsV2.post(
  "/:id/transfer",
  requirePermission("clients.edit"),
  zValidator("json", z.object({
    resellerId: z.string().uuid().nullable().optional(),
    subResellerId: z.string().uuid().nullable().optional(),
    popId: z.string().uuid().nullable().optional(),
    zoneId: z.string().uuid().nullable().optional(),
    areaId: z.string().uuid().nullable().optional(),
    reason: z.string().max(250).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    if (b.resellerId === undefined && b.subResellerId === undefined && b.popId === undefined && b.zoneId === undefined && b.areaId === undefined) {
      throw new HTTPException(400, { message: "Owner or hierarchy field is required" });
    }
    const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
      await assertClientInScope(tx, user, id);
      const [prev] = await tx<{
        reseller_id: string | null;
        sub_reseller_id: string | null;
        pop_id: string | null;
        zone_id: string | null;
        area_id: string | null;
        branch_id: string | null;
        due_paisa: string;
        advance_paisa: string;
        is_blocked: boolean;
        is_inactive: boolean;
      }[]>`
        SELECT reseller_id, sub_reseller_id, pop_id, zone_id, area_id, branch_id,
               due_paisa, advance_paisa, is_blocked, is_inactive
        FROM clients WHERE id = ${id} AND deleted_at IS NULL FOR UPDATE`;
      if (!prev) throw new HTTPException(404, { message: "client not found" });
      if (prev.is_blocked || prev.is_inactive) {
        throw new HTTPException(409, { message: "Cannot transfer a blocked or inactive client" });
      }

      if (isResellerRole(user.role) && (b.resellerId !== undefined || b.subResellerId !== undefined)) {
        const [mine] = await tx<{ may: boolean; own_sub: boolean }[]>`
          SELECT COALESCE((SELECT perm_client_transfer FROM reseller_profiles WHERE user_id = ${user.userId}), false) AS may,
                 (${b.subResellerId ?? null}::uuid IS NULL
                  OR EXISTS (SELECT 1 FROM users WHERE id = ${b.subResellerId ?? null} AND parent_user_id = ${user.userId})) AS own_sub`;
        if (!mine!.may || !mine!.own_sub || (b.resellerId !== undefined && b.resellerId !== prev.reseller_id)) {
          throw new HTTPException(403, { message: "Forbidden: this client cannot be moved there" });
        }
      }

      let nextReseller = b.resellerId !== undefined ? b.resellerId : prev.reseller_id;
      let nextSubReseller = b.subResellerId !== undefined ? b.subResellerId : prev.sub_reseller_id;
      if (nextReseller) {
        const [rsRow] = await tx<{ active: boolean }[]>`
          SELECT active FROM users WHERE id = ${nextReseller} AND tenant_id = ${user.tenantId}`;
        if (!rsRow || !rsRow.active) {
          throw new HTTPException(400, { message: "Target reseller not found or inactive" });
        }
      }
      if (b.subResellerId) {
        const [sr] = await tx<{ parent_user_id: string | null; active: boolean }[]>`
          SELECT parent_user_id, active FROM users WHERE id = ${b.subResellerId} AND tenant_id = ${user.tenantId}`;
        if (!sr || !sr.active) {
          throw new HTTPException(400, { message: "Target sub-reseller not found or inactive" });
        }
        if (sr.parent_user_id) nextReseller = sr.parent_user_id;
      } else if (b.resellerId === null) {
        nextSubReseller = null;
      }
      const hierarchyTouched = b.popId !== undefined || b.zoneId !== undefined || b.areaId !== undefined;
      const resolved = hierarchyTouched
        ? await resolveHierarchyPath(tx, user.tenantId, {
            popId: b.popId ?? null,
            zoneId: b.zoneId ?? null,
            areaId: b.areaId ?? null,
          }).catch((e: Error) => {
            throw new HTTPException(400, { message: e.message });
          })
        : { branchId: prev.branch_id, popId: prev.pop_id, zoneId: prev.zone_id, areaId: prev.area_id };

      // Part 5.1 (6.4): Both Due and Advance travel with the client untouched
      await tx`
        UPDATE clients
        SET reseller_id = ${nextReseller},
            sub_reseller_id = ${nextSubReseller},
            branch_id = COALESCE(${resolved.branchId}, branch_id),
            pop_id = ${resolved.popId},
            zone_id = ${resolved.zoneId},
            area_id = ${resolved.areaId},
            version = version + 1
        WHERE id = ${id}`;

      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "client.transferred",
        entity: "client",
        entityId: id,
        diff: {
          fromResellerId: prev.reseller_id,
          toResellerId: nextReseller,
          fromSubResellerId: prev.sub_reseller_id,
          toSubResellerId: nextSubReseller,
          dueCarriedPaisa: Number(prev.due_paisa),
          advanceCarriedPaisa: Number(prev.advance_paisa),
          reason: b.reason ?? null,
        },
      });
      return {
        ok: true,
        resellerId: nextReseller,
        subResellerId: nextSubReseller,
        popId: resolved.popId,
        zoneId: resolved.zoneId,
        areaId: resolved.areaId,
        dueCarriedPaisa: Number(prev.due_paisa),
        advanceCarriedPaisa: Number(prev.advance_paisa),
      };
    });
    return c.json(out);
  },
);

clientsV2.post(
  "/:id/notes",
  requirePermission("clients.edit"),
  zValidator("json", z.object({
    noteType: z.enum(["payment_date", "onu_recovery", "complain", "feedback", "information", "others"]),
    body: z.string().trim().min(1).max(1000),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
      await assertClientInScope(tx, user, id);
      const [ins] = await tx`
        INSERT INTO client_notes (tenant_id, client_id, note_type, body, created_by)
        VALUES (${user.tenantId}, ${id}, ${b.noteType}, ${b.body}, ${user.userId})
        RETURNING id, note_type AS "noteType", body, created_at AS "createdAt"`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "client.note_added",
        entity: "client",
        entityId: id,
        diff: { noteType: b.noteType },
      });
      return ins;
    });
    return c.json(row, 201);
  },
);

clientsV2.post(
  "/:id/documents",
  requirePermission("clients.edit"),
  zValidator("json", z.object({
    docType: z.enum(["photo", "nid", "nid_front", "nid_back", "trade_license"]),
    dataUrl: z.string().min(10).max(4_000_000),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await assertClientInScope(tx, user, id);
      if ((b.docType === "nid" || b.docType === "nid_front" || b.docType === "nid_back") && user.role !== "merchant" && !user.permissions.has("clients.edit.nid")) {
        throw new HTTPException(403, { message: "Missing NID edit permission (clients.edit.nid)" });
      }
      if (b.docType === "photo") {
        await tx`UPDATE clients SET photo_data_url = ${b.dataUrl}, version = version + 1 WHERE id = ${id}`;
      } else if (b.docType === "nid_back" || b.docType === "trade_license") {
        await tx`UPDATE clients SET trade_license_doc_base64 = ${b.dataUrl}, version = version + 1 WHERE id = ${id}`;
      } else {
        const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
        const enc = encrypt(b.dataUrl, dek);
        await tx`UPDATE clients SET nid_doc_enc = ${enc}, version = version + 1 WHERE id = ${id}`;
      }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "client.document_uploaded",
        entity: "client",
        entityId: id,
        diff: { docType: b.docType },
      });
    });
    return c.json({ ok: true });
  },
);

clientsV2.patch(
  "/:id",
  requirePermission("clients.edit"),
  zValidator("json", z.object({
    name: z.string().trim().min(1).max(120).optional(),
    phone: z.string().trim().min(6).max(30).optional(),
    altPhone: z.string().trim().max(30).nullable().optional(),
    email: z.string().trim().max(120).nullable().optional(),
    address: z.string().max(300).nullable().optional(),
    subArea: z.string().max(120).nullable().optional(),
    division: z.string().max(80).nullable().optional(),
    district: z.string().max(80).nullable().optional(),
    thana: z.string().max(80).nullable().optional(),
    latitude: z.number().min(-90).max(90).nullable().optional(),
    longitude: z.number().min(-180).max(180).nullable().optional(),
    googleMapsLink: z.string().max(300).nullable().optional(),
    popId: z.string().uuid().nullable().optional(),
    zoneId: z.string().uuid().nullable().optional(),
    areaId: z.string().uuid().nullable().optional(),
    branchId: z.string().uuid().optional(),
    splitterBoxId: z.string().uuid().nullable().optional(),
    routerId: z.string().uuid().nullable().optional(),
    packageId: z.string().uuid().optional(),
    isMacUser: z.boolean().optional(),
    macAddress: z.string().max(32).nullable().optional(),
    staticIp: z.string().max(45).nullable().optional(),
    pppoeUsername: z.string().trim().min(3).max(64).regex(/^[A-Za-z0-9._-]+$/).nullable().optional(),
    pppoePassword: z.string().min(1).max(64).optional(),
    billDay: z.number().int().min(1).max(31).optional(),
    permanentDiscountTaka: z.number().min(0).max(1_000_000).optional(),
    clientType: z.enum(["regular", "vip", "free"]).optional(),
    onuVendor: z.string().max(64).nullable().optional(),
    onuMac: z.string().max(32).nullable().optional(),
    homeRouterVendor: z.string().max(80).nullable().optional(),
    homeRouterRemoteIp: z.string().max(64).nullable().optional(),
    fiberMetersUsed: z.number().min(0).max(100000).nullable().optional(),
    fiberItemTypeId: z.string().uuid().nullable().optional(),
    connectionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    nidNumber: z.string().max(40).nullable().optional(),
    photoDataUrl: z.string().max(2_000_000).nullable().optional(),
    nidDocBase64: z.string().max(3_000_000).nullable().optional(),
    notes: z.string().max(500).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    const normPhone = b.phone !== undefined ? assertValidBdPhone(b.phone) : null;
    const normAltPhone = b.altPhone !== undefined && b.altPhone ? assertValidBdPhone(b.altPhone) : null;
    const hierarchyTouched = b.popId !== undefined || b.zoneId !== undefined || b.areaId !== undefined;
    if (hierarchyTouched && user.role !== "merchant" && !user.permissions.has("clients.edit.zone")) {
      throw new HTTPException(403, { message: "Missing Zone edit permission (clients.edit.zone)" });
    }
    if (b.nidNumber !== undefined && user.role !== "merchant" && !user.permissions.has("clients.edit.nid")) {
      throw new HTTPException(403, { message: "Missing NID edit permission (clients.edit.nid)" });
    }
    let fiberStock: "moved" | "not_tracked" | null = null;
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await assertClientInScope(tx, user, id);
      const [prev] = await tx<{
        fiber_meters_used: number | null;
        pop_id: string | null;
        zone_id: string | null;
        area_id: string | null;
        nid_last4: string | null;
        package_id: string;
        pppoe_username: string | null;
        router_id: string | null;
      }[]>`
        SELECT fiber_meters_used, pop_id, zone_id, area_id, nid_last4, package_id, pppoe_username, router_id
        FROM clients WHERE id = ${id} AND deleted_at IS NULL FOR UPDATE`;
      if (!prev) throw new HTTPException(404, { message: "client not found" });

      const effectivePkgId = b.packageId ?? prev.package_id;
      const nextRouterId = b.routerId !== undefined ? b.routerId : prev.router_id;
      if (effectivePkgId !== prev.package_id || nextRouterId !== prev.router_id) {
        await assertResellerMaySell(tx, user, { routerId: nextRouterId, packageId: effectivePkgId });
      }
      if (b.permanentDiscountTaka !== undefined) {
        const [pkgRow] = await tx<{ price_paisa: string }[]>`SELECT price_paisa::text AS price_paisa FROM packages WHERE id = ${effectivePkgId}`;
        const discPaisa = takaToPaisa(b.permanentDiscountTaka);
        if (pkgRow && discPaisa > Number(pkgRow.price_paisa)) {
          throw new HTTPException(400, { message: "Permanent discount cannot exceed monthly package price" });
        }
      }

      let resolved: { branchId: string | null; popId: string | null; zoneId: string | null; areaId: string | null } | null = null;
      if (hierarchyTouched) {
        resolved = await resolveHierarchyPath(tx, user.tenantId, await clientPlace(tx, user, b)).catch((e: Error) => {
          throw new HTTPException(400, { message: e.message });
        });
      }
      const explicitBranchId = b.branchId
        ? await resolveDefaultBranchId(tx, user.tenantId, { explicitBranchId: b.branchId }).catch(() => {
            throw new HTTPException(400, { message: "Invalid branch" });
          })
        : null;
      const needDek = Boolean(b.nidNumber || b.pppoePassword || b.nidDocBase64);
      const dek = needDek ? await tenantDek(tx, user.tenantId, c.get("deps").kek) : null;
      const nidEnc = b.nidNumber && dek ? encrypt(b.nidNumber, dek) : null;
      const nidLast4 = b.nidNumber ? b.nidNumber.slice(-4) : null;
      const nidDocEnc = b.nidDocBase64 && dek ? encrypt(b.nidDocBase64, dek) : null;
      const discPaisaVal = b.permanentDiscountTaka !== undefined ? takaToPaisa(b.permanentDiscountTaka) : null;

      const normMacEdit = b.macAddress !== undefined ? (b.macAddress ? normalizeMac(b.macAddress) : null) : undefined;
      if (b.macAddress && !normMacEdit) {
        throw new HTTPException(400, { message: "Invalid MAC address format (e.g. AA:BB:CC:DD:EE:FF)" });
      }
      await tx`
        UPDATE clients
        SET name = COALESCE(${b.name ?? null}, name),
            phone = COALESCE(${normPhone}, phone),
            alt_phone = CASE WHEN ${b.altPhone !== undefined} THEN ${normAltPhone} ELSE alt_phone END,
            email = CASE WHEN ${b.email !== undefined} THEN ${b.email ? b.email : null} ELSE email END,
            address = CASE WHEN ${b.address !== undefined} THEN ${b.address ?? null} ELSE address END,
            sub_area = CASE WHEN ${b.subArea !== undefined} THEN ${b.subArea ?? null} ELSE sub_area END,
            division = CASE WHEN ${b.division !== undefined} THEN ${b.division ?? null} ELSE division END,
            district = CASE WHEN ${b.district !== undefined} THEN ${b.district ?? null} ELSE district END,
            thana = CASE WHEN ${b.thana !== undefined} THEN ${b.thana ?? null} ELSE thana END,
            latitude = CASE WHEN ${b.latitude !== undefined} THEN ${b.latitude ?? null} ELSE latitude END,
            longitude = CASE WHEN ${b.longitude !== undefined} THEN ${b.longitude ?? null} ELSE longitude END,
            google_maps_link = CASE WHEN ${b.googleMapsLink !== undefined} THEN ${b.googleMapsLink ?? null} ELSE google_maps_link END,
            splitter_box_id = CASE WHEN ${b.splitterBoxId !== undefined} THEN ${b.splitterBoxId ?? null}::uuid ELSE splitter_box_id END,
            router_id = CASE WHEN ${b.routerId !== undefined} THEN ${b.routerId ?? null}::uuid ELSE router_id END,
            package_id = COALESCE(${b.packageId ?? null}::uuid, package_id),
            is_mac_user = COALESCE(${b.isMacUser ?? null}::boolean, is_mac_user),
            mac_address = CASE WHEN ${normMacEdit !== undefined} THEN ${normMacEdit ?? null} ELSE mac_address END,
            static_ip = CASE WHEN ${b.staticIp !== undefined} THEN ${b.staticIp ? b.staticIp : null}::inet ELSE static_ip END,
            pppoe_username = CASE WHEN ${b.isMacUser === true} THEN NULL WHEN ${b.pppoeUsername !== undefined} THEN ${b.pppoeUsername ?? null} ELSE pppoe_username END,
            bill_day = COALESCE(${b.billDay ?? null}::int, bill_day),
            discount_paisa = COALESCE(${discPaisaVal}::bigint, discount_paisa),
            client_type = COALESCE(${b.clientType ?? null}, client_type),
            onu_vendor = CASE WHEN ${b.onuVendor !== undefined} THEN ${b.onuVendor ?? null} ELSE onu_vendor END,
            onu_mac = CASE WHEN ${b.onuMac !== undefined} THEN ${b.onuMac ?? null} ELSE onu_mac END,
            home_router_vendor = CASE WHEN ${b.homeRouterVendor !== undefined} THEN ${b.homeRouterVendor ?? null} ELSE home_router_vendor END,
            home_router_remote_ip = CASE WHEN ${b.homeRouterRemoteIp !== undefined} THEN ${b.homeRouterRemoteIp ?? null} ELSE home_router_remote_ip END,
            fiber_meters_used = CASE WHEN ${b.fiberMetersUsed !== undefined} THEN ${b.fiberMetersUsed != null ? Math.round(b.fiberMetersUsed) : null} ELSE fiber_meters_used END,
            connection_date = COALESCE(${b.connectionDate ?? null}::date, connection_date),
            nid_enc = CASE WHEN ${b.nidNumber !== undefined} THEN ${nidEnc} ELSE nid_enc END,
            nid_last4 = CASE WHEN ${b.nidNumber !== undefined} THEN ${nidLast4} ELSE nid_last4 END,
            photo_data_url = CASE WHEN ${b.photoDataUrl !== undefined} THEN ${b.photoDataUrl ?? null} ELSE photo_data_url END,
            nid_doc_enc = CASE WHEN ${b.nidDocBase64 !== undefined} THEN ${nidDocEnc} ELSE nid_doc_enc END,
            notes = CASE WHEN ${b.notes !== undefined} THEN ${b.notes ?? null} ELSE notes END,
            branch_id = COALESCE(${explicitBranchId}::uuid, CASE WHEN ${hierarchyTouched}::boolean THEN ${resolved?.branchId ?? null}::uuid ELSE NULL END, branch_id),
            pop_id = CASE WHEN ${hierarchyTouched}::boolean THEN ${resolved?.popId ?? null}::uuid ELSE pop_id END,
            zone_id = CASE WHEN ${hierarchyTouched}::boolean THEN ${resolved?.zoneId ?? null}::uuid ELSE zone_id END,
            area_id = CASE WHEN ${hierarchyTouched}::boolean THEN ${resolved?.areaId ?? null}::uuid ELSE area_id END,
            version = version + 1
        WHERE id = ${id} AND deleted_at IS NULL`;

      if (b.pppoePassword && dek) {
        const pwEnc = encrypt(b.pppoePassword, dek);
        await tx`
          INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc)
          VALUES (${id}, ${user.tenantId}, ${pwEnc})
          ON CONFLICT (client_id) DO UPDATE SET pppoe_password_enc = EXCLUDED.pppoe_password_enc`;
      }

      // Part 8.3 & 14: Setting profile fiber meter drives Inventory deduction & 0 restores full meters
      if (b.fiberMetersUsed !== undefined && !isResellerRole(user.role)) {
        const was = Number(prev.fiber_meters_used ?? 0);
        const now = Math.round(b.fiberMetersUsed ?? 0);
        const r = await syncClientFiberInventory(tx, user.tenantId, user.userId, id, was, now, b.fiberItemTypeId);
        if (was !== now) fiberStock = r.tracked ? "moved" : "not_tracked";
      }

      const safeDiff: Record<string, unknown> = { ...b };
      if (safeDiff.pppoePassword) safeDiff.pppoePassword = "[REDACTED]";
      if (safeDiff.nidNumber) safeDiff.nidNumber = "[REDACTED]";
      if (safeDiff.photoDataUrl) safeDiff.photoDataUrl = "[UPDATED]";
      if (safeDiff.nidDocBase64) safeDiff.nidDocBase64 = "[UPDATED]";
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "client.edited",
        entity: "client",
        entityId: id,
        diff: safeDiff,
      });

      const effectiveRouterId = b.routerId !== undefined ? b.routerId : prev.router_id;
      const routerFieldsChanged =
        b.pppoeUsername !== undefined ||
        b.pppoePassword !== undefined ||
        b.packageId !== undefined ||
        b.name !== undefined ||
        b.macAddress !== undefined ||
        b.staticIp !== undefined ||
        b.routerId !== undefined;
      if (effectiveRouterId && routerFieldsChanged) {
        await pushClientSecretLive(tx, user.tenantId, id, c.get("deps").kek, {
          oldPppoeUsername: prev.pppoe_username,
          clearActiveSession: Boolean(b.pppoeUsername || b.pppoePassword),
        }).catch(() => {});
      }
    }).catch((e: unknown) => {
      if (e instanceof HTTPException) throw e;
      if (e && typeof e === "object" && "code" in e && e.code === "23505") {
        throw new HTTPException(409, { message: "PPPoE username already exists" });
      }
      throw e;
    });
    return c.json({ ok: true, fiberStock });
  },
);

/* ───────── Part 1: Full 26-Column CSV Bulk Download & Upload (New + Edit) ───────── */

clientsV2.get("/bulk-csv/template", requirePermission("clients.view"), async (c) => {
  const csv = serializeCsvDocument(BULK_CSV_HEADERS, []);
  c.header("Content-Type", "text/csv; charset=utf-8");
  c.header("Content-Disposition", 'attachment; filename="clients_26col_template.csv"');
  return c.body(csv);
});

clientsV2.get("/bulk-csv/export", requirePermission("clients.view"), async (c) => {
  const user = c.get("user");
  if (user.role !== "merchant" && !isResellerRole(user.role)) {
    throw new HTTPException(403, { message: "Employees cannot export client CSV data" });
  }
  const status = c.req.query("status") || null;
  const includePasswords = c.req.query("includePasswords") === "true";
  const branchScope = getBranchScope(user);
  const canRevealPass = includePasswords && user.role === "merchant";
  const canViewNid = user.role === "merchant" || user.permissions.has("clients.edit.nid");
  const rows = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
    const { ownerIds, subOnly } = await getResellerScopeIds(tx, user);
    const items = await tx<{
      code: string;
      pppoe_username: string;
      pppoe_password_enc: Buffer | null;
      package_id: string;
      expires_on: string | null;
      bill_day: number;
      pop_id: string | null;
      zone_id: string | null;
      area_id: string | null;
      splitter_box_id: string | null;
      reseller_id: string | null;
      sub_reseller_id: string | null;
      name: string;
      phone: string;
      address: string | null;
      nid_enc: Buffer | null;
      division: string | null;
      district: string | null;
      thana: string | null;
      latitude: number | null;
      longitude: number | null;
      is_mac_user: boolean;
      connection_date: string | null;
      connection_fee_paisa: string | null;
      billing_system: string;
      client_type: string;
    }[]>`
      SELECT c.code, c.pppoe_username::text, cs.pppoe_password_enc, c.package_id,
             to_char(c.expires_on, 'YYYY-MM-DD') AS expires_on, c.bill_day,
             c.pop_id, c.zone_id, c.area_id, c.splitter_box_id,
             c.reseller_id, c.sub_reseller_id, c.name, c.phone, c.address, c.nid_enc,
             c.division, c.district, c.thana, c.latitude, c.longitude,
             c.is_mac_user, to_char(c.connection_date, 'YYYY-MM-DD') AS connection_date,
             c.connection_fee_paisa::text, c.billing_system, c.client_type
      FROM clients c
      LEFT JOIN client_secrets cs ON cs.client_id = c.id
      WHERE c.tenant_id = ${user.tenantId}
        AND c.deleted_at IS NULL
        AND (${branchScope}::uuid IS NULL OR c.branch_id = ${branchScope})
        AND (${ownerIds}::uuid[] IS NULL OR c.sub_reseller_id = ANY(${ownerIds}::uuid[]) OR (NOT ${subOnly}::boolean AND c.reseller_id = ANY(${ownerIds}::uuid[])) OR (${subOnly}::boolean AND c.reseller_id = ANY(${ownerIds}::uuid[]) AND c.sub_reseller_id IS NULL))
        AND (${status}::text IS NULL OR c.status = ${status})
      ORDER BY c.created_at DESC`;

    return items.map((r) => {
      let pw = "";
      if (canRevealPass && r.pppoe_password_enc) {
        try { pw = decrypt(r.pppoe_password_enc, dek).toString("utf8"); } catch {}
      }
      let nid = "";
      if (canViewNid && r.nid_enc) {
        try { nid = decrypt(r.nid_enc, dek).toString("utf8"); } catch {}
      }
      return [
        r.code,
        r.pppoe_username,
        pw,
        r.package_id,
        r.expires_on ?? "",
        r.bill_day,
        r.pop_id ?? "",
        r.zone_id ?? "",
        r.area_id ?? "",
        r.splitter_box_id ?? "",
        r.reseller_id ?? "",
        r.sub_reseller_id ?? "",
        r.name,
        r.phone,
        r.address ?? "",
        nid,
        r.division ?? "",
        r.district ?? "",
        r.thana ?? "",
        r.latitude ?? "",
        r.longitude ?? "",
        r.is_mac_user ? "mac" : "pppoe",
        r.connection_date ?? "",
        r.connection_fee_paisa ? Math.round(Number(r.connection_fee_paisa) / 100) : 0,
        r.billing_system,
        r.client_type,
      ];
    });
  });

  const csv = serializeCsvDocument(BULK_CSV_HEADERS, rows);
  c.header("Content-Type", "text/csv; charset=utf-8");
  c.header("Content-Disposition", 'attachment; filename="clients_26col_export.csv"');
  return c.body(csv);
});

clientsV2.post(
  "/bulk-csv/upload",
  requirePermission("clients.create"),
  zValidator("json", z.object({
    mode: z.enum(["new", "edit"]),
    csvText: z.string().min(1).max(10_000_000),
  })),
  async (c) => {
    const user = c.get("user");
    const { mode, csvText } = c.req.valid("json");
    const branchScope = getBranchScope(user);
    const resellerScope = isResellerRole(user.role) ? user.userId : null;
    const canDirectCsv = !isResellerRole(user.role) || user.permissions.has("reseller.csv_import_direct");
    const approvalOnInsert = canDirectCsv ? "approved" : "pending";

    const matrix = parseCsvMatrix(csvText);
    if (matrix.length === 0) {
      throw new HTTPException(400, { message: "CSV file is empty" });
    }
    const firstLower = matrix[0]!.map((h) => h.toLowerCase());
    const hasHeader = firstLower.some((h) => h.includes("pppoe username") || h.includes("client id"));
    const dataRows = hasHeader ? matrix.slice(1) : matrix;

    const result = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      const pkgRows = await tx<{ id: string }[]>`SELECT id FROM packages WHERE tenant_id = ${user.tenantId}`;
      const popRows = await tx<{ id: string; branch_id: string | null }[]>`SELECT id, branch_id FROM pops WHERE tenant_id = ${user.tenantId}`;
      const zoneRows = await tx<{ id: string; pop_id: string }[]>`SELECT id, pop_id FROM zones WHERE tenant_id = ${user.tenantId}`;
      const areaRows = await tx<{ id: string; zone_id: string }[]>`SELECT id, zone_id FROM areas WHERE tenant_id = ${user.tenantId}`;
      const boxRows = await tx<{ id: string; name: string }[]>`SELECT id, name FROM splitter_boxes WHERE tenant_id = ${user.tenantId}`;
      const resRows = await tx<{ id: string; role: string; parent_user_id: string | null }[]>`
        SELECT id, role, parent_user_id FROM users WHERE tenant_id = ${user.tenantId} AND role IN ('reseller', 'sub_reseller', 'retailer')`;

      const validPkgs = new Set(pkgRows.map((x) => x.id));
      const popMap = new Map(popRows.map((x) => [x.id, x]));
      const validZones = new Set(zoneRows.map((x) => x.id));
      const validAreas = new Set(areaRows.map((x) => x.id));
      const validBoxes = new Set(boxRows.map((x) => x.id));
      const boxByName = new Map(boxRows.map((x) => [x.name.toLowerCase(), x.id]));
      const resMap = new Map(resRows.map((x) => [x.id, x]));

      const existingClients = await tx<{
        id: string;
        code: string;
        pppoe_username: string;
        reseller_id: string | null;
        sub_reseller_id: string | null;
      }[]>`
        SELECT id, code, pppoe_username::text, reseller_id, sub_reseller_id FROM clients WHERE tenant_id = ${user.tenantId}`;
      const seenCodes = new Set(existingClients.map((cl) => cl.code));
      const existingByPppoe = new Map(existingClients.map((cl) => [cl.pppoe_username.toLowerCase(), cl]));
      const batchSeenPppoe = new Set<string>();

      const approvedRows: string[][] = [];
      const rejectedRows: { row: string[]; reason: string }[] = [];

      for (const rawCells of dataRows) {
        const row = Array.from({ length: 26 }, (_, idx) => (rawCells[idx] ?? "").trim());
        const clientIdCell = row[0] ?? "";
        const pppoeUser = row[1] ?? "";
        const pppoePass = row[2] ?? "";
        const pkgIdCell = row[3] ?? "";
        const expireCell = row[4] ?? "";
        const billDayCell = row[5] ?? "";
        const popIdCell = row[6] ?? "";
        const zoneIdCell = row[7] ?? "";
        const areaIdCell = row[8] ?? "";
        const boxCell = row[9] ?? "";
        const resellerIdCell = row[10] ?? "";
        const subResellerIdCell = row[11] ?? "";
        const clientName = row[12] ?? "";
        const mobileCell = row[13] ?? "";
        const addressCell = row[14] ?? "";
        const nidCell = row[15] ?? "";
        const divisionCell = row[16] ?? "";
        const districtCell = row[17] ?? "";
        const thanaCell = row[18] ?? "";
        const latCell = row[19] ?? "";
        const lngCell = row[20] ?? "";
        const connTypeCell = row[21] ?? "";
        const connDateCell = row[22] ?? "";
        const connFeeCell = row[23] ?? "";
        const billTypeCell = row[24] ?? "";
        const clientTypeCell = row[25] ?? "";

        const failRow = (reason: string) => {
          rejectedRows.push({ row, reason });
        };

        if (!pppoeUser) {
          failRow("PPPoE Username* is mandatory");
          continue;
        }
        const unameKey = pppoeUser.toLowerCase();

        // Date, Mobile & Reference validation helpers
        let parsedExpire: string | null = null;
        if (expireCell) {
          parsedExpire = parseBulkDate(expireCell);
          if (!parsedExpire) {
            failRow(`Invalid Expire Date "${expireCell}" (expected YYYY-MM-DD / DD-MM-YYYY / DD/MM/YYYY)`);
            continue;
          }
        }
        let parsedConnDate: string | null = null;
        if (connDateCell) {
          parsedConnDate = parseBulkDate(connDateCell);
          if (!parsedConnDate) {
            failRow(`Invalid Connection Date "${connDateCell}"`);
            continue;
          }
        }
        let parsedBillDay: number | null = null;
        if (billDayCell) {
          const n = Number(billDayCell);
          if (!Number.isInteger(n) || n < 1 || n > 31) {
            failRow(`Invalid Billing Cycle Date "${billDayCell}" (must be 1–31)`);
            continue;
          }
          parsedBillDay = n;
        }

        let normMobile = "";
        if (mobileCell) {
          const m = normalizeBulkMobile(mobileCell);
          if (m === null) {
            failRow(`Invalid Mobile "${mobileCell}" (must be 11 digits starting 01)`);
            continue;
          }
          normMobile = m;
        }

        if (pkgIdCell && (!isUuidLike(pkgIdCell) || !validPkgs.has(pkgIdCell))) {
          failRow(`Package ID "${pkgIdCell}" not found`);
          continue;
        }
        if (popIdCell && (!isUuidLike(popIdCell) || !popMap.has(popIdCell))) {
          failRow(`POP ID "${popIdCell}" not found`);
          continue;
        }
        if (zoneIdCell && (!isUuidLike(zoneIdCell) || !validZones.has(zoneIdCell))) {
          failRow(`Zone ID "${zoneIdCell}" not found`);
          continue;
        }
        if (areaIdCell && (!isUuidLike(areaIdCell) || !validAreas.has(areaIdCell))) {
          failRow(`Area ID "${areaIdCell}" not found`);
          continue;
        }
        let resolvedBoxId: string | null = null;
        if (boxCell) {
          if (isUuidLike(boxCell)) {
            if (!validBoxes.has(boxCell)) { failRow(`Box ID "${boxCell}" not found`); continue; }
            resolvedBoxId = boxCell;
          } else {
            const matchedBox = boxByName.get(boxCell.toLowerCase());
            if (!matchedBox) { failRow(`Box "${boxCell}" not found`); continue; }
            resolvedBoxId = matchedBox;
          }
        }
        if (resellerIdCell && (!isUuidLike(resellerIdCell) || !resMap.has(resellerIdCell))) {
          failRow(`Reseller ID "${resellerIdCell}" not found`);
          continue;
        }
        if (subResellerIdCell) {
          if (!isUuidLike(subResellerIdCell) || !resMap.has(subResellerIdCell)) {
            failRow(`Sub-Reseller ID "${subResellerIdCell}" not found`);
            continue;
          }
          if (!resellerIdCell) {
            failRow("Reseller ID + Sub-Reseller ID are both mandatory when assigning a Sub-Reseller");
            continue;
          }
        }

        if (mode === "new") {
          if (batchSeenPppoe.has(unameKey)) {
            failRow(`Duplicate PPPoE Username "${pppoeUser}" in upload`);
            continue;
          }
          if (existingByPppoe.has(unameKey)) {
            failRow(`PPPoE Username "${pppoeUser}" already exists in software`);
            continue;
          }
          if (!pppoePass) { failRow("PPPoE Password* is mandatory"); continue; }
          if (!pkgIdCell) { failRow("Package ID* is mandatory"); continue; }
          if (!parsedExpire) { failRow("Expire Date* is mandatory"); continue; }
          if (!parsedConnDate) { failRow("Connection Date* is mandatory"); continue; }
          if (!parsedBillDay) { failRow("Billing Cycle Date* is mandatory"); continue; }
          if (!popIdCell) { failRow("POP ID* is mandatory"); continue; }
          if ((user.role === "reseller" || user.role === "sub_reseller") && !resellerIdCell) {
            failRow("Reseller ID is mandatory for reseller clients");
            continue;
          }
          if (user.role === "sub_reseller" && !subResellerIdCell) {
            failRow("Sub-Reseller ID is mandatory for sub-reseller clients");
            continue;
          }
          if (clientIdCell && seenCodes.has(clientIdCell)) {
            failRow(`Duplicate Client ID "${clientIdCell}"`);
            continue;
          }

          try {
            let effResellerId = resellerIdCell || null;
            let effSubId = subResellerIdCell || null;
            if (user.role === "sub_reseller" || user.role === "retailer") {
              const [meU] = await tx<{ parent_user_id: string | null }[]>`SELECT parent_user_id FROM users WHERE id = ${user.userId}`;
              if ((resellerIdCell && resellerIdCell !== (meU?.parent_user_id ?? user.userId)) || (subResellerIdCell && subResellerIdCell !== user.userId)) {
                failRow("Forbidden: cannot assign another owner");
                continue;
              }
              effResellerId = meU?.parent_user_id ?? user.userId;
              effSubId = user.userId;
            } else if (user.role === "reseller") {
              if (resellerIdCell && resellerIdCell !== user.userId) {
                failRow("Forbidden: cannot assign client to another reseller");
                continue;
              }
              if (subResellerIdCell) {
                const subRow = resMap.get(subResellerIdCell);
                if (!subRow || subRow.parent_user_id !== user.userId) {
                  failRow("Forbidden: sub-reseller does not belong to you");
                  continue;
                }
              }
              effResellerId = user.userId;
              effSubId = subResellerIdCell || null;
            }
            const code = await allocateClientCode(tx, user.tenantId, {
              pppoeUsername: pppoeUser,
              explicitCode: clientIdCell || null,
              resellerId: effResellerId,
              subResellerId: effSubId,
            });
            const promiseDays = await resolveOwnerPromiseDays(tx, user.tenantId, effResellerId, effSubId);
            const resolvedPop = popMap.get(popIdCell);
            const rowBranchId = resolvedPop?.branch_id ?? branchScope ?? await resolveDefaultBranchId(tx, user.tenantId, {});
            const latNum = latCell && !Number.isNaN(Number(latCell)) ? Number(latCell) : null;
            const lngNum = lngCell && !Number.isNaN(Number(lngCell)) ? Number(lngCell) : null;
            const isMac = connTypeCell.toLowerCase() === "mac";
            const cType = ["regular", "free", "vip"].includes(clientTypeCell.toLowerCase()) ? clientTypeCell.toLowerCase() : "regular";
            const bSys = billTypeCell.toLowerCase() === "date_to_date" ? "date_to_date" : "fixed_date";
            const connFeePaisa = connFeeCell && Number(connFeeCell) > 0 ? takaToPaisa(Number(connFeeCell)) : 0;

            const [cl] = await tx<{ id: string }[]>`
              INSERT INTO clients (
                tenant_id, branch_id, pop_id, zone_id, area_id, splitter_box_id,
                reseller_id, sub_reseller_id, router_id,
                code, name, phone, address, division, district, thana,
                latitude, longitude, pppoe_username, package_id,
                bill_day, expires_on, grace_days, is_mac_user, connection_date,
                connection_fee_paisa, billing_system, client_type,
                nid_enc, nid_last4, approval_status, imported_by
              )
              VALUES (
                ${user.tenantId}, ${rowBranchId}, ${popIdCell},
                ${zoneIdCell || null}, ${areaIdCell || null}, ${resolvedBoxId},
                ${effResellerId ?? (resellerScope && user.role === "reseller" ? resellerScope : null)},
                ${effSubId ?? (resellerScope && user.role === "sub_reseller" ? resellerScope : null)}, NULL,
                ${code}, ${clientName || ""}, ${normMobile}, ${addressCell || null},
                ${divisionCell || null}, ${districtCell || null}, ${thanaCell || null},
                ${latNum}, ${lngNum}, ${pppoeUser}, ${pkgIdCell},
                ${parsedBillDay}, ${parsedExpire}::date, ${promiseDays}, ${isMac},
                ${parsedConnDate}::date, ${connFeePaisa}, ${bSys}, ${cType},
                ${nidCell ? encrypt(nidCell, dek) : null}, ${nidCell ? nidCell.slice(-4) : null},
                ${approvalOnInsert}, ${user.userId}
              )
              RETURNING id`;
            await tx`
              INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc)
              VALUES (${cl!.id}, ${user.tenantId}, ${encrypt(pppoePass, dek)})`;

            batchSeenPppoe.add(unameKey);
            seenCodes.add(code);
            existingByPppoe.set(unameKey, {
              id: cl!.id,
              code,
              pppoe_username: pppoeUser,
              reseller_id: effResellerId ?? resellerScope,
              sub_reseller_id: effSubId ?? null,
            });
            const outRow = [...row];
            outRow[0] = code;
            outRow[13] = normMobile;
            approvedRows.push(outRow);
          } catch (ex) {
            failRow(ex instanceof Error ? ex.message : "Insert failed");
          }
        } else {
          // mode === 'edit'
          const target = existingByPppoe.get(unameKey);
          if (!target) {
            failRow("client not found");
            continue;
          }
          if (resellerScope && target.reseller_id !== resellerScope && target.sub_reseller_id !== resellerScope) {
            failRow("Forbidden: client belongs to another owner");
            continue;
          }
          if (pkgIdCell && user.role !== "merchant" && !user.permissions.has("clients.edit.package_fee")) {
            failRow("Missing package edit permission (clients.edit.package_fee)");
            continue;
          }
          if ((popIdCell || zoneIdCell || areaIdCell) && user.role !== "merchant" && !user.permissions.has("clients.edit.zone")) {
            failRow("Missing zone edit permission (clients.edit.zone)");
            continue;
          }
          if (nidCell && user.role !== "merchant" && !user.permissions.has("clients.edit.nid")) {
            failRow("Missing NID edit permission (clients.edit.nid)");
            continue;
          }
          if (pppoePass && user.role !== "merchant" && !user.permissions.has("clients.edit.password")) {
            failRow("Missing password edit permission (clients.edit.password)");
            continue;
          }
          if (clientIdCell && clientIdCell !== target.code && seenCodes.has(clientIdCell)) {
            failRow(`Duplicate Client ID "${clientIdCell}"`);
            continue;
          }
          try {
            const latNum = latCell && !Number.isNaN(Number(latCell)) ? Number(latCell) : null;
            const lngNum = lngCell && !Number.isNaN(Number(lngCell)) ? Number(lngCell) : null;
            const connFeePaisa = connFeeCell ? takaToPaisa(Math.max(0, Number(connFeeCell) || 0)) : null;
            const nextConnMac = connTypeCell ? connTypeCell.toLowerCase() === "mac" : null;
            const nextBillSys = billTypeCell ? (billTypeCell.toLowerCase() === "date_to_date" ? "date_to_date" : "fixed_date") : null;
            const nextClientType = clientTypeCell && ["regular", "free", "vip"].includes(clientTypeCell.toLowerCase()) ? clientTypeCell.toLowerCase() : null;

            await tx`
              UPDATE clients
              SET code = COALESCE(NULLIF(${clientIdCell}, ''), code),
                  package_id = COALESCE(${pkgIdCell || null}::uuid, package_id),
                  expires_on = COALESCE(${parsedExpire}::date, expires_on),
                  bill_day = COALESCE(${parsedBillDay}, bill_day),
                  pop_id = COALESCE(${popIdCell || null}::uuid, pop_id),
                  zone_id = COALESCE(${zoneIdCell || null}::uuid, zone_id),
                  area_id = COALESCE(${areaIdCell || null}::uuid, area_id),
                  splitter_box_id = COALESCE(${resolvedBoxId}::uuid, splitter_box_id),
                  reseller_id = COALESCE(${resellerIdCell || null}::uuid, reseller_id),
                  sub_reseller_id = COALESCE(${subResellerIdCell || null}::uuid, sub_reseller_id),
                  name = COALESCE(NULLIF(${clientName}, ''), name),
                  phone = COALESCE(NULLIF(${normMobile}, ''), phone),
                  address = COALESCE(NULLIF(${addressCell}, ''), address),
                  division = COALESCE(NULLIF(${divisionCell}, ''), division),
                  district = COALESCE(NULLIF(${districtCell}, ''), district),
                  thana = COALESCE(NULLIF(${thanaCell}, ''), thana),
                  latitude = COALESCE(${latNum}, latitude),
                  longitude = COALESCE(${lngNum}, longitude),
                  is_mac_user = COALESCE(${nextConnMac}, is_mac_user),
                  connection_date = COALESCE(${parsedConnDate}::date, connection_date),
                  connection_fee_paisa = COALESCE(${connFeePaisa}, connection_fee_paisa),
                  billing_system = COALESCE(${nextBillSys}, billing_system),
                  client_type = COALESCE(${nextClientType}, client_type),
                  nid_enc = COALESCE(${nidCell ? encrypt(nidCell, dek) : null}, nid_enc),
                  nid_last4 = COALESCE(${nidCell ? nidCell.slice(-4) : null}, nid_last4),
                  version = version + 1
              WHERE id = ${target.id}`;
            if (pppoePass) {
              await tx`
                INSERT INTO client_secrets (client_id, tenant_id, pppoe_password_enc)
                VALUES (${target.id}, ${user.tenantId}, ${encrypt(pppoePass, dek)})
                ON CONFLICT (client_id) DO UPDATE SET pppoe_password_enc = EXCLUDED.pppoe_password_enc`;
            }
            if (clientIdCell && clientIdCell !== target.code) {
              seenCodes.delete(target.code);
              seenCodes.add(clientIdCell);
              target.code = clientIdCell;
            }
            const outRow = [...row];
            outRow[0] = target.code;
            approvedRows.push(outRow);
          } catch (ex) {
            failRow(ex instanceof Error ? ex.message : "Update failed");
          }
        }
      }

      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: `clients.bulk_csv_${mode}`,
        entity: "client",
        diff: { approvedCount: approvedRows.length, rejectedCount: rejectedRows.length, pendingApproval: !canDirectCsv && mode === "new" },
      });

      return {
        mode,
        pendingApproval: !canDirectCsv && mode === "new",
        totalRows: dataRows.length,
        approvedCount: approvedRows.length,
        rejectedCount: rejectedRows.length,
        approvedRows,
        rejectedRows,
        approvedCsv: serializeCsvDocument(BULK_CSV_HEADERS, approvedRows),
        rejectedCsv: serializeCsvDocument(BULK_CSV_REJECTED_HEADERS, rejectedRows.map((x) => [...x.row, x.reason])),
      };
    });

    return c.json(result);
  },
);

/** The 15 columns BTRC asks for, in its order and spelling. */
const BTRC_COLUMNS = [
  "client_type", "connection_type", "client_username", "bandwidth_distribution_point", "connectivity_type",
  "activation_date", "bandwidth_allocation", "allocated_ip", "division", "district", "thana", "address",
  "client_mobile", "client_email", "selling_price_bdt_excluding_vat",
] as const;
type BtrcRow = Record<(typeof BTRC_COLUMNS)[number], string | null>;

const btrcQuery = z.object({
  status: z.enum(["active", "all"]).default("active"),
  clientType: z.enum(["Home", "Corporate", "none"]).default("Home"),
  // Last day of the reported month or quarter: later clients are left out.
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

/**
 * The merchant fixed three columns for everyone: connection_type Wired, bandwidth_distribution_point NOC and
 * connectivity_type Shared. client_type is chosen on the page. What the software does not know stays empty.
 */
async function btrcRows(tx: Tx, user: AuthUser, q: z.infer<typeof btrcQuery>): Promise<BtrcRow[]> {
  const branchScope = getBranchScope(user);
  return tx<BtrcRow[]>`
    SELECT ${q.clientType === "none" ? null : q.clientType}::text AS client_type,
           'Wired' AS connection_type,
           COALESCE(c.pppoe_username::text, c.mac_address) AS client_username,
           'NOC' AS bandwidth_distribution_point,
           'Shared' AS connectivity_type,
           to_char(c.connection_date, 'YYYY-MM-DD') AS activation_date,
           p.real_speed_mbps::text AS bandwidth_allocation,
           COALESCE(host(c.static_ip), (SELECT host(os.assigned_ip) FROM open_sessions os WHERE os.client_id = c.id LIMIT 1)) AS allocated_ip,
           NULLIF(c.division, '') AS division, NULLIF(c.district, '') AS district, NULLIF(c.thana, '') AS thana,
           NULLIF(c.address, '') AS address, NULLIF(c.phone, '') AS client_mobile, NULLIF(c.email, '') AS client_email,
           trim_scale(GREATEST(0, p.price_paisa - c.discount_paisa) / 100.0)::text AS selling_price_bdt_excluding_vat
    FROM clients c
    JOIN packages p ON p.id = c.package_id
    WHERE c.deleted_at IS NULL AND c.approval_status = 'approved'
      AND (${branchScope}::uuid IS NULL OR c.branch_id = ${branchScope})
      AND (${q.status} = 'all' OR (c.status IN ('active', 'due') AND NOT c.is_blocked AND NOT c.is_inactive))
      AND (${q.to ?? null}::date IS NULL OR COALESCE(c.connection_date, (c.created_at AT TIME ZONE 'Asia/Dhaka')::date) <= ${q.to ?? null}::date)
    ORDER BY c.code ASC`;
}

function assertMerchantReport(user: AuthUser) {
  if (user.role !== "merchant") throw new HTTPException(403, { message: "Only Merchant can download/export reports" });
}

clientsV2.get("/btrc-report", requirePermission("clients.view"), zValidator("query", btrcQuery), async (c) => {
  const user = c.get("user");
  assertMerchantReport(user);
  const items = await tenantTx(c.get("deps").sql, user, (tx) => btrcRows(tx, user, c.req.valid("query")));
  return c.json({ columns: BTRC_COLUMNS, items });
});

clientsV2.get("/btrc-export", requirePermission("clients.view"), zValidator("query", btrcQuery), async (c) => {
  const user = c.get("user");
  assertMerchantReport(user);
  const rows = await tenantTx(c.get("deps").sql, user, (tx) => btrcRows(tx, user, c.req.valid("query")));
  const csv = serializeCsvDocument([...BTRC_COLUMNS], rows.map((r) => BTRC_COLUMNS.map((k) => r[k] ?? "")));
  c.header("Content-Type", "text/csv; charset=utf-8");
  c.header("Content-Disposition", 'attachment; filename="btrc_subscribers.csv"');
  return c.body(csv);
});

clientsV2.post(
  "/:id/line",
  requirePermission("clients.edit"),
  zValidator("json", z.object({ enabled: z.boolean() })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const { enabled } = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await assertClientInScope(tx, user, id);
      const [cl] = await tx<{ is_blocked: boolean; status: string }[]>`
        SELECT is_blocked, status FROM clients WHERE id = ${id} AND deleted_at IS NULL FOR UPDATE`;
      if (!cl) throw new HTTPException(404, { message: "client not found" });
      if (cl.is_blocked) throw new HTTPException(409, { message: "locked client cannot change line state" });

      const nextStatus = enabled ? "active" : "expired";
      await tx`UPDATE clients SET status = ${nextStatus}, version = version + 1 WHERE id = ${id}`;
      await enqueue(tx, user.tenantId, enabled ? "net.enable" : "net.disable", { clientId: id, reason: "manual_line_toggle" });
      try { await pushClientSecretLive(tx, user.tenantId, id, c.get("deps").kek, { clearActiveSession: !enabled }); } catch { /* outbox */ }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: enabled ? "client.line_enabled" : "client.line_disabled",
        entity: "client",
        entityId: id,
        diff: { from: cl.status, to: nextStatus },
      });
    });
    return c.json({ ok: true, enabled });
  },
);

clientsV2.post(
  "/:id/package-change",
  requirePermission("clients.edit"),
  zValidator("json", z.object({
    packageId: z.string().uuid(),
    waiveDifference: z.boolean().default(false),
  })),
  async (c) => {
    const user = c.get("user");
    if (user.role !== "merchant" && !user.permissions.has("clients.edit.package_fee")) {
      throw new HTTPException(403, { message: "Missing Package/Fee edit permission (clients.edit.package_fee)" });
    }
    const id = c.req.param("id");
    const b = c.req.valid("json");
    if (b.waiveDifference && user.role !== "merchant") {
      throw new HTTPException(403, { message: "only merchant can waive upgrade charge" });
    }
    const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cl] = await tx<{
        package_id: string;
        old_price: string;
        bill_day: number;
        expires_on: string | null;
      }[]>`
        SELECT c.package_id, p.price_paisa AS old_price, c.bill_day,
               to_char(c.expires_on, 'YYYY-MM-DD') AS expires_on
        FROM clients c JOIN packages p ON p.id = c.package_id
        WHERE c.id = ${id} AND c.deleted_at IS NULL FOR UPDATE`;
      if (!cl) throw new HTTPException(404, { message: "client not found" });

      const [newPkg] = await tx<{ id: string; price_paisa: string }[]>`
        SELECT id, price_paisa FROM packages WHERE id = ${b.packageId}`;
      if (!newPkg) throw new HTTPException(404, { message: "package not found" });

      const eligible = await getEligiblePackagesForClient(tx, user.tenantId, id);
      if (!eligible.some((p) => p.id === b.packageId)) {
        throw new HTTPException(400, {
          message: "Package is not synced on this client's MikroTik or permitted for the client's owner",
        });
      }

      const diffMonthly = Number(newPkg.price_paisa) - Number(cl.old_price);
      let proRataDiffPaisa = 0;
      if (diffMonthly > 0 && !b.waiveDifference) {
        const today = dhakaToday();
        const remDays = cl.expires_on && cl.expires_on > today
          ? Math.min(30, Math.round((new Date(cl.expires_on).getTime() - new Date(today).getTime()) / 86_400_000))
          : 0;
        proRataDiffPaisa = Math.round((diffMonthly * remDays) / 30);
      }

      await tx`UPDATE clients SET package_id = ${b.packageId}, package_changed_at = ${dhakaToday()}::date, version = version + 1 WHERE id = ${id}`;
      try { await pushClientSecretLive(tx, user.tenantId, id, c.get("deps").kek, { clearActiveSession: true }); } catch { /* outbox */ }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "client.package_changed",
        entity: "client",
        entityId: id,
        diff: { fromPackageId: cl.package_id, toPackageId: b.packageId, proRataDiffPaisa, waived: b.waiveDifference },
      });
      return { ok: true, proRataDiffPaisa };
    });
    return c.json(res);
  },
);

clientsV2.post(
  "/:id/adjust-money",
  requirePermission("clients.edit"),
  zValidator("json", z.object({
    dueTaka: z.number().min(0).max(1_000_000).optional(),
    advanceTaka: z.number().min(0).max(1_000_000).optional(),
    reason: z.string().trim().min(2).max(200),
  }).refine((v) => v.dueTaka !== undefined || v.advanceTaka !== undefined, {
    message: "Provide dueTaka or advanceTaka to update",
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
      await assertClientInScope(tx, user, id);
      const [cl] = await tx<{ due_paisa: string; advance_paisa: string }[]>`
        SELECT due_paisa::text, advance_paisa::text FROM clients WHERE id = ${id} AND deleted_at IS NULL`;
      if (!cl) throw new HTTPException(404, { message: "client not found" });
      const fromDuePaisa = Number(cl.due_paisa ?? 0);
      const fromAdvancePaisa = Number(cl.advance_paisa ?? 0);
      const toDuePaisa = b.dueTaka !== undefined ? takaToPaisa(b.dueTaka) : fromDuePaisa;
      const toAdvancePaisa = b.advanceTaka !== undefined ? takaToPaisa(b.advanceTaka) : fromAdvancePaisa;
      await tx`
        UPDATE clients
        SET due_paisa = ${toDuePaisa}, advance_paisa = ${toAdvancePaisa}, version = version + 1
        WHERE id = ${id}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "client.money_adjusted",
        entity: "client",
        entityId: id,
        diff: { fromDuePaisa, toDuePaisa, fromAdvancePaisa, toAdvancePaisa, reason: b.reason },
      });
      return { ok: true, duePaisa: toDuePaisa, advancePaisa: toAdvancePaisa };
    });
    return c.json(res);
  },
);
