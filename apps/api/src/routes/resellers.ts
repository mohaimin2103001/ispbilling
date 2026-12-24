import { isResellerRole, RESELLER_ABILITIES } from "@isp/authz";
import { hashPassword, newSessionToken, sha256Hex } from "@isp/crypto";
import { appendActivity, ensureResellerPrefix, resellerPackageRules, tenantTx } from "@isp/db";
import { computeDateToDateRenewal, computeProRataFirstBill, dhakaToday, takaToPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { CodedError } from "../lib/errors.js";
import { abilitiesOf, applyResellerSetup, resellerPlace, resellerSetupFields } from "../lib/reseller.js";
import { requireAnyPermission, requirePermission, SESSION_COOKIE } from "../middleware.js";

export const resellers = new Hono<AppEnv>();

resellers.get("/", requirePermission("resellers.view"), async (c) => {
  const user = c.get("user");
  const isReseller = ["reseller", "sub_reseller", "retailer"].includes(user.role);
  const items = await tenantTx(c.get("deps").sql, user, (tx) => tx`
    SELECT u.id, u.name, u.email::text AS email, u.role, u.parent_user_id AS "parentUserId",
           u.billing_model AS "billingModel", u.commission_percent::float AS "commissionPercent",
           u.max_extend_days AS "maxExtendDays", COALESCE(u.promise_days, 0) AS "promiseDays",
           u.max_discount_paisa AS "maxDiscountPaisa",
           u.free_line_limit AS "freeLineLimit", u.panel_status AS "panelStatus", u.active,
           u.permissions, u.revoked_permissions AS "revokedPermissions",
           pl.pop_id AS "popId", pop.name AS "popName", pl.zone_id AS "zoneId", zn.name AS "zoneName",
           COALESCE(rp.share_mode, 'none') AS "shareMode", COALESCE(rp.share_percent, 0)::float AS "sharePercent",
           COALESCE((SELECT jsonb_agg(jsonb_build_object(
                       'routerId', k.router_id, 'packageId', k.package_id, 'shareType', k.share_type,
                       'shareTaka', k.share_paisa / 100.0, 'sharePercent', k.share_percent))
                     FROM reseller_packages k WHERE k.reseller_id = u.id), '[]'::jsonb) AS "packageRates",
           (SELECT COUNT(*)::int FROM routers r WHERE r.reseller_id = u.id) AS "ownRouterCount",
           rp.phone, rp.address, rp.nid_number AS "nidNumber",
           COALESCE(rp.doc_nid, false) AS "docNid",
           COALESCE(rp.doc_trade_license, false) AS "docTradeLicense",
           COALESCE(rp.doc_photo, false) AS "docPhoto",
           COALESCE(rp.perm_edit, true) AS "permEdit",
           COALESCE(rp.perm_profile, true) AS "permProfile",
           COALESCE(rp.perm_billing_reports, true) AS "permBillingReports",
           COALESCE(rp.perm_clients, true) AS "permClients",
           COALESCE(rp.perm_client_transfer, false) AS "permClientTransfer",
           COALESCE(rp.perm_login_as, true) AS "permLoginAs",
           COALESCE(rp.perm_can_add_olt, true) AS "permCanAddOlt",
           COALESCE(rp.use_own_gateway, false) AS "useOwnGateway",
           COALESCE(rp.has_own_mikrotik, false) AS "hasOwnMikrotik",
           COALESCE(rp.perm_mikrotik_add, false) AS "permMikrotikAdd",
           COALESCE(rp.is_mac_partner, false) AS "isMacPartner",
           COALESCE(rp.perm_custom_client_id, false) AS "permCustomClientId",
           rp.client_id_custom_name AS "clientIdCustomName",
           rp.client_id_start AS "clientIdStart",
           rp.client_id_prefix AS "clientIdPrefix",
           rp.allowed_router_id AS "allowedRouterId",
           COALESCE(rp.allowed_package_ids, '{}') AS "allowedPackageIds",
           COALESCE(rp.allowed_olt_ids, '{}') AS "allowedOltIds",
           to_char(COALESCE(rp.join_date, u.created_at::date), 'YYYY-MM-DD') AS "joinDate",
           to_char(COALESCE(rp.extended_until, rp.next_invoice_date, (COALESCE(rp.join_date, u.created_at::date) + interval '1 month')::date), 'YYYY-MM-DD') AS "nextInvoiceDate",
           to_char(rp.extended_until, 'YYYY-MM-DD') AS "extendedUntil",
           COALESCE(rp.monthly_fee_paisa, 0) AS "monthlyFeePaisa",
           (SELECT COUNT(*)::int FROM clients cl WHERE (cl.reseller_id = u.id OR cl.sub_reseller_id = u.id) AND cl.deleted_at IS NULL) AS "clientCount",
           COALESCE((SELECT SUM(CASE WHEN kind = 'invoice' THEN amount_paisa WHEN kind = 'payment' THEN -amount_paisa ELSE amount_paisa END)
                     FROM reseller_ledger rl WHERE rl.reseller_id = u.id), 0) AS "balancePaisa"
    FROM users u
    LEFT JOIN reseller_profiles rp ON rp.user_id = u.id
    LEFT JOIN LATERAL reseller_place(u.id) pl ON true
    LEFT JOIN pops pop ON pop.id = pl.pop_id
    LEFT JOIN zones zn ON zn.id = pl.zone_id
    WHERE u.role IN ('reseller', 'sub_reseller', 'retailer') AND u.deleted_at IS NULL
      AND (${!isReseller} OR u.parent_user_id = ${user.userId} OR u.id = ${user.userId})
    ORDER BY u.name`);
  // Reseller APIs NEVER expose branch fields
  return c.json({
    items: items.map(({ permissions, revokedPermissions, ...r }: any) => ({
      ...r,
      abilities: abilitiesOf(r.role, permissions ?? [], revokedPermissions ?? []),
      balancePaisa: Number(r.balancePaisa ?? 0),
      maxDiscountPaisa: Number(r.maxDiscountPaisa ?? 0),
    })),
  });
});

/**
 * Everything the reseller form offers. Under another reseller (?parentId, or a reseller asking for itself)
 * it is limited to what that reseller has.
 */
resellers.get("/eligible-packages", requirePermission("resellers.view"), async (c) => {
  const user = c.get("user");
  const asReseller = isResellerRole(user.role);
  const parentId = asReseller ? user.userId : (z.string().uuid().safeParse(c.req.query("parentId")).data ?? null);
  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const rules = parentId ? await resellerPackageRules(tx, parentId) : null;
    const place = parentId ? await resellerPlace(tx, parentId) : null;
    const ruleRouters = rules ? [...new Set(rules.map((r) => r.routerId).filter(Boolean))] : null;
    const rulePackages = rules ? [...new Set(rules.map((r) => r.packageId))] : null;
    const routers = await tx`
      SELECT id, name, ${asReseller ? null : tx`host`} AS host FROM routers
      WHERE reseller_id = ${parentId} OR (reseller_id IS NULL AND (${ruleRouters as string[] | null}::uuid[] IS NULL OR id = ANY(${ruleRouters as string[] | null}::uuid[])))
      ORDER BY name`;
    const packages = await tx`
      SELECT p.id, p.name, p.price_paisa AS "pricePaisa",
             (SELECT rp.router_id FROM router_ppp_profiles rp WHERE rp.package_id = p.id LIMIT 1) AS "routerId",
             COALESCE((SELECT array_agg(DISTINCT rp.router_id::text) FROM router_ppp_profiles rp WHERE rp.package_id = p.id), '{}'::text[]) AS "routerIds",
             p.display_speed_mbps AS "displaySpeedMbps"
      FROM packages p
      WHERE p.active = true
        AND (p.reseller_id = ${parentId} OR (p.reseller_id IS NULL AND (${rulePackages}::uuid[] IS NULL OR p.id = ANY(${rulePackages}::uuid[]))))
      ORDER BY p.price_paisa, p.name`;
    const olts = await tx`
      SELECT id, name, brand AS vendor, ${asReseller ? null : tx`host`} AS host, router_id AS "routerId" FROM olts
      WHERE reseller_id IS NULL
        AND (${parentId}::uuid IS NULL OR id = ANY(COALESCE((SELECT allowed_olt_ids FROM reseller_profiles WHERE user_id = ${parentId}), '{}')))
      ORDER BY name`;
    const pops = await tx`SELECT id, name FROM pops WHERE ${place?.popId ?? null}::uuid IS NULL OR id = ${place?.popId ?? null} ORDER BY name`;
    const zones = await tx`
      SELECT id, name, pop_id AS "popId" FROM zones
      WHERE (${place?.popId ?? null}::uuid IS NULL OR pop_id = ${place?.popId ?? null}) AND (${place?.zoneId ?? null}::uuid IS NULL OR id = ${place?.zoneId ?? null})
      ORDER BY name`;
    const [above] = parentId
      ? await tx<{ role: string; permissions: string[]; revoked_permissions: string[] }[]>`
          SELECT role, permissions, revoked_permissions FROM users WHERE id = ${parentId}`
      : [];
    return {
      // The switches of the form: for whom each exists, for whom it starts on, and what the level above has.
      abilities: RESELLER_ABILITIES.map((a) => ({
        key: a.key,
        group: a.group,
        roles: "roles" in a ? a.roles : ["reseller", "sub_reseller", "retailer"],
        startsOn: (["reseller", "sub_reseller", "retailer"] as const).filter((r) => abilitiesOf(r, [], [])[a.key]),
      })),
      parentAbilities: above ? abilitiesOf(above.role, above.permissions, above.revoked_permissions) : null,
      place,
      pops,
      zones,
      rules,
      routers,
      packages: packages.map((p: any) => ({ ...p, pricePaisa: Number(p.pricePaisa) })),
      olts,
    };
  });
  return c.json(out);
});

