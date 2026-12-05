import { encrypt, hashPassword, sha256Hex, verifyPassword } from "@isp/crypto";
import { appendActivity, enqueue, tenantTx } from "@isp/db";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { AppEnv } from "../context.js";
import { requirePermission } from "../middleware.js";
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
             plan_name AS "planName", client_limit AS "clientLimit",
             to_char(next_payment_date, 'YYYY-MM-DD') AS "nextPaymentDate"
      FROM merchant_profiles WHERE tenant_id = ${user.tenantId}`;

    const [cnt] = await tx<{ c: string }[]>`
      SELECT COUNT(*) AS c FROM clients WHERE deleted_at IS NULL AND is_inactive = false`;
    const [extraPack] = await tx<{ qty: string }[]>`
      SELECT COALESCE(SUM(quantity), 0) AS qty FROM merchant_extra_services
      WHERE tenant_id = ${user.tenantId} AND service_code = 'user_limit_pack' AND active = true`;
    const [tfa] = await tx<{ enabled: boolean }[]>`
      SELECT enabled FROM user_2fa WHERE user_id = ${user.userId}`;
    const platformPayments = await tx`
      SELECT id, amount_paisa AS "amountPaisa", description, status, paid_at AS "paidAt"
      FROM platform_payments ORDER BY paid_at DESC LIMIT 20`;

    return {
      profile: p!,
      usedClients: Number(cnt?.c ?? 0),
      effectiveClientLimit: Number(p!["clientLimit"] ?? 500) + Number(extraPack?.qty ?? 0) * 100,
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

profileSettings.get("/settings/invoice", requirePermission("settings.view"), async (c) => {
  const user = c.get("user");
  const [row] = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await ensureProfileRow(tx, user.tenantId, user.userId);
    return tx`
      SELECT invoice_show_logo AS "showLogo", invoice_show_address AS "showAddress",
             invoice_show_mobile AS "showMobile", invoice_footer_note AS "footerNote",
             vat_percent::float AS "vatPercent"
      FROM merchant_profiles WHERE tenant_id = ${user.tenantId}`;
  });
  return c.json(row);
});

profileSettings.patch(
  "/settings/invoice",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    showLogo: z.boolean().optional(),
    showAddress: z.boolean().optional(),
    showMobile: z.boolean().optional(),
    footerNote: z.string().max(300).optional(),
    vatPercent: z.number().min(0).max(100).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await ensureProfileRow(tx, user.tenantId, user.userId);
      await tx`
        UPDATE merchant_profiles SET
          invoice_show_logo = COALESCE(${b.showLogo ?? null}, invoice_show_logo),
          invoice_show_address = COALESCE(${b.showAddress ?? null}, invoice_show_address),
          invoice_show_mobile = COALESCE(${b.showMobile ?? null}, invoice_show_mobile),
          invoice_footer_note = COALESCE(${b.footerNote ?? null}, invoice_footer_note),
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
  const [row] = await tenantTx(c.get("deps").sql, user, async (tx) => {
    await ensureProfileRow(tx, user.tenantId, user.userId);
    return tx`SELECT currency, timezone FROM merchant_profiles WHERE tenant_id = ${user.tenantId}`;
  });
  return c.json(row);
});

profileSettings.patch(
  "/settings/locale",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    currency: z.string().trim().min(3).max(8).optional(),
    timezone: z.string().trim().min(3).max(64).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      await ensureProfileRow(tx, user.tenantId, user.userId);
      await tx`
        UPDATE merchant_profiles SET
          currency = COALESCE(${b.currency ?? null}, currency),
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
    const gateways = await tx`
      SELECT id, provider, enabled, sandbox, updated_at AS "updatedAt"
      FROM payment_gateways ORDER BY provider`;
    const sendMoneyNumbers = await tx`
      SELECT s.id, s.provider, s.phone_number AS "phoneNumber", s.label,
             s.pay_system_device_id AS "paySystemDeviceId", d.device_name AS "deviceName",
             s.active, s.created_at AS "createdAt"
      FROM send_money_numbers s
      LEFT JOIN pay_system_devices d ON d.id = s.pay_system_device_id
      ORDER BY s.provider, s.phone_number`;
    return { gateways, sendMoneyNumbers };
  });
  return c.json(data);
});

profileSettings.put(
  "/settings/payment/gateway/:provider",
  requirePermission("settings.manage"),
  zValidator("json", z.object({
    enabled: z.boolean(),
    sandbox: z.boolean().default(true),
    credentials: z.record(z.string(), z.string()).optional(),
  })),
  async (c) => {
    const user = c.get("user");
    const provider = c.req.param("provider");
    if (!["bkash", "sslcommerz", "shurjopay"].includes(provider)) {
      throw new HTTPException(400, { message: "unsupported gateway provider" });
    }
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      let credEnc: Buffer | null = null;
      if (b.credentials) {
        const dek = await tenantDek(tx, user.tenantId, c.get("deps").kek);
        credEnc = encrypt(JSON.stringify(b.credentials), dek);
      }
      await tx`
        INSERT INTO payment_gateways (tenant_id, provider, enabled, sandbox, credentials_enc)
        VALUES (${user.tenantId}, ${provider}, ${b.enabled}, ${b.sandbox}, ${credEnc})
        ON CONFLICT (tenant_id, provider) DO UPDATE SET
          enabled = EXCLUDED.enabled,
          sandbox = EXCLUDED.sandbox,
          credentials_enc = COALESCE(EXCLUDED.credentials_enc, payment_gateways.credentials_enc),
          updated_at = now()`;
      await appendActivity(tx, user.tenantId, {
        actorId: user.userId,
        action: "settings.gateway_updated",
        entity: "payment_gateway",
        entityId: provider,
        diff: { enabled: b.enabled, sandbox: b.sandbox },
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

profileSettings.delete("/settings/payment/send-money/:id", requirePermission("settings.manage"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  await tenantTx(c.get("deps").sql, user, async (tx) => {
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

profileSettings.get("/settings/extra-services", requirePermission("settings.view"), async (c) => {
  const user = c.get("user");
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
    const code = c.req.param("code");
    const b = c.req.valid("json");
    await tenantTx(c.get("deps").sql, user, async (tx) => {
      const [cat] = await tx`SELECT code FROM extra_services_catalog WHERE code = ${code} AND active = true`;
      if (!cat) throw new HTTPException(404, { message: "extra service not found" });
      await tx`
        INSERT INTO merchant_extra_services (tenant_id, service_code, active, quantity)
        VALUES (${user.tenantId}, ${code}, ${b.active}, ${b.quantity})
        ON CONFLICT (tenant_id, service_code) DO UPDATE SET active = EXCLUDED.active, quantity = EXCLUDED.quantity`;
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
