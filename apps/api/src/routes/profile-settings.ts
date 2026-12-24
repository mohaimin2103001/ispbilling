import { decrypt, encrypt, hashPassword, sha256Hex, verifyPassword } from "@isp/crypto";
import { appendActivity, DEFAULT_THRESHOLDS, enqueue, getEntitlements, keepDeleted, listPlans, sendTelegramBotMessage, tenantTx } from "@isp/db";
import { planMonthlyPaisa } from "@isp/domain";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { CodedError } from "../lib/errors.js";
import { isPicture, PAY_METHODS } from "../lib/payment-methods.js";
import { requireAnyPermission, requirePermission } from "../middleware.js";
import { tenantDek } from "../secrets.js";

export const profileSettings = new Hono<AppEnv>();

async function ensureProfileRow(tx: any, tenantId: string, userId: string) {
  const [existing] = await tx`SELECT tenant_id FROM merchant_profiles WHERE tenant_id = ${tenantId}`;
  if (!existing) {
    const [u] = await tx`SELECT name, email FROM users WHERE id = ${userId}`;
    const [t] = await tx`SELECT name FROM tenants WHERE id = ${tenantId}`;
    await tx`
      INSERT INTO merchant_profiles (tenant_id, personal_name, email, company_name)
      VALUES (${tenantId}, ${u?.name ?? ""}, ${u?.email ?? ""}, ${t?.name ?? ""})
      ON CONFLICT (tenant_id) DO NOTHING`;
  }
}

/* ───────── A. Merchant Profile ───────── */

profileSettings.get("/profile", requirePermission("settings.view"), async (c) => {
  const user = c.get("user");
  const data = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await ensureProfileRow(tx, user.tenantId, user.userId);
    // NEVER select nid_enc or nid_doc_enc
    const [p] = await tx<Record<string, unknown>[]>`
      SELECT personal_name AS "personalName", photo_data_url AS "photoDataUrl",
             mobile, email, division, district, thana, nid_last4 AS "nidLast4",
             company_name AS "companyName", logo_data_url AS "logoDataUrl",
             trade_licence AS "tradeLicence", business_address AS "businessAddress",
             support_phone AS "supportPhone", support_whatsapp AS "supportWhatsapp",
             support_hours AS "supportHours",
             COALESCE(brand_color, '#0f9d58') AS "brandColor",
             custom_domain AS "customDomain", subdomain_slug AS "subdomainSlug"
      FROM merchant_profiles WHERE tenant_id = ${user.tenantId}`;

    const [cnt] = await tx<{ c: string }[]>`
      SELECT COUNT(*) AS c FROM clients WHERE deleted_at IS NULL AND is_inactive = false`;
    const ent = (await getEntitlements(tx, user.tenantId))!;
    const [tfa] = await tx<{ enabled: boolean }[]>`
      SELECT enabled FROM user_2fa WHERE user_id = ${user.userId}`;
    const platformPayments = await tx`
      SELECT id, amount_paisa AS "amountPaisa", description, status, paid_at AS "paidAt"
      FROM platform_payments ORDER BY created_at DESC LIMIT 20`;

    return {
      profile: { ...p!, planName: ent.planName, clientLimit: ent.clientLimit, nextPaymentDate: user.role === "merchant" ? ent.endsAt : null } as Record<string, unknown>,
      usedClients: Number(cnt?.c ?? 0),
      effectiveClientLimit: ent.clientLimit,
      twoFaEnabled: Boolean(tfa?.enabled),
      platformPayments,
    };
  });

  const pr = data.profile;
  const missingFields: string[] = [];
  if (!pr["personalName"]) missingFields.push("personalName");
  if (!pr["mobile"]) missingFields.push("mobile");
  if (!pr["nidLast4"]) missingFields.push("nid");
  if (!pr["companyName"]) missingFields.push("companyName");
  if (!pr["logoDataUrl"]) missingFields.push("logo");
  if (!pr["supportPhone"]) missingFields.push("supportPhone");
  const completenessPercent = Math.round(((6 - missingFields.length) / 6) * 100);

  return c.json({
    ...data,
    completeness: { missingFields, completenessPercent },
  });
});

profileSettings.patch(
  "/profile/personal",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    personalName: z.string().trim().min(1).max(120).optional(),
    photoDataUrl: z.string().max(2_000_000).nullable().optional(),
    division: z.string().max(80).nullable().optional(),
    district: z.string().max(80).nullable().optional(),
    thana: z.string().max(80).nullable().optional(),
    nidNumber: z.string().trim().min(10).max(20).optional(),
    nidDocBase64: z.string().min(10).max(4_000_000).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    if (user.role !== "merchant") {
      throw new HTTPException(403, { message: "Only Merchant can update Invoice settings" });
    }
    const b = c.req.valid("json");
    if ((b.nidNumber && !b.nidDocBase64) || (!b.nidNumber && b.nidDocBase64)) {
      throw new HTTPException(400, { message: "changing NID requires both nidNumber and nidDocBase64 upload" });
    }

    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await ensureProfileRow(tx, user.tenantId, user.userId);
      let nidEnc: Buffer | null = null;
      let nidLast4: string | null = null;
      let nidDocEnc: Buffer | null = null;

      if (b.nidNumber && b.nidDocBase64) {
        const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
        nidEnc = encrypt(b.nidNumber, dek);
        nidLast4 = b.nidNumber.slice(-4);
        nidDocEnc = encrypt(b.nidDocBase64, dek);
      }

      await tx`
        UPDATE merchant_profiles SET
          personal_name = COALESCE(${b.personalName ?? null}, personal_name),
          photo_data_url = COALESCE(${b.photoDataUrl ?? null}, photo_data_url),
          division = COALESCE(${b.division ?? null}, division),
          district = COALESCE(${b.district ?? null}, district),
          thana = COALESCE(${b.thana ?? null}, thana),
          nid_enc = COALESCE(${nidEnc}, nid_enc),
          nid_last4 = COALESCE(${nidLast4}, nid_last4),
          nid_doc_enc = COALESCE(${nidDocEnc}, nid_doc_enc),
          updated_at = now()
        WHERE tenant_id = ${user.tenantId}`;

      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "profile.personal_updated",
        entity: "merchant_profile",
        entityId: user.tenantId,
        diff: {
          personalName: b.personalName,
          division: b.division,
          district: b.district,
          thana: b.thana,
          nidUpdated: Boolean(nidLast4),
        },
      });
    });
    return c.json({ ok: true });
  },
);