resellers.post(
  "/",
  requireAnyPermission("resellers.manage", "resellers.view"),
  zValidator("json", z.object({
    name: z.string().trim().min(1).max(120),
    email: z.string().email(),
    password: z.string().min(6).max(200),
    role: z.enum(["reseller", "sub_reseller", "retailer"]).default("reseller"),
    billingModel: z.enum(["prepaid_invoice", "commission"]).default("prepaid_invoice"),
    commissionPercent: z.number().min(0).max(100).default(0),
    // Only the promise days are asked for; a longer cap is still accepted from older screens.
    maxExtendDays: z.number().int().min(0).max(5).optional(),
    promiseDays: z.number().int().min(0).max(5).default(0),
    maxDiscountTaka: z.number().nonnegative().default(0),
    freeLineLimit: z.number().int().min(0).max(5).default(5),
    parentUserId: z.string().uuid().nullable().optional(),
    phone: z.string().trim().max(30).nullable().optional(),
    address: z.string().trim().max(300).nullable().optional(),
    nidNumber: z.string().trim().max(40).nullable().optional(),
    docNid: z.boolean().default(false),
    docTradeLicense: z.boolean().default(false),
    docPhoto: z.boolean().default(false),
    permEdit: z.boolean().default(true),
    permProfile: z.boolean().default(true),
    permBillingReports: z.boolean().default(true),
    permClients: z.boolean().default(true),
    permClientTransfer: z.boolean().default(false),
    permLoginAs: z.boolean().default(true),
    permCanAddOlt: z.boolean().default(true),
    useOwnGateway: z.boolean().default(false),
    hasOwnMikrotik: z.boolean().default(false),
    isMacPartner: z.boolean().default(false),
    permCustomClientId: z.boolean().default(false),
    clientIdCustomName: z.string().trim().max(60).nullable().optional(),
    clientIdStart: z.string().trim().max(30).nullable().optional(),
    allowedRouterId: z.string().uuid().nullable().optional(),
    allowedPackageIds: z.array(z.string().uuid()).optional(),
    allowedOltIds: z.array(z.string().uuid()).default([]),
    ...resellerSetupFields,
    joinDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    monthlyFeeTaka: z.number().nonnegative().default(0),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const pwHash = await hashPassword(b.password);
    const isActorReseller = ["reseller", "sub_reseller", "retailer"].includes(user.role);

    const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
      if (b.role === "retailer") {
        const [t] = await tx<{ retailer_enabled: boolean }[]>`SELECT retailer_enabled FROM tenants WHERE id = ${user.tenantId}`;
        if (!t?.retailer_enabled) throw new HTTPException(403, { message: "retailer tier is disabled" });
      }
      const [tCaps] = await tx<{ promise_days_cap: number }[]>`SELECT COALESCE(promise_days_cap, 5) AS promise_days_cap FROM tenants WHERE id = ${user.tenantId}`;
      const parentId = isActorReseller ? user.userId : (b.parentUserId ?? null);
      if (b.role !== "reseller" && !parentId) throw new HTTPException(400, { message: "Choose the reseller above this account" });
      const askedExtend = b.maxExtendDays ?? b.promiseDays;
      const roleResolved = parentId && b.role === "reseller" ? "sub_reseller" : b.role;
      let freeLimit = b.freeLineLimit;
      let extendMax = Math.min(askedExtend, tCaps?.promise_days_cap ?? 5);
      if (parentId) {
        const [par] = await tx<{ free_line_limit: number; max_extend_days: number }[]>`
          SELECT free_line_limit, max_extend_days FROM users
          WHERE id = ${parentId} AND role IN ('reseller', 'sub_reseller') AND deleted_at IS NULL`;
        if (!par) throw new HTTPException(400, { message: "Choose the reseller above this account" });
        freeLimit = Math.min(5, b.freeLineLimit, par.free_line_limit);
        extendMax = Math.min(5, askedExtend, par.max_extend_days);
      }
      const ownPromise = Math.min(extendMax, b.promiseDays);
      const canCreateDirect = user.role === "merchant" || user.permissions.has("resellers.manage");
      const effPanelStatus = isActorReseller && !canCreateDirect ? "pending" : "on";
      const effActive = isActorReseller && !canCreateDirect ? false : true;

      const [ins] = await tx<{ id: string }[]>`
        INSERT INTO users (
          tenant_id, parent_user_id, email, name, role, permissions, password_hash,
          billing_model, commission_percent, max_extend_days, promise_days, max_discount_paisa, free_line_limit,
          panel_status, active
        )
        VALUES (
          ${user.tenantId}, ${parentId}, ${b.email}, ${b.name}, ${roleResolved},
          '{}'::text[],
          ${pwHash},
          ${b.billingModel}, ${b.commissionPercent}, ${extendMax}, ${ownPromise}, ${takaToPaisa(b.maxDiscountTaka)}, ${freeLimit},
          ${effPanelStatus}, ${effActive}
        )
        RETURNING id`;
      const joinDate = b.joinDate ?? dhakaToday();
      const monthlyFeePaisa = takaToPaisa(b.monthlyFeeTaka);
      const joinPr = monthlyFeePaisa > 0 ? computeProRataFirstBill(monthlyFeePaisa, joinDate, 1) : null;
      const nextInvoiceDate = joinPr ? joinPr.nextBillDate : computeDateToDateRenewal(joinDate, null, 1);
      await tx`
        INSERT INTO reseller_profiles (
          user_id, tenant_id, phone, address, nid_number,
          doc_nid, doc_trade_license, doc_photo,
          perm_profile, perm_clients, perm_client_transfer, perm_login_as,
          use_own_gateway, has_own_mikrotik,
          is_mac_partner, perm_custom_client_id, client_id_custom_name, client_id_start,
          join_date, next_invoice_date, monthly_fee_paisa
        )
        VALUES (
          ${ins!.id}, ${user.tenantId}, ${b.phone ?? null}, ${b.address ?? null}, ${b.nidNumber ?? null},
          ${b.docNid}, ${b.docTradeLicense}, ${b.docPhoto},
          ${b.permProfile}, ${b.permClients}, ${b.permClientTransfer}, ${b.permLoginAs},
          ${b.useOwnGateway}, ${b.hasOwnMikrotik},
          ${b.isMacPartner}, ${b.permCustomClientId}, ${b.clientIdCustomName ?? null}, ${b.clientIdStart ?? null},
          ${joinDate}::date, ${nextInvoiceDate}::date, ${monthlyFeePaisa}
        )`;
      await applyResellerSetup(tx, user.tenantId, ins!.id, b, true);
      if (joinPr && joinPr.amountPaisa > 0) {
        await tx`
          INSERT INTO reseller_ledger (tenant_id, reseller_id, kind, amount_paisa, reason, actor_id)
          VALUES (${user.tenantId}, ${ins!.id}, 'invoice', ${joinPr.amountPaisa}, ${`Pro-rata join cycle (${joinPr.days}/${joinPr.monthDays} days): ${joinDate} to ${nextInvoiceDate}`}, ${user.userId})`;
      }
      await ensureResellerPrefix(tx, user.tenantId, ins!.id, b.clientIdCustomName?.trim() || b.name, Boolean(b.clientIdCustomName));
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "reseller.created",
        entity: "user",
        entityId: ins!.id,
        diff: {
          role: roleResolved, billingModel: b.billingModel, parentId, hasOwnMikrotik: b.hasOwnMikrotik,
          shareMode: b.shareMode ?? "none", sharePercent: b.sharePercent ?? 0, promiseDays: ownPromise,
        },
      });
      return ins!;
    }).catch((e: unknown) => {
      if (e && typeof e === "object" && "code" in e && e.code === "23505") {
        throw new HTTPException(409, { message: "email already exists" });
      }
      throw e;
    });

    return c.json(row, 201);
  },
);

resellers.post("/:id/approve", requirePermission("settings.manage"), async (c) => {
  const user = c.get("user");
  if (user.role !== "merchant") {
    throw new HTTPException(403, { message: "Only Merchant can approve pending sub-resellers" });
  }
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const r = await tx`
      UPDATE users SET panel_status = 'on', active = true
      WHERE id = ${id} AND role IN ('reseller', 'sub_reseller', 'retailer') AND panel_status = 'pending'`;
    if (!r.count) throw new HTTPException(404, { message: "Pending sub-reseller not found" });
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "reseller.approved",
      entity: "user",
      entityId: id,
    });
  });
  return c.json({ ok: true });
});

resellers.patch(
  "/:id",
  requirePermission("resellers.manage"),
  zValidator("json", z.object({
    name: z.string().trim().min(1).max(120).optional(),
    maxExtendDays: z.number().int().min(0).max(5).optional(),
    promiseDays: z.number().int().min(0).max(5).optional(),
    maxDiscountTaka: z.number().nonnegative().optional(),
    freeLineLimit: z.number().int().min(0).max(5).optional(),
    phone: z.string().trim().max(30).nullable().optional(),
    address: z.string().trim().max(300).nullable().optional(),
    nidNumber: z.string().trim().max(40).nullable().optional(),
    docNid: z.boolean().optional(),
    docTradeLicense: z.boolean().optional(),
    docPhoto: z.boolean().optional(),
    permEdit: z.boolean().optional(),
    permProfile: z.boolean().optional(),
    permBillingReports: z.boolean().optional(),
    permClients: z.boolean().optional(),
    permClientTransfer: z.boolean().optional(),
    permLoginAs: z.boolean().optional(),
    permCanAddOlt: z.boolean().optional(),
    useOwnGateway: z.boolean().optional(),
    hasOwnMikrotik: z.boolean().optional(),
    isMacPartner: z.boolean().optional(),
    permCustomClientId: z.boolean().optional(),
    clientIdCustomName: z.string().trim().max(60).nullable().optional(),
    clientIdStart: z.string().trim().max(30).nullable().optional(),
    allowedRouterId: z.string().uuid().nullable().optional(),
    allowedPackageIds: z.array(z.string().uuid()).optional(),
    allowedOltIds: z.array(z.string().uuid()).optional(),
    password: z.string().min(6).max(200).optional(),
    ...resellerSetupFields,
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const { password, ...b } = c.req.valid("json");
    const newHash = password ? await hashPassword(password) : null;
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [uCur] = await tx<{ name: string; max_extend_days: number; promise_days: number; parent_user_id: string | null }[]>`
        SELECT name, max_extend_days, COALESCE(promise_days, 0) AS promise_days, parent_user_id FROM users
        WHERE id = ${id} AND role IN ('reseller', 'sub_reseller', 'retailer') AND deleted_at IS NULL`;
      if (!uCur) throw new HTTPException(404, { message: "Reseller not found" });
      let capBound = 5;
      if (uCur.parent_user_id) {
        const [par] = await tx<{ max_extend_days: number }[]>`SELECT max_extend_days FROM users WHERE id = ${uCur.parent_user_id}`;
        if (par) capBound = Math.min(5, par.max_extend_days);
      } else {
        const [tc] = await tx<{ promise_days_cap: number }[]>`SELECT COALESCE(promise_days_cap, 5) AS promise_days_cap FROM tenants WHERE id = ${user.tenantId}`;
        if (tc) capBound = tc.promise_days_cap;
      }
      const askedCap = b.maxExtendDays ?? b.promiseDays;
      const nextCap = askedCap !== undefined ? Math.min(capBound, askedCap) : undefined;
      const nextPromise = b.promiseDays !== undefined ? Math.min(nextCap ?? uCur.max_extend_days, b.promiseDays) : undefined;

      await tx`
        UPDATE users
        SET name = COALESCE(${b.name ?? null}, name),
            max_extend_days = COALESCE(${nextCap ?? null}, max_extend_days),
            promise_days = COALESCE(${nextPromise ?? null}, promise_days),
            max_discount_paisa = COALESCE(${b.maxDiscountTaka !== undefined ? takaToPaisa(b.maxDiscountTaka) : null}, max_discount_paisa),
            free_line_limit = COALESCE(${b.freeLineLimit ?? null}, free_line_limit),
            password_hash = COALESCE(${newHash}, password_hash)
        WHERE id = ${id}`;
      if (newHash) await tx`DELETE FROM sessions WHERE user_id = ${id}`;
      await tx`
        INSERT INTO reseller_profiles (user_id, tenant_id) VALUES (${id}, ${user.tenantId}) ON CONFLICT (user_id) DO NOTHING`;
      await tx`
        UPDATE reseller_profiles
        SET phone = COALESCE(${b.phone ?? null}, phone),
            address = COALESCE(${b.address ?? null}, address),
            nid_number = COALESCE(${b.nidNumber ?? null}, nid_number),
            doc_nid = COALESCE(${b.docNid ?? null}, doc_nid),
            doc_trade_license = COALESCE(${b.docTradeLicense ?? null}, doc_trade_license),
            doc_photo = COALESCE(${b.docPhoto ?? null}, doc_photo),
            perm_profile = COALESCE(${b.permProfile ?? null}, perm_profile),
            perm_clients = COALESCE(${b.permClients ?? null}, perm_clients),
            perm_client_transfer = COALESCE(${b.permClientTransfer ?? null}, perm_client_transfer),
            perm_login_as = COALESCE(${b.permLoginAs ?? null}, perm_login_as),
            use_own_gateway = COALESCE(${b.useOwnGateway ?? null}, use_own_gateway),
            has_own_mikrotik = COALESCE(${b.hasOwnMikrotik ?? null}, has_own_mikrotik),
            is_mac_partner = COALESCE(${b.isMacPartner ?? null}, is_mac_partner),
            perm_custom_client_id = COALESCE(${b.permCustomClientId ?? null}, perm_custom_client_id),
            client_id_custom_name = CASE WHEN ${b.clientIdCustomName !== undefined} THEN ${b.clientIdCustomName ?? null} ELSE client_id_custom_name END,
            client_id_start = CASE WHEN ${b.clientIdStart !== undefined} THEN ${b.clientIdStart ?? null} ELSE client_id_start END,
            updated_at = now()
        WHERE user_id = ${id}`;
      await applyResellerSetup(tx, user.tenantId, id, b, false);
      // Existing clients keep their old IDs; update prefix ONLY for new future clients when custom name/name updates
      if (b.clientIdCustomName || (b.permCustomClientId && b.name)) {
        await ensureResellerPrefix(
          tx,
          user.tenantId,
          id,
          (b.clientIdCustomName ?? b.name ?? uCur.name).trim(),
          Boolean(b.clientIdCustomName || b.name),
        );
      }
      await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "reseller.updated", entity: "user", entityId: id, diff: { ...b, passwordChanged: Boolean(newHash) } });
    });
    return c.json({ ok: true });
  },
);