profileSettings.post(
  "/profile/otp/request",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    targetType: z.enum(["mobile", "email"]),
    targetValue: z.string().trim().min(4).max(120),
  })),
  async (c) => {
    const user = c.get("user");
    if (user.role !== "merchant") {
      throw new HTTPException(403, { message: "Only Merchant can update Invoice settings" });
    }
    const b = c.req.valid("json");
    const code = String(Math.floor(100_000 + Math.random() * 900_000));
    const codeHash = sha256Hex(code);

    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await tx`
        INSERT INTO otp_verifications (tenant_id, user_id, target_type, target_value, code_hash, expires_at)
        VALUES (${user.tenantId}, ${user.userId}, ${b.targetType}, ${b.targetValue}, ${codeHash}, now() + interval '10 minutes')`;
      if (b.targetType === "mobile") {
        await enqueue(tx, user.tenantId, "notify.sms", { template: "otp_verify", phone: b.targetValue });
      }
    });

    // In non-production, return devOtp so tests/local verification can complete without an SMS gateway
    const isProd = process.env.NODE_ENV === "production";
    return c.json({ ok: true, ...(isProd ? {} : { devOtp: code }) }, 201);
  },
);

profileSettings.post(
  "/profile/otp/verify",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    targetType: z.enum(["mobile", "email"]),
    targetValue: z.string().trim().min(4).max(120),
    code: z.string().trim().length(6),
  })),
  async (c) => {
    const user = c.get("user");
    if (user.role !== "merchant") {
      throw new HTTPException(403, { message: "Only Merchant can update Invoice settings" });
    }
    const b = c.req.valid("json");
    const codeHash = sha256Hex(b.code);

    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await ensureProfileRow(tx, user.tenantId, user.userId);
      const [otp] = await tx<{ id: string }[]>`
        SELECT id FROM otp_verifications
        WHERE user_id = ${user.userId} AND target_type = ${b.targetType}
          AND target_value = ${b.targetValue} AND code_hash = ${codeHash}
          AND verified_at IS NULL AND expires_at > now()
        ORDER BY created_at DESC LIMIT 1`;
      if (!otp) throw new HTTPException(400, { message: "invalid or expired otp" });

      await tx`UPDATE otp_verifications SET verified_at = now() WHERE id = ${otp.id}`;
      if (b.targetType === "mobile") {
        await tx`UPDATE merchant_profiles SET mobile = ${b.targetValue}, updated_at = now() WHERE tenant_id = ${user.tenantId}`;
      } else {
        await tx`UPDATE merchant_profiles SET email = ${b.targetValue}, updated_at = now() WHERE tenant_id = ${user.tenantId}`;
        await tx`UPDATE users SET email = ${b.targetValue} WHERE id = ${user.userId}`;
      }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: `profile.${b.targetType}_changed`,
        entity: "merchant_profile",
        entityId: user.tenantId,
        diff: { targetType: b.targetType, newValue: b.targetValue },
      });
    });

    return c.json({ ok: true });
  },
);

profileSettings.post(
  "/profile/change-password",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    currentPassword: z.string().min(1),
    newPassword: z.string().min(10).max(200),
  })),
  async (c) => {
    const user = c.get("user");
    if (user.role !== "merchant") {
      throw new HTTPException(403, { message: "Only Merchant can update Invoice settings" });
    }
    const b = c.req.valid("json");
    const newHash = await hashPassword(b.newPassword);

    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [u] = await tx<{ password_hash: string }[]>`SELECT password_hash FROM users WHERE id = ${user.userId}`;
      if (!u || !(await verifyPassword(b.currentPassword, u.password_hash))) {
        throw new HTTPException(403, { message: "current password is incorrect" });
      }
      await tx`UPDATE users SET password_hash = ${newHash} WHERE id = ${user.userId}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "profile.password_changed",
        entity: "user",
        entityId: user.userId,
      });
    });

    return c.json({ ok: true });
  },
);

profileSettings.patch(
  "/profile/business",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    companyName: z.string().trim().min(1).max(120).optional(),
    logoDataUrl: z.string().max(2_000_000).nullable().optional(),
    tradeLicence: z.string().max(120).nullable().optional(),
    businessAddress: z.string().max(300).nullable().optional(),
    supportPhone: z.string().max(32).nullable().optional(),
    supportWhatsapp: z.string().max(32).nullable().optional(),
    supportHours: z.string().max(120).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    if (user.role !== "merchant") {
      throw new HTTPException(403, { message: "Only Merchant can update Invoice settings" });
    }
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await ensureProfileRow(tx, user.tenantId, user.userId);
      await tx`
        UPDATE merchant_profiles SET
          company_name = COALESCE(${b.companyName ?? null}, company_name),
          logo_data_url = COALESCE(${b.logoDataUrl ?? null}, logo_data_url),
          trade_licence = COALESCE(${b.tradeLicence ?? null}, trade_licence),
          business_address = COALESCE(${b.businessAddress ?? null}, business_address),
          support_phone = COALESCE(${b.supportPhone ?? null}, support_phone),
          support_whatsapp = COALESCE(${b.supportWhatsapp ?? null}, support_whatsapp),
          support_hours = COALESCE(${b.supportHours ?? null}, support_hours),
          updated_at = now()
        WHERE tenant_id = ${user.tenantId}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "profile.business_updated",
        entity: "merchant_profile",
        entityId: user.tenantId,
        diff: { companyName: b.companyName, supportPhone: b.supportPhone },
      });
    });
    return c.json({ ok: true });
  },
);