resellers.post(
  "/:id/collect-payment",
  requirePermission("resellers.manage"),
  zValidator("json", z.object({
    amountTaka: z.number().positive().max(100_000_000),
    method: z.enum(["cash", "bkash", "nagad", "bank"]).default("cash"),
    reason: z.string().trim().min(2).max(200).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    const amountPaisa = takaToPaisa(b.amountTaka);
    const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [bal] = await tx<{ b: string }[]>`
        SELECT COALESCE(SUM(CASE WHEN kind = 'invoice' THEN amount_paisa WHEN kind = 'payment' THEN -amount_paisa ELSE amount_paisa END), 0) AS b
        FROM reseller_ledger WHERE reseller_id = ${id}`;
      const dueBefore = Number(bal?.b ?? 0);
      const ledgerNote = `${b.reason ?? "Reseller due payment collected"} [${b.method} · Received By: ${user.name}]`;
      await tx`
        INSERT INTO reseller_ledger (tenant_id, reseller_id, kind, amount_paisa, reason, actor_id)
        VALUES (${user.tenantId}, ${id}, 'payment', ${amountPaisa}, ${ledgerNote}, ${user.userId})`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "reseller.payment_collected",
        entity: "user",
        entityId: id,
        diff: { amountTaka: b.amountTaka, method: b.method, receivedBy: user.name, dueBeforePaisa: dueBefore, newDuePaisa: Math.max(0, dueBefore - amountPaisa) },
      });
      return { ok: true, method: b.method, receivedBy: user.name, dueBeforePaisa: dueBefore, newDuePaisa: Math.max(0, dueBefore - amountPaisa) };
    });
    return c.json(out, 201);
  },
);

resellers.patch(
  "/:id/panel-status",
  requirePermission("resellers.manage"),
  zValidator("json", z.object({ panelStatus: z.enum(["on", "off"]) })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const { panelStatus } = c.req.valid("json");
    // Non-payment turns PANEL OFF only; end users are NEVER disconnected
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await tx`UPDATE users SET panel_status = ${panelStatus}, active = ${panelStatus === "on"}
        WHERE id = ${id} AND role IN ('reseller', 'sub_reseller', 'retailer') AND deleted_at IS NULL`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "reseller.panel_toggled",
        entity: "user",
        entityId: id,
        diff: { panelStatus },
      });
    });
    return c.json({ ok: true, panelStatus });
  },
);

resellers.post(
  "/:id/ledger",
  requirePermission("resellers.manage"),
  zValidator("json", z.object({
    kind: z.enum(["invoice", "payment", "adjustment"]),
    amountTaka: z.number(),
    reason: z.string().trim().min(2).max(200),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await tx`
        INSERT INTO reseller_ledger (tenant_id, reseller_id, kind, amount_paisa, reason, actor_id)
        VALUES (${user.tenantId}, ${id}, ${b.kind}, ${takaToPaisa(Math.abs(b.amountTaka)) * (b.amountTaka < 0 ? -1 : 1)}, ${b.reason}, ${user.userId})`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: `reseller.${b.kind}`,
        entity: "user",
        entityId: id,
        diff: { amountTaka: b.amountTaka, reason: b.reason },
      });
    });
    return c.json({ ok: true }, 201);
  },
);