/** Client App & Expire Page data (support info, logo, and active Send Money numbers). */
profileSettings.get("/client-app/info", requirePermission("settings.view"), async (c) => {
  const user = c.get("user");
  const data = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await ensureProfileRow(tx, user.tenantId, user.userId);
    const [biz] = await tx`
      SELECT company_name AS "companyName", logo_data_url AS "logoDataUrl",
             support_phone AS "supportPhone", support_whatsapp AS "supportWhatsapp",
             support_hours AS "supportHours",
             invoice_show_logo AS "invoiceShowLogo", invoice_show_address AS "invoiceShowAddress",
             invoice_show_mobile AS "invoiceShowMobile", invoice_footer_note AS "invoiceFooterNote",
             vat_percent AS "vatPercent", business_address AS "businessAddress"
      FROM merchant_profiles WHERE tenant_id = ${user.tenantId}`;
    const sendMoneyNumbers = await tx`
      SELECT id, provider, phone_number AS "phoneNumber", label
      FROM send_money_numbers WHERE active = true ORDER BY provider, phone_number`;
    return { business: biz, sendMoneyNumbers };
  });
  return c.json(data);
});

/* ───────── B. Settings (Invoice, Payment, Currency/Language, Extra Services) ───────── */

profileSettings.get("/settings/invoice", requireAnyPermission("settings.view", "billing.collect"), async (c) => {
  const user = c.get("user");
  const [row] = await tenantTx(c.get("deps").sql, user, async (tx) => {
    if (user.role === "merchant") {
      await ensureProfileRow(tx, user.tenantId, user.userId);
    }
    return tx`
      SELECT COALESCE(mp.invoice_show_logo, true) AS "showLogo",
             COALESCE(mp.invoice_show_address, true) AS "showAddress",
             COALESCE(mp.invoice_show_mobile, true) AS "showMobile",
             COALESCE(mp.invoice_footer_note, '') AS "footerNote",
             COALESCE(mp.vat_enabled, false) AS "vatEnabled",
             COALESCE(mp.vat_percent, 0)::float AS "vatPercent",
             COALESCE(t.partial_due_cap_paisa, 20000)::bigint AS "partialDueCapPaisa"
      FROM tenants t
      LEFT JOIN merchant_profiles mp ON mp.tenant_id = t.id
      WHERE t.id = ${user.tenantId}`;
  });
  return c.json({
    ...row,
    partialDueCapPaisa: Number(row?.partialDueCapPaisa ?? 20000),
  });
});