resellers.get("/:id/ledger", requirePermission("resellers.view"), async (c) => {
  const id = c.req.param("id");
  const user = c.get("user");
  const items = await tenantTx(c.get("deps").sql, user, async (tx) => {
    // A reseller reads its own account and the accounts right below it.
    if (isResellerRole(user.role) && id !== user.userId) {
      const [child] = await tx`SELECT 1 FROM users WHERE id = ${id} AND parent_user_id = ${user.userId}`;
      if (!child) throw new HTTPException(403, { message: "Forbidden: not your reseller" });
    }
    return tx`
    SELECT id, kind, amount_paisa AS "amountPaisa", reason, created_at AS "createdAt"
    FROM reseller_ledger WHERE reseller_id = ${id} ORDER BY created_at DESC LIMIT 5000`;
  });
  return c.json({ items });
});

resellers.post(
  "/:id/transfer-clients",
  requirePermission("resellers.manage"),
  zValidator("json", z.object({
    clientIds: z.array(z.string().uuid()).min(1).max(500),
    reason: z.string().trim().min(2).max(200),
  })),
  async (c) => {
    const user = c.get("user");
    const targetResellerId = c.req.param("id");
    const b = c.req.valid("json");
    const count = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [target] = await tx<{ role: string; parent_user_id: string | null }[]>`
        SELECT role, parent_user_id FROM users
        WHERE id = ${targetResellerId} AND role IN ('reseller', 'sub_reseller', 'retailer') AND deleted_at IS NULL`;
      if (!target) throw new HTTPException(404, { message: "Reseller not found" });
      const below = target.role !== "reseller";
      const res = await tx`
        UPDATE clients
        SET reseller_id = ${below ? target.parent_user_id : targetResellerId}, sub_reseller_id = ${below ? targetResellerId : null}, version = version + 1
        WHERE id = ANY(${b.clientIds}::uuid[]) AND deleted_at IS NULL
        RETURNING id`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "reseller.clients_transferred",
        entity: "user",
        entityId: targetResellerId,
        diff: { count: res.length, reason: b.reason },
      });
      return res.length;
    });
    return c.json({ ok: true, transferred: count });
  },
);

resellers.post(
  "/:id/pro-rata-invoice",
  requirePermission("resellers.manage"),
  zValidator("json", z.object({
    amountTaka: z.number().positive().max(10_000_000).optional(),
    joinDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    reason: z.string().trim().max(200).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const b = c.req.valid("json");
    const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [rp] = await tx<{
        join_date: string;
        next_invoice_date: string | null;
        monthly_fee_paisa: string;
      }[]>`
        SELECT to_char(COALESCE(join_date, CURRENT_DATE), 'YYYY-MM-DD') AS join_date,
               to_char(next_invoice_date, 'YYYY-MM-DD') AS next_invoice_date,
               COALESCE(monthly_fee_paisa, 0)::text AS monthly_fee_paisa
        FROM reseller_profiles WHERE user_id = ${id}`;
      const start = b.joinDate ?? rp?.join_date ?? dhakaToday();
      const monthlyFeePaisa = b.amountTaka !== undefined ? takaToPaisa(b.amountTaka) : Number(rp?.monthly_fee_paisa ?? 0);
      if (monthlyFeePaisa <= 0) throw new HTTPException(400, { message: "Monthly fee amount must be greater than 0" });
      const pr = computeProRataFirstBill(monthlyFeePaisa, start, 1);
      const end = pr.nextBillDate;
      const amtPaisa = Math.round(pr.amountPaisa / 100) * 100;
      if (amtPaisa <= 0) throw new HTTPException(400, { message: "Pro-rata invoice amount must be greater than 0" });
      await tx`
        INSERT INTO reseller_ledger (tenant_id, reseller_id, kind, amount_paisa, reason, actor_id)
        VALUES (${user.tenantId}, ${id}, 'invoice', ${amtPaisa}, ${b.reason ?? `Pro-rata reseller bill (${pr.days}/${pr.monthDays} days: ${start} -> ${end})`}, ${user.userId})`;
      await tx`
        UPDATE reseller_profiles
        SET join_date = COALESCE(${b.joinDate ?? null}::date, join_date),
            next_invoice_date = ${end}::date,
            monthly_fee_paisa = ${monthlyFeePaisa}
        WHERE user_id = ${id}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "reseller.pro_rata_invoiced",
        entity: "user",
        entityId: id,
        diff: { start, end, daysCharged: pr.days, monthDays: pr.monthDays, monthlyFeePaisa, amountPaisa: amtPaisa },
      });
      return {
        ok: true,
        periodStart: start,
        periodEnd: end,
        daysCharged: pr.days,
        monthDays: pr.monthDays,
        monthlyFeePaisa,
        amountPaisa: amtPaisa,
      };
    });
    return c.json(out, 201);
  },
);

resellers.patch(
  "/:id/extend-date",
  requirePermission("resellers.manage"),
  zValidator("json", z.object({
    extendToDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    note: z.string().trim().max(200).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    if (user.role !== "merchant") {
      throw new HTTPException(403, { message: "Only Merchant can extend reseller billing date" });
    }
    const id = c.req.param("id");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await tx`
        INSERT INTO reseller_profiles (user_id, tenant_id, next_invoice_date, extended_until)
        VALUES (${id}, ${user.tenantId}, ${b.extendToDate}::date, ${b.extendToDate}::date)
        ON CONFLICT (user_id) DO UPDATE
          SET next_invoice_date = ${b.extendToDate}::date,
              extended_until = ${b.extendToDate}::date`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "reseller.date_extended",
        entity: "user",
        entityId: id,
        diff: { extendToDate: b.extendToDate, note: b.note ?? null },
      });
    });
    return c.json({ ok: true, extendedUntil: b.extendToDate });
  },
);

resellers.post("/:id/impersonate", requirePermission("resellers.manage"), async (c) => {
  const user = c.get("user");
  if (user.role !== "merchant") {
    throw new HTTPException(403, { message: "Only Merchant can login as Reseller" });
  }
  const targetId = c.req.param("id");
  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [target] = await tx<{ id: string; name: string; role: string; perm_login_as: boolean; active: boolean }[]>`
      SELECT u.id, u.name, u.role, COALESCE(rp.perm_login_as, true) AS perm_login_as, u.active
      FROM users u LEFT JOIN reseller_profiles rp ON rp.user_id = u.id
      WHERE u.id = ${targetId} AND u.role IN ('reseller', 'sub_reseller', 'retailer')`;
    if (!target || !target.active) throw new HTTPException(404, { message: "Reseller not found" });
    if (!target.perm_login_as) throw new HTTPException(403, { message: "Login-as-Reseller disabled for this reseller" });

    const { token, hash } = newSessionToken();
    const expires = new Date(Date.now() + 4 * 3_600_000);
    await tx`
      INSERT INTO sessions (tenant_id, user_id, token_hash, expires_at, ip_address, user_agent, impersonator_user_id)
      VALUES (${user.tenantId}, ${target.id}, ${hash}, ${expires}, '127.0.0.1'::inet, 'impersonation', ${user.userId})`;
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "reseller.impersonated",
      entity: "user",
      entityId: target.id,
      diff: { resellerName: target.name, role: target.role, byMerchant: user.name },
    });
    return { token, expires, reseller: { id: target.id, name: target.name, role: target.role } };
  });

  setCookie(c, SESSION_COOKIE, out.token, {
    httpOnly: true,
    secure: false,
    sameSite: "Lax",
    path: "/",
    expires: out.expires,
  });
  return c.json({ ok: true, reseller: out.reseller });
});

resellers.delete("/:id", requirePermission("resellers.manage"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [cnt] = await tx<{ c: string }[]>`SELECT COUNT(*) AS c FROM clients WHERE (reseller_id = ${id} OR sub_reseller_id = ${id}) AND deleted_at IS NULL`;
    if (Number(cnt?.c ?? 0) > 0) throw new HTTPException(409, { message: "reseller still has active clients" });
    const [child] = await tx`SELECT 1 FROM users WHERE parent_user_id = ${id} AND deleted_at IS NULL LIMIT 1`;
    if (child) throw new CodedError(409, "reseller_has_subs", "Delete the sub-resellers of this reseller first");
    const [bal] = await tx<{ b: string }[]>`
      SELECT COALESCE(SUM(CASE WHEN kind = 'invoice' THEN amount_paisa WHEN kind = 'payment' THEN -amount_paisa ELSE amount_paisa END), 0) AS b
      FROM reseller_ledger WHERE reseller_id = ${id}`;
    if (Number(bal?.b ?? 0) !== 0) throw new HTTPException(409, { message: "reseller balance must be 0 before deleting" });
    const r = await tx`
      UPDATE users SET active = false, deleted_at = now()
      WHERE id = ${id} AND role IN ('reseller', 'sub_reseller', 'retailer') AND deleted_at IS NULL`;
    if (!r.count) throw new HTTPException(404, { message: "Reseller not found" });
    await tx`DELETE FROM sessions WHERE user_id = ${id}`;
    await appendActivity(tx, user.tenantId, { actorId: user.userId, action: "reseller.deleted", entity: "user", entityId: id });
  });
  return c.json({ ok: true });
});