profileSettings.patch(
  "/settings/invoice",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    showLogo: z.boolean().optional(),
    showAddress: z.boolean().optional(),
    showMobile: z.boolean().optional(),
    footerNote: z.string().max(300).optional(),
    vatEnabled: z.boolean().optional(),
    vatPercent: z.number().min(0).max(100).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    if (user.role !== "merchant") {
      throw new HTTPException(403, { message: "Only Merchant can update Invoice settings" });
    }
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await ensureProfileRow(tx, user.tenantId, user.userId);
      await tx`
        UPDATE merchant_profiles SET
          invoice_show_logo = COALESCE(${b.showLogo ?? null}, invoice_show_logo),
          invoice_show_address = COALESCE(${b.showAddress ?? null}, invoice_show_address),
          invoice_show_mobile = COALESCE(${b.showMobile ?? null}, invoice_show_mobile),
          invoice_footer_note = COALESCE(${b.footerNote ?? null}, invoice_footer_note),
          vat_enabled = COALESCE(${b.vatEnabled ?? null}, vat_enabled),
          vat_percent = COALESCE(${b.vatPercent ?? null}, vat_percent),
          updated_at = now()
        WHERE tenant_id = ${user.tenantId}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "settings.invoice_updated",
        entity: "merchant_profile",
        entityId: user.tenantId,
        diff: b,
      });
    });
    return c.json({ ok: true });
  },
);

profileSettings.get("/settings/locale", requirePermission("settings.view"), async (c) => {
  const user = c.get("user");
  const items = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await ensureProfileRow(tx, user.tenantId, user.userId);
    const [row] = await tx`
      SELECT currency, symbol_position AS "symbolPosition", decimal_places AS "decimalPlaces",
             default_lang AS "defaultLang", country, timezone
      FROM merchant_profiles WHERE tenant_id = ${user.tenantId}`;
    return row;
  });
  return c.json(items);
});

profileSettings.patch(
  "/settings/locale",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    currency: z.string().trim().min(3).max(8).optional(),
    symbolPosition: z.enum(["before", "after"]).optional(),
    decimalPlaces: z.union([z.literal(0), z.literal(2)]).optional(),
    defaultLang: z.enum(["bn", "en"]).optional(),
    country: z.string().trim().min(2).max(80).optional(),
    timezone: z.string().trim().min(3).max(64).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    if (user.role !== "merchant") {
      throw new HTTPException(403, { message: "Only Merchant can update Invoice settings" });
    }
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await ensureProfileRow(tx, user.tenantId, user.userId);
      await tx`
        UPDATE merchant_profiles SET
          currency = COALESCE(${b.currency ?? null}, currency),
          symbol_position = COALESCE(${b.symbolPosition ?? null}, symbol_position),
          decimal_places = COALESCE(${b.decimalPlaces ?? null}, decimal_places),
          default_lang = COALESCE(${b.defaultLang ?? null}, default_lang),
          country = COALESCE(${b.country ?? null}, country),
          timezone = COALESCE(${b.timezone ?? null}, timezone),
          updated_at = now()
        WHERE tenant_id = ${user.tenantId}`;
    });
    return c.json({ ok: true });
  },
);

profileSettings.get("/settings/payment", requirePermission("settings.view"), async (c) => {
  const user = c.get("user");
  const data = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [tAccess] = await tx<{ gateway_access_enabled: boolean; pay_system_access_enabled: boolean }[]>`
      SELECT gateway_access_enabled, pay_system_access_enabled FROM tenants WHERE id = ${user.tenantId}`;
    const saved = await tx<{ provider: string; enabled: boolean; sandbox: boolean; fee: string; credentials_enc: Buffer | null; name: string | null; number: string | null; instructions: string | null; qr: string | null; updatedAt: string }[]>`
      SELECT provider, enabled, sandbox, COALESCE(fee_percent, 0)::text AS fee, credentials_enc, account_name AS name, account_number AS number,
             instructions, qr_data_url AS qr, updated_at AS "updatedAt" FROM payment_gateways`;
    const dek = saved.some((g) => g.credentials_enc) ? await tenantDek(tx, user.tenantId, c.get("deps").kek) : null;
    // Of the keys only the names go out, never a value or a piece of one.
    const gateways = Object.entries(PAY_METHODS).map(([provider, m]) => {
      const g = saved.find((x) => x.provider === provider);
      const has = g?.credentials_enc ? openCredentials(g.credentials_enc, dek!) : {};
      const savedKeys = [...m.needs, ...(m.optional ?? [])].filter((k) => (k === "qr" ? g?.qr : k === "accountNumber" ? g?.number : has[k]));
      return {
        provider, kind: m.kind, needs: m.needs, optional: m.optional ?? [], added: Boolean(g),
        enabled: g?.enabled ?? false, sandbox: g?.sandbox ?? true, feePercent: Number(g?.fee ?? 0),
        savedKeys, complete: m.needs.every((k) => savedKeys.includes(k)),
        accountName: g?.name ?? null, accountNumber: g?.number ?? null, instructions: g?.instructions ?? null, qrDataUrl: g?.qr ?? null,
        updatedAt: g?.updatedAt ?? null,
      };
    });
    const [phones] = await tx<{ n: number; heard: string | null }[]>`
      SELECT (SELECT count(*)::int FROM pay_system_devices) AS n,
             (SELECT max(created_at) FROM incoming_transfers WHERE channel = 'pay_system') AS heard`;

    const sendMoneyNumbers = await tx`
      SELECT s.id, s.provider, s.phone_number AS "phoneNumber", s.label,
             s.pay_system_device_id AS "paySystemDeviceId", d.device_name AS "deviceName",
             s.active, s.created_at AS "createdAt"
      FROM send_money_numbers s
      LEFT JOIN pay_system_devices d ON d.id = s.pay_system_device_id
      ORDER BY s.provider, s.phone_number`;
    return {
      gatewayAccessEnabled: tAccess?.gateway_access_enabled ?? true,
      paySystemAccessEnabled: tAccess?.pay_system_access_enabled ?? true,
      gateways,
      sendMoneyNumbers,
      /** Send Money is matched by itself only when the Pay System is on and has been set up for this merchant. */
      autoMatch: { on: (tAccess?.pay_system_access_enabled ?? true) && (phones!.n > 0 || phones!.heard !== null), lastAt: phones!.heard },
    };
  });
  return c.json(data);
});

const openCredentials = (blob: Buffer, dek: Buffer): Record<string, string> => {
  try {
    return JSON.parse(decrypt(blob, dek).toString("utf8")) as Record<string, string>;
  } catch {
    return {};
  }
};
const payOwner = (user: { role: string }) => {
  if (user.role !== "merchant") throw new CodedError(403, "merchant_only", "Only the merchant can change payment methods");
};
const payMethod = (provider: string) => {
  const m = Object.hasOwn(PAY_METHODS, provider) ? PAY_METHODS[provider]! : null;
  if (!m) throw new CodedError(404, "not_found", "Not found");
  return m;
};

profileSettings.put(
  "/settings/payment/gateway/:provider",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    enabled: z.boolean(),
    sandbox: z.boolean().optional(),
    feePercent: z.number().min(0).max(100).optional(),
    /** Only what was typed now. A key that is left out or empty stays as it was saved. */
    credentials: z.record(z.string().max(40), z.string().trim().max(5000)).optional(),
    accountName: z.string().trim().max(80).optional(),
    accountNumber: z.string().trim().max(30).regex(/^[0-9+ -]*$/).optional(),
    instructions: z.string().trim().max(500).optional(),
    qrDataUrl: z.string().max(700_000).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    payOwner(user);
    const provider = c.req.param("provider");
    const m = payMethod(provider);
    const b = c.req.valid("json");
    if (b.qrDataUrl && !isPicture(b.qrDataUrl)) throw new CodedError(400, "pg_qr_type", "The QR must be a PNG, JPG or WebP picture under 500 KB");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [tAccess] = await tx<{ allowed: boolean }[]>`SELECT gateway_access_enabled AS allowed FROM tenants WHERE id = ${user.tenantId}`;
      if (m.kind === "online" && !tAccess!.allowed) throw new CodedError(403, "pg_no_access", "Online payment is not enabled for your account");
      const [old] = await tx<{ sandbox: boolean; fee: string; credentials_enc: Buffer | null; name: string | null; number: string | null; instructions: string | null; qr: string | null }[]>`
        SELECT sandbox, fee_percent::text AS fee, credentials_enc, account_name AS name, account_number AS number, instructions, qr_data_url AS qr
        FROM payment_gateways WHERE provider = ${provider} FOR UPDATE`;
      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      const keys = old?.credentials_enc ? openCredentials(old.credentials_enc, dek) : {};
      const typed = Object.entries(b.credentials ?? {}).filter(([k, v]) => v && m.kind === "online" && [...m.needs, ...(m.optional ?? [])].includes(k));
      for (const [k, v] of typed) keys[k] = v;
      const now = {
        name: b.accountName ?? old?.name ?? "", number: b.accountNumber ?? old?.number ?? "",
        instructions: b.instructions ?? old?.instructions ?? "", qr: b.qrDataUrl === undefined ? old?.qr ?? null : b.qrDataUrl,
      };
      const missing = m.needs.filter((k) => !(k === "qr" ? now.qr : k === "accountNumber" ? now.number : keys[k]));
      if (b.enabled && missing.length) throw new CodedError(422, "pg_incomplete", "Fill in everything this method needs before turning it on");
      const enc = Object.keys(keys).length ? encrypt(JSON.stringify(keys), dek) : null;
      await tx`
        INSERT INTO payment_gateways (tenant_id, provider, enabled, sandbox, fee_percent, fee_borne_by, credentials_enc, account_name, account_number, instructions, qr_data_url)
        VALUES (${user.tenantId}, ${provider}, ${b.enabled}, ${b.sandbox ?? old?.sandbox ?? true}, ${b.feePercent ?? Number(old?.fee ?? 0)}, 'merchant', ${enc},
                ${now.name || null}, ${now.number || null}, ${now.instructions || null}, ${now.qr})
        ON CONFLICT (tenant_id, provider) DO UPDATE SET
          enabled = EXCLUDED.enabled, sandbox = EXCLUDED.sandbox, fee_percent = EXCLUDED.fee_percent, credentials_enc = EXCLUDED.credentials_enc,
          account_name = EXCLUDED.account_name, account_number = EXCLUDED.account_number, instructions = EXCLUDED.instructions,
          qr_data_url = EXCLUDED.qr_data_url, updated_at = now()`;
      // Which keys changed is worth knowing; what they are is not written down.
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId, action: "settings.gateway_updated", entity: "payment_gateway", entityId: provider,
        diff: {
          enabled: b.enabled, keysChanged: typed.map(([k]) => k),
          ...(now.number !== (old?.number ?? "") ? { accountNumber: now.number } : {}), ...(now.qr !== (old?.qr ?? null) ? { qrChanged: true } : {}),
        },
      });
    });
    return c.json({ ok: true });
  },
);

profileSettings.get("/settings/client-id", requirePermission("settings.view"), async (c) => {
  const user = c.get("user");
  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [t] = await tx<{
      client_id_start: string;
      client_id_mode: string;
      client_id_pppoe_allowed: boolean;
      promise_days_cap: number;
      merchant_promise_days: number;
    }[]>`
      SELECT client_id_start, client_id_mode, client_id_pppoe_allowed, promise_days_cap, merchant_promise_days
      FROM tenants WHERE id = ${user.tenantId}`;
    const [u] = await tx<{ promise_days: number; max_extend_days: number; role: string }[]>`
      SELECT promise_days, max_extend_days, role FROM users WHERE id = ${user.userId}`;
    const [rp] = await tx<{
      perm_custom_client_id: boolean;
      client_id_custom_name: string | null;
      client_id_start: string | null;
      client_id_prefix: string | null;
    }[]>`
      SELECT perm_custom_client_id, client_id_custom_name, client_id_start, client_id_prefix
      FROM reseller_profiles WHERE user_id = ${user.userId}`;
    return {
      clientIdStart: t?.client_id_start ?? "100",
      clientIdMode: (t?.client_id_mode ?? "series") as "series" | "pppoe",
      clientIdPppoeAllowed: Boolean(t?.client_id_pppoe_allowed),
      promiseDaysCap: t?.promise_days_cap ?? 5,
      merchantPromiseDays: t?.merchant_promise_days ?? 0,
      ownerPromiseDays: u?.role === "reseller" || u?.role === "sub_reseller" ? u.promise_days : (t?.merchant_promise_days ?? 0),
      ownerPromiseCap: u?.role === "reseller" || u?.role === "sub_reseller" ? u.max_extend_days : (t?.promise_days_cap ?? 5),
      resellerSeries: rp ? {
        permitted: rp.perm_custom_client_id,
        customName: rp.client_id_custom_name ?? "",
        start: rp.client_id_start ?? "100",
        prefix: rp.client_id_prefix ?? "",
      } : null,
    };
  });
  return c.json(out);
});

profileSettings.patch(
  "/settings/client-id",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    clientIdStart: z.string().trim().min(1).max(30).optional(),
    clientIdMode: z.enum(["series", "pppoe"]).optional(),
    clientIdPppoeAllowed: z.boolean().optional(),
    promiseDaysCap: z.number().int().min(0).max(5).optional(),
    merchantPromiseDays: z.number().int().min(0).max(5).optional(),
    ownerPromiseDays: z.number().int().min(0).max(5).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      if (user.role === "merchant") {
        const [cur] = await tx<{ client_id_pppoe_allowed: boolean; promise_days_cap: number }[]>`
          SELECT client_id_pppoe_allowed, promise_days_cap FROM tenants WHERE id = ${user.tenantId}`;
        const nextAllowed = b.clientIdPppoeAllowed ?? Boolean(cur?.client_id_pppoe_allowed);
        if (b.clientIdMode === "pppoe" && !nextAllowed) {
          throw new HTTPException(403, { message: "PPPoE-as-Client-ID mode requires Super Admin permission" });
        }
        const nextCap = b.promiseDaysCap ?? cur?.promise_days_cap ?? 5;
        const nextPromise = b.merchantPromiseDays ?? b.ownerPromiseDays;
        if (nextPromise !== undefined && nextPromise > nextCap) {
          throw new HTTPException(403, { message: `Promise Days cannot exceed cap (${nextCap})` });
        }
        await tx`
          UPDATE tenants
          SET client_id_start = COALESCE(${b.clientIdStart ?? null}, client_id_start),
              client_id_mode = COALESCE(${b.clientIdMode ?? null}, client_id_mode),
              client_id_pppoe_allowed = COALESCE(${b.clientIdPppoeAllowed ?? null}, client_id_pppoe_allowed),
              promise_days_cap = COALESCE(${b.promiseDaysCap ?? null}, promise_days_cap),
              merchant_promise_days = COALESCE(${nextPromise ?? null}, merchant_promise_days)
          WHERE id = ${user.tenantId}`;
      } else if (user.role === "reseller" || user.role === "sub_reseller") {
        const val = b.ownerPromiseDays;
        if (val !== undefined) {
          const [u] = await tx<{ max_extend_days: number }[]>`SELECT max_extend_days FROM users WHERE id = ${user.userId}`;
          const cap = u?.max_extend_days ?? 0;
          if (val > cap) throw new HTTPException(403, { message: `Promise Days cannot exceed cap (${cap})` });
          await tx`UPDATE users SET promise_days = ${val} WHERE id = ${user.userId}`;
        }
      }
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "settings.client_id_promise_updated",
        entity: "tenant",
        entityId: user.tenantId,
        diff: b,
      });
    });
    return c.json({ ok: true });
  },
);

profileSettings.post(
  "/settings/payment/send-money",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    provider: z.enum(["bkash", "nagad", "rocket"]),
    phoneNumber: z.string().trim().min(10).max(20),
    label: z.string().trim().max(80).default(""),
    paySystemDeviceId: z.string().uuid().nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    if (user.role !== "merchant") {
      throw new HTTPException(403, { message: "Only Merchant can update Invoice settings" });
    }
    const b = c.req.valid("json");
    const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [ins] = await tx<{ id: string }[]>`
        INSERT INTO send_money_numbers (tenant_id, provider, phone_number, label, pay_system_device_id)
        VALUES (${user.tenantId}, ${b.provider}, ${b.phoneNumber}, ${b.label}, ${b.paySystemDeviceId ?? null})
        ON CONFLICT (tenant_id, provider, phone_number) DO UPDATE SET
          label = EXCLUDED.label, pay_system_device_id = EXCLUDED.pay_system_device_id, active = true
        RETURNING id`;
      // Also register in collection_accounts for Pay System Balance Chain matching
      const senderId = b.provider === "bkash" ? "bKash" : b.provider === "nagad" ? "Nagad" : "Rocket";
      await tx`
        INSERT INTO collection_accounts (tenant_id, provider, account_number, sender_id, last_balance_paisa)
        VALUES (${user.tenantId}, ${b.provider}, ${b.phoneNumber}, ${senderId}, 0)
        ON CONFLICT (tenant_id, provider, account_number) DO NOTHING`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "settings.send_money_added",
        entity: "send_money_number",
        entityId: ins!.id,
        diff: { provider: b.provider, phoneNumber: b.phoneNumber },
      });
      return ins!;
    });
    return c.json(row, 201);
  },
);

profileSettings.delete("/settings/payment/gateway/:provider", requirePermission("settings.manage"), async (c) => {
  const user = c.get("user");
  payOwner(user);
  const provider = c.req.param("provider");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [g] = await tx<{ id: string }[]>`SELECT id FROM payment_gateways WHERE provider = ${provider}`;
    if (!g) throw new CodedError(404, "not_found", "Not found");
    await keepDeleted(tx, user.tenantId, user.userId, { section: "settings", table: "payment_gateways", id: g.id, name: provider });
    await tx`DELETE FROM payment_gateways WHERE id = ${g.id}`;
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "settings.gateway_deleted",
      entity: "payment_gateway",
      entityId: provider,
    });
  });
  return c.json({ ok: true });
});

profileSettings.patch(
  "/settings/payment/send-money/:id",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    provider: z.enum(["bkash", "nagad", "rocket"]).optional(),
    phoneNumber: z.string().trim().min(10).max(20).optional(),
    label: z.string().trim().max(80).optional(),
    active: z.boolean().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    if (user.role !== "merchant") {
      throw new HTTPException(403, { message: "Only Merchant can update Invoice settings" });
    }
    const id = c.req.param("id");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const r = await tx`
        UPDATE send_money_numbers
        SET provider = COALESCE(${b.provider ?? null}, provider),
            phone_number = COALESCE(${b.phoneNumber ?? null}, phone_number),
            label = COALESCE(${b.label ?? null}, label),
            active = COALESCE(${b.active ?? null}, active)
        WHERE id = ${id}`;
      if (!r.count) throw new HTTPException(404, { message: "send money number not found" });
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "settings.send_money_updated",
        entity: "send_money_number",
        entityId: id,
        diff: b,
      });
    });
    return c.json({ ok: true });
  },
);

profileSettings.delete("/settings/payment/send-money/:id", requirePermission("settings.manage"), async (c) => {
  const user = c.get("user");
  payOwner(user);
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [g] = await tx<{ name: string }[]>`SELECT provider || ' ' || phone_number AS name FROM send_money_numbers WHERE id::text = ${id}`;
    if (!g) throw new CodedError(404, "not_found", "Not found");
    await keepDeleted(tx, user.tenantId, user.userId, { section: "settings", table: "send_money_numbers", id, name: g.name });
    await tx`DELETE FROM send_money_numbers WHERE id = ${id}`;
    await appendActivity(tx, user.tenantId, {
      actorId: user.userId,
      action: "settings.send_money_removed",
      entity: "send_money_number",
      entityId: id,
    });
  });
  return c.json({ ok: true });
});

profileSettings.get("/settings/account-plan", requirePermission("settings.view"), async (c) => {
  const user = c.get("user");
  if (user.role !== "merchant") {
    throw new HTTPException(403, { message: "Only Merchant can view My Package / User Limit / Invoice" });
  }
  const data = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await ensureProfileRow(tx, user.tenantId, user.userId);
    const ent = (await getEntitlements(tx, user.tenantId))!;
    const [plan] = await tx<{
      plan_capacity: number | null;
      start_date: string;
      partial_due_cap_paisa: string;
      max_branches: number | null;
      active_clients: string;
      total_branches: string;
    }[]>`
      SELECT t.plan_capacity, to_char(t.created_at, 'YYYY-MM-DD') AS start_date,
             t.partial_due_cap_paisa, t.max_branches,
             (SELECT COUNT(*) FROM clients WHERE deleted_at IS NULL AND is_inactive = false) AS active_clients,
             (SELECT COUNT(*) FROM branches) AS total_branches
      FROM tenants t
      WHERE t.id = ${user.tenantId}`;
    const chosen = (await listPlans(tx)).find((x) => x.code === ent.chosenPlanCode);
    const branchBreakdown = await tx`
      SELECT b.id AS "branchId", b.name AS "branchName", COUNT(cl.id)::int AS "clientCount"
      FROM branches b
      LEFT JOIN clients cl ON cl.branch_id = b.id AND cl.deleted_at IS NULL AND cl.is_inactive = false
      GROUP BY b.id, b.name
      ORDER BY b.name`;
    const invoices = await tx<{
      id: string; description: string; amount_paisa: string; status: string; paid_at: string;
    }[]>`
      SELECT id, description, amount_paisa, status, COALESCE(paid_at, created_at) AS paid_at
      FROM platform_payments ORDER BY created_at DESC LIMIT 50`;

    const clientLimit = ent.clientLimit;
    const usedClients = Number(plan?.active_clients ?? 0);
    return {
      planName: ent.planName,
      monthlyPricePaisa: chosen ? planMonthlyPaisa(chosen, plan?.plan_capacity ?? null) : null,
      planStatus: ent.state,
      startDate: plan?.start_date ?? null,
      clientLimit,
      activeClientsAllBranches: usedClients,
      remainingClients: clientLimit === null ? null : Math.max(0, clientLimit - usedClients),
      maxBranches: plan?.max_branches ?? null,
      totalBranches: Number(plan?.total_branches ?? 1),
      partialDueCapPaisa: Number(plan?.partial_due_cap_paisa ?? 20000),
      nextPaymentDate: ent.endsAt,
      branchBreakdown,
      invoices: invoices.map((i, idx) => ({
        id: i.id,
        invoiceNumber: `INV-${String(invoices.length - idx).padStart(4, "0")}`,
        description: i.description,
        amountPaisa: Number(i.amount_paisa ?? 0),
        status: i.status,
        paidAt: i.paid_at,
      })),
    };
  });
  return c.json(data);
});

profileSettings.get("/settings/invoices/:id/pdf", requirePermission("settings.view"), async (c) => {
  const user = c.get("user");
  if (user.role !== "merchant") {
    throw new HTTPException(403, { message: "Only Merchant can download platform invoices" });
  }
  const id = c.req.param("id");
  const row = await tenantTx(c.get("deps").sql, user, async (tx) => {
    const [inv] = await tx<{ id: string; description: string; amount_paisa: string; status: string; paid_at: string }[]>`
      SELECT id, description, amount_paisa, status, to_char(COALESCE(paid_at, created_at), 'YYYY-MM-DD') AS paid_at
      FROM platform_payments WHERE id = ${id}`;
    if (!inv) return null;
    const [mp] = await tx<{ company_name: string }[]>`SELECT company_name FROM merchant_profiles WHERE tenant_id = ${user.tenantId}`;
    return { ...inv, companyName: mp?.company_name || "Merchant" };
  });
  if (!row) throw new HTTPException(404, { message: "invoice not found" });

  const lines = [
    `ISP Billing Vendor Invoice`,
    `Merchant: ${row.companyName}`,
    `Invoice ID: ${row.id}`,
    `Date: ${row.paid_at}`,
    `Description: ${row.description}`,
    `Amount: BDT ${(Number(row.amount_paisa) / 100).toFixed(2)}`,
    `Status: ${row.status.toUpperCase()}`,
  ];
  const streamText = `BT /F1 12 Tf 50 750 Td 18 TL ${lines.map((l) => `(${l.replace(/[()\\]/g, "")}) Tj T*`).join(" ")} ET`;
  const pdf = [
    "%PDF-1.4",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj",
    `4 0 obj << /Length ${streamText.length} >> stream\n${streamText}\nendstream endobj`,
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
    "xref\n0 6\n0000000000 65535 f \ntrailer << /Size 6 /Root 1 0 R >>\nstartxref\n0\n%%EOF",
  ].join("\n");

  c.header("content-type", "application/pdf");
  c.header("content-disposition", `attachment; filename="invoice-${id.slice(0, 8)}.pdf"`);
  return c.body(pdf);
});

profileSettings.get("/settings/extra-services", requirePermission("settings.view"), async (c) => {
  const user = c.get("user");
  if (user.role !== "merchant") {
    throw new HTTPException(403, { message: "Only Merchant can access My Package and Extra Services" });
  }
  const items = await tenantTx(c.get("deps").sql, user, (tx) => tx`
    SELECT c.code, c.name, c.description, c.price_paisa AS "pricePaisa",
           c.billing_cycle AS "billingCycle", c.stackable,
           COALESCE(m.active, false) AS active,
           COALESCE(m.quantity, 0) AS quantity
    FROM extra_services_catalog c
    LEFT JOIN merchant_extra_services m ON m.service_code = c.code AND m.tenant_id = ${user.tenantId}
    WHERE c.active = true
    ORDER BY c.code`);
  return c.json({ items });
});

profileSettings.post(
  "/settings/extra-services/:code/toggle",
  requirePermission("settings.manage"),
  zValidator("json", z.object({ active: z.boolean(), quantity: z.number().int().min(1).max(100).default(1) })),
  async (c) => {
    const user = c.get("user");
    if (user.role !== "merchant") {
      throw new HTTPException(403, { message: "Only Merchant can modify Extra Services" });
    }
    const code = c.req.param("code");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cat] = await tx<{ code: string; name: string; price_paisa: string; stackable: boolean }[]>`
        SELECT code, name, price_paisa, stackable FROM extra_services_catalog WHERE code = ${code} AND active = true`;
      if (!cat) throw new HTTPException(404, { message: "extra service not found" });
      // Paid services are bought with a payment that AutoNovaQ confirms; switching off is always possible.
      const [had] = await tx`SELECT 1 FROM merchant_extra_services WHERE tenant_id = ${user.tenantId} AND service_code = ${code}`;
      if (b.active && Number(cat.price_paisa) > 0 && (cat.stackable || !had)) {
        throw new CodedError(402, "payment_needed", `${cat.name} must be paid for first`);
      }
      await tx`
        INSERT INTO merchant_extra_services (tenant_id, service_code, active, quantity)
        VALUES (${user.tenantId}, ${code}, ${b.active}, ${b.quantity})
        ON CONFLICT (tenant_id, service_code) DO UPDATE SET
          active = EXCLUDED.active,
          quantity = CASE WHEN ${cat.stackable && b.active} THEN merchant_extra_services.quantity + EXCLUDED.quantity ELSE EXCLUDED.quantity END`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "settings.extra_service_toggled",
        entity: "extra_service",
        entityId: code,
        diff: b,
      });
    });
    return c.json({ ok: true });
  },
);

profileSettings.get("/settings/telegram", requirePermission("settings.view"), async (c) => {
  const user = c.get("user");
  const data = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await ensureProfileRow(tx, user.tenantId, user.userId);
    const [row] = await tx<{
      telegram_bot_token_enc: Buffer | null;
      telegram_recipients: unknown;
      telegram_notify_incident: boolean;
      telegram_notify_update: boolean;
      telegram_notify_recovery: boolean;
      telegram_notify_abnormal_bw: boolean;
      alert_thresholds: Record<string, number>;
    }[]>`
      SELECT telegram_bot_token_enc, telegram_recipients,
             COALESCE(telegram_notify_incident, true) AS telegram_notify_incident,
             COALESCE(telegram_notify_update, true) AS telegram_notify_update,
             COALESCE(telegram_notify_recovery, true) AS telegram_notify_recovery,
             COALESCE(telegram_notify_abnormal_bw, true) AS telegram_notify_abnormal_bw,
             alert_thresholds
      FROM merchant_profiles WHERE tenant_id = ${user.tenantId}`;
    let maskedToken: string | null = null;
    if (row?.telegram_bot_token_enc) {
      try {
        const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
        const raw = decrypt(row.telegram_bot_token_enc, dek).toString("utf8");
        maskedToken = raw.length > 6 ? `••••••${raw.slice(-6)}` : "••••••";
      } catch {
        maskedToken = "••••••";
      }
    }
    const recs = Array.isArray(row?.telegram_recipients) ? row.telegram_recipients : [];
    const hasChat = recs.some((x: { chatId?: string }) => Boolean(x?.chatId));
    return {
      configured: Boolean(row?.telegram_bot_token_enc && hasChat),
      hasBotToken: Boolean(row?.telegram_bot_token_enc),
      maskedBotToken: maskedToken,
      recipients: recs,
      notifyIncident: row?.telegram_notify_incident ?? true,
      notifyUpdate: row?.telegram_notify_update ?? true,
      notifyRecovery: row?.telegram_notify_recovery ?? true,
      notifyAbnormalBw: row?.telegram_notify_abnormal_bw ?? true,
      thresholds: { ...DEFAULT_THRESHOLDS, ...(row?.alert_thresholds ?? {}) },
    };
  });
  return c.json(data);
});

profileSettings.patch(
  "/settings/telegram",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    botToken: z.string().trim().max(200).optional(),
    recipients: z.array(z.object({
      chatId: z.string().trim().min(1).max(64),
      label: z.string().trim().max(80).default("Primary"),
      role: z.string().trim().max(40).default("merchant"),
      enabled: z.boolean().default(true),
    })).optional(),
    notifyIncident: z.boolean().optional(),
    notifyUpdate: z.boolean().optional(),
    notifyRecovery: z.boolean().optional(),
    notifyAbnormalBw: z.boolean().optional(),
    thresholds: z.record(z.string(), z.number().nonnegative().max(10000)).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await ensureProfileRow(tx, user.tenantId, user.userId);
      const tokEnc = b.botToken ? encrypt(b.botToken, await tenantDek(tx, user.tenantId, c.get("deps").kek)) : null;
      await tx`
        UPDATE merchant_profiles SET
          telegram_bot_token_enc = COALESCE(${tokEnc}, telegram_bot_token_enc),
          telegram_recipients = COALESCE(${b.recipients ? tx.json(b.recipients as unknown as never) : null}, telegram_recipients),
          telegram_notify_incident = COALESCE(${b.notifyIncident ?? null}, telegram_notify_incident),
          telegram_notify_update = COALESCE(${b.notifyUpdate ?? null}, telegram_notify_update),
          telegram_notify_recovery = COALESCE(${b.notifyRecovery ?? null}, telegram_notify_recovery),
          telegram_notify_abnormal_bw = COALESCE(${b.notifyAbnormalBw ?? null}, telegram_notify_abnormal_bw),
          alert_thresholds = CASE WHEN ${Boolean(b.thresholds)} THEN alert_thresholds || ${b.thresholds ? tx.json(b.thresholds as unknown as never) : tx.json({} as unknown as never)} ELSE alert_thresholds END,
          updated_at = now()
        WHERE tenant_id = ${user.tenantId}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "settings.telegram_updated",
        entity: "merchant_profile",
        entityId: user.tenantId,
        diff: { hasBotToken: Boolean(b.botToken), recipientsCount: b.recipients?.length },
      });
    });
    return c.json({ ok: true });
  },
);

profileSettings.post(
  "/settings/telegram/test",
  requirePermission("settings.manage"),
  zValidator("json", z.object({ chatId: z.string().trim().optional(), message: z.string().trim().max(500).optional() })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    const res = await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [row] = await tx<{
        telegram_bot_token_enc: Buffer | null;
        telegram_recipients: { chatId: string; enabled?: boolean }[] | null;
        company_name: string;
      }[]>`
        SELECT telegram_bot_token_enc, telegram_recipients, company_name FROM merchant_profiles WHERE tenant_id = ${user.tenantId}`;
      if (!row?.telegram_bot_token_enc) {
        throw new HTTPException(400, { message: "Telegram Bot Token is not configured yet" });
      }
      const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
      const token = decrypt(row.telegram_bot_token_enc, dek).toString("utf8");
      const targetChat = b.chatId || (Array.isArray(row.telegram_recipients) ? row.telegram_recipients[0]?.chatId : undefined);
      if (!targetChat) throw new HTTPException(400, { message: "No Telegram Chat ID provided" });
      const text = b.message || `✅ AutoNovaQ ISP Billing — Test Alert for ${row.company_name}`;
      return sendTelegramBotMessage(token, targetChat, text);
    });
    if (!res.ok) throw new HTTPException(400, { message: res.error ?? "Telegram test send failed" });
    return c.json({ ok: true });
  },
);

profileSettings.get("/settings/white-label", requirePermission("settings.view"), async (c) => {
  const user = c.get("user");
  const out = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await ensureProfileRow(tx, user.tenantId, user.userId);
    const [row] = await tx`
      SELECT COALESCE(brand_color, '#0f9d58') AS "brandColor",
             custom_domain AS "customDomain", subdomain_slug AS "subdomainSlug",
             company_name AS "companyName", logo_data_url AS "logoDataUrl"
      FROM merchant_profiles WHERE tenant_id = ${user.tenantId}`;
    const [svc] = await tx<{ active: boolean }[]>`
      SELECT active FROM merchant_extra_services WHERE tenant_id = ${user.tenantId} AND service_code = 'white_label'`;
    return { ...(row as Record<string, unknown>), whiteLabelEnabled: Boolean(svc?.active) || user.entitlements.features.has("white_label") };
  });
  return c.json(out);
});

profileSettings.patch(
  "/settings/white-label",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    brandColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    customDomain: z.string().trim().max(150).nullable().optional(),
    subdomainSlug: z.string().trim().regex(/^[a-z0-9-]{2,40}$/).nullable().optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await ensureProfileRow(tx, user.tenantId, user.userId);
      await tx`
        UPDATE merchant_profiles SET
          brand_color = COALESCE(${b.brandColor ?? null}, brand_color),
          custom_domain = CASE WHEN ${b.customDomain !== undefined} THEN ${b.customDomain ?? null} ELSE custom_domain END,
          subdomain_slug = CASE WHEN ${b.subdomainSlug !== undefined} THEN ${b.subdomainSlug ?? null} ELSE subdomain_slug END,
          updated_at = now()
        WHERE tenant_id = ${user.tenantId}`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "settings.white_label_updated",
        entity: "merchant_profile",
        entityId: user.tenantId,
        diff: b,
      });
    });
    return c.json({ ok: true });
  },
);
