"use client";
import { calculateAdvanceCoverage } from "@isp/domain";
import { useEffect, useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { formatDisplayDate, formatMoney, formatNum } from "../lib/format";
import { t, type Lang } from "../lib/i18n";
import { ClientStatusDot } from "./ClientStatusDot";

export interface RechargeClientInfo {
  id: string;
  name: string;
  pppoeUsername?: string;
  isOnline?: boolean | null;
  monthlyBillPaisa: number;
  duePaisa: number;
  advancePaisa?: number;
  expiresOn?: string | null;
  rechargedMonths?: string[];
}

export function RechargeModal({
  client,
  lang,
  receivedByName,
  partialDueCapPaisa = 20000,
  onClose,
  onSuccess,
}: {
  client: RechargeClientInfo;
  lang: Lang;
  receivedByName: string;
  partialDueCapPaisa?: number;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const currentMonth = new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 7);
  const [billingMonth, setBillingMonth] = useState(currentMonth);
  const [method, setMethod] = useState<"cash" | "bkash_personal" | "nagad_personal" | "gateway" | "pay_system">("cash");
  const [couponCode, setCouponCode] = useState("");
  const [discountMode, setDiscountMode] = useState<"none" | "coupon" | "voucher">("none");
  const [discountPaisa, setDiscountPaisa] = useState(0);
  const [couponMsg, setCouponMsg] = useState<string | null>(null);
  const [vatCfg, setVatCfg] = useState<{ vatEnabled: boolean; vatPercent: number }>({ vatEnabled: false, vatPercent: 0 });
  const [effectiveCapPaisa, setEffectiveCapPaisa] = useState(partialDueCapPaisa);
  const [paidTouched, setPaidTouched] = useState(false);

  const billTaka = Math.max(0, Math.round(client.monthlyBillPaisa / 100));
  const isSecondSameMonth = Boolean(client.rechargedMonths?.includes(billingMonth));
  const afterDiscountPaisa = isSecondSameMonth ? 0 : Math.max(0, client.monthlyBillPaisa - discountPaisa);
  const vatPaisa = !isSecondSameMonth && vatCfg.vatEnabled && vatCfg.vatPercent > 0
    ? Math.round((afterDiscountPaisa * vatCfg.vatPercent) / 100)
    : 0;
  const currentMonthPayablePaisa = afterDiscountPaisa + vatPaisa;

  const defaultTotalHandedPaisa = currentMonthPayablePaisa + Math.max(0, client.duePaisa);
  const [paidTaka, setPaidTaka] = useState(String(Math.round(defaultTotalHandedPaisa / 100)));
  const [trxId, setTrxId] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api<{ vatEnabled?: boolean; vatPercent?: number; partialDueCapPaisa?: number }>("/v1/merchant/settings/invoice")
      .then((r) => {
        const nextCfg = { vatEnabled: Boolean(r.vatEnabled), vatPercent: Number(r.vatPercent ?? 0) };
        setVatCfg(nextCfg);
        if (r.partialDueCapPaisa !== undefined) setEffectiveCapPaisa(Number(r.partialDueCapPaisa));
        if (!paidTouched) {
          const rem = isSecondSameMonth ? 0 : Math.max(0, client.monthlyBillPaisa - discountPaisa);
          const v = !isSecondSameMonth && nextCfg.vatEnabled && nextCfg.vatPercent > 0
            ? Math.round((rem * nextCfg.vatPercent) / 100)
            : 0;
          setPaidTaka(String(Math.round((rem + v + Math.max(0, client.duePaisa)) / 100)));
        }
      })
      .catch(() => {});
  }, [client.monthlyBillPaisa, client.duePaisa, discountPaisa, isSecondSameMonth, paidTouched]);

  const applyCoupon = async () => {
    const code = couponCode.trim();
    if (!code) return;
    setCouponMsg(null);
    setErr(null);
    try {
      const r = await api<{ valid: boolean; code: string; discountPaisa: number; payablePaisa: number }>("/v1/merchant/billing/coupons/validate", {
        method: "POST",
        json: { code, method, billTaka },
      });
      setDiscountMode("coupon");
      setDiscountPaisa(r.discountPaisa);
      const rem = Math.max(0, client.monthlyBillPaisa - r.discountPaisa);
      const nextVat = vatCfg.vatEnabled && vatCfg.vatPercent > 0 ? Math.round((rem * vatCfg.vatPercent) / 100) : 0;
      setPaidTaka(String(Math.round((rem + nextVat + Math.max(0, client.duePaisa)) / 100)));
      setPaidTouched(false);
      setCouponMsg(`${r.code}: -${formatMoney(r.discountPaisa, lang)}`);
    } catch (ex) {
      const msg1 = ex instanceof Error ? ex.message : "";
      if (msg1.toLowerCase().includes("exceed") || msg1.toLowerCase().includes("minimum")) {
        setDiscountMode("none");
        setDiscountPaisa(0);
        setCouponMsg(msg1);
        setErr(msg1);
        return;
      }
      try {
        const vr = await api<{ ok: boolean; discountPaisa: number }>("/v1/merchant/vouchers/validate", {
          method: "POST",
          json: { clientId: client.id, code, door: "office" },
        });
        setDiscountMode("voucher");
        setDiscountPaisa(vr.discountPaisa);
        const rem = Math.max(0, client.monthlyBillPaisa - vr.discountPaisa);
        const nextVat = vatCfg.vatEnabled && vatCfg.vatPercent > 0 ? Math.round((rem * vatCfg.vatPercent) / 100) : 0;
        setPaidTaka(String(Math.round((rem + nextVat + Math.max(0, client.duePaisa)) / 100)));
        setPaidTouched(false);
        setCouponMsg(`Voucher ${code.toUpperCase()}: -${formatMoney(vr.discountPaisa, lang)}`);
      } catch (ve) {
        setDiscountMode("none");
        setDiscountPaisa(0);
        const vErr = ve instanceof Error ? ve.message : "Invalid coupon / voucher";
        setCouponMsg(vErr);
        setErr(vErr);
      }
    }
  };

  // Unified ONE Paid Amount waterfall (2.5):
  // 1) Covers Current Month Bill first (or Advance if 2nd recharge in same month)
  // 2) Covers Prior Due next from remaining handed-over money
  // 3) Anything above Current Month Bill + Prior Due goes to Advance
  const totalHandedNum = Number(paidTaka);
  const negativePaid = !Number.isFinite(totalHandedNum) || totalHandedNum < 0;
  const totalHandedPaisa = negativePaid ? 0 : Math.round(totalHandedNum * 100);

  let paidForCurrentBillPaisa = 0;
  let payDuePaisa = 0;
  let advanceAddedPaisa = 0;

  if (isSecondSameMonth) {
    payDuePaisa = Math.min(Math.max(0, client.duePaisa), totalHandedPaisa);
    advanceAddedPaisa = Math.max(0, totalHandedPaisa - payDuePaisa);
  } else {
    paidForCurrentBillPaisa = Math.min(currentMonthPayablePaisa, totalHandedPaisa);
    const leftAfterCurrent = Math.max(0, totalHandedPaisa - currentMonthPayablePaisa);
    payDuePaisa = Math.min(Math.max(0, client.duePaisa), leftAfterCurrent);
    advanceAddedPaisa = Math.max(0, leftAfterCurrent - payDuePaisa);
  }

  const partialShortfallPaisa = isSecondSameMonth ? 0 : Math.max(0, currentMonthPayablePaisa - paidForCurrentBillPaisa);
  const capExceeded = !isSecondSameMonth && partialShortfallPaisa > effectiveCapPaisa;
  const newDuePreviewPaisa = Math.max(0, client.duePaisa - payDuePaisa) + partialShortfallPaisa;

  const advPoolPaisa = (client.advancePaisa ?? 0) + advanceAddedPaisa;
  const advCoverage = calculateAdvanceCoverage(advPoolPaisa, client.monthlyBillPaisa);
  const advMonths = isSecondSameMonth ? 0 : advCoverage.months;
  const advRemainder = isSecondSameMonth ? advPoolPaisa : advCoverage.remainingPaisa;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (negativePaid) {
      setErr(`${t(lang, "paidAmountLabel")}: amount cannot be negative`);
      return;
    }
    if (totalHandedPaisa <= 0 && currentMonthPayablePaisa > 0 && effectiveCapPaisa < currentMonthPayablePaisa) {
      setErr(`${t(lang, "paidAmountLabel")}: shortfall ${formatMoney(partialShortfallPaisa, lang)} exceeds partial due cap ${formatMoney(effectiveCapPaisa, lang)}`);
      return;
    }
    if (capExceeded) {
      setErr(`${t(lang, "paidAmountLabel")}: ${t(lang, "newDuePreview")} ${formatMoney(partialShortfallPaisa, lang)} > ${formatMoney(effectiveCapPaisa, lang)}`);
      return;
    }
    setSaving(true);
    setErr(null);
    try {
      await api("/v1/merchant/billing/recharge", {
        method: "POST",
        json: {
          clientId: client.id,
          billingMonth,
          method,
          paidAmountTaka: Math.round(paidForCurrentBillPaisa) / 100,
          advanceExtraTaka: Math.round(advanceAddedPaisa) / 100,
          payDueTaka: Math.round(payDuePaisa) / 100,
          couponCode: discountMode === "coupon" && discountPaisa > 0 ? couponCode.trim() : null,
          voucherCode: discountMode === "voucher" && discountPaisa > 0 ? couponCode.trim() : null,
          voucherDoor: "office",
          trxId: trxId.trim() || null,
        },
      });
      onSuccess();
      onClose();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Recharge failed");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card" style={{ width: "min(560px, 96vw)", maxHeight: "92vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
          <h3 style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <ClientStatusDot online={client.isOnline} lang={lang} />
            {t(lang, "rechargeBtn")} — {client.name}
          </h3>
          <button type="button" className="sc-btn" onClick={onClose}>✕</button>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8, marginBottom: 12, fontSize: 12.5 }}>
          <div className="card" style={{ padding: 10 }}>
            <div style={{ color: "var(--muted)" }}>{t(lang, "monthlyBillLabel")}</div>
            <div style={{ fontWeight: 800, fontSize: 15 }}>{formatMoney(client.monthlyBillPaisa, lang)}</div>
          </div>
          <div className="card" style={{ padding: 10 }}>
            <div style={{ color: "var(--muted)" }}>{t(lang, "currentDueLabel")}</div>
            <div style={{ fontWeight: 800, fontSize: 15, color: client.duePaisa > 0 ? "var(--red)" : "var(--green-600)" }}>
              {formatMoney(client.duePaisa, lang)}
            </div>
          </div>
          <div className="card" style={{ padding: 10 }}>
            <div style={{ color: "var(--muted)" }}>{t(lang, "newDuePreview")}</div>
            <div style={{ fontWeight: 800, fontSize: 15, color: newDuePreviewPaisa > 0 ? "var(--amber)" : "var(--green-600)" }}>
              {formatMoney(newDuePreviewPaisa, lang)}
            </div>
          </div>
        </div>

        {isSecondSameMonth && (
          <div className="banner" style={{ marginBottom: 10, borderColor: "var(--amber)", fontSize: 12.5 }}>
            {t(lang, "secondRechargeAdvWarn")} ({formatDisplayDate(`${billingMonth}-01`, lang).slice(0, 8)})
          </div>
        )}

        {err && <div className="error" style={{ marginBottom: 10 }}>{err}</div>}

        <form className="form" style={{ maxWidth: "100%" }} onSubmit={submit}>
          <div className="wiz-grid">
            <label>{t(lang, "dateLabel")}
              <input type="month" value={billingMonth} onChange={(e) => setBillingMonth(e.target.value)} required />
            </label>
            <label>{t(lang, "paymentMethodLabel")}
              <select value={method} onChange={(e) => setMethod(e.target.value as any)}>
                <option value="cash">{t(lang, "cashMethodOpt")}</option>
                <option value="bkash_personal">{t(lang, "bkashPersonalOpt")}</option>
                <option value="nagad_personal">{t(lang, "nagadPersonalOpt")}</option>
                <option value="gateway">{t(lang, "gatewayMethodOpt")}</option>
                <option value="pay_system">{t(lang, "paySystemMethodOpt")}</option>
              </select>
            </label>
          </div>

          <div style={{ border: "1px solid var(--line)", borderRadius: 10, padding: 10, background: "var(--surface2)" }}>
            <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}>{t(lang, "voucherCodeFieldLabel")}</div>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                style={{ flex: 1 }}
                placeholder={t(lang, "voucherCodeFieldLabel")}
                value={couponCode}
                onChange={(e) => setCouponCode(e.target.value)}
              />
              <button type="button" className="sc-btn" disabled={!couponCode.trim()} onClick={applyCoupon}>
                {t(lang, "applyCouponBtn")}
              </button>
            </div>
            <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 4 }}>
              {couponMsg ?? `${t(lang, "subtotalAfterDiscLabel")}: ${formatMoney(afterDiscountPaisa, lang)}${vatPaisa > 0 ? ` · ${t(lang, "vatPercentRateLabel")} (${formatNum(vatCfg.vatPercent, lang)}%): ${formatMoney(vatPaisa, lang)}` : ""} · ${t(lang, "payableTotalLabel")}: ${formatMoney(currentMonthPayablePaisa, lang)}`}
            </div>
          </div>

          {/* Single Unified Paid Amount Field + Transparent Breakdown (2.5) */}
          <label>{t(lang, "paidAmountLabel")} (Total Handed Over)
            <input
              type="number"
              step="1"
              value={paidTaka}
              onChange={(e) => { setPaidTouched(true); setPaidTaka(e.target.value); setErr(null); }}
              required
            />
          </label>

          <div className="card" style={{ padding: 10, background: "var(--surface2)", fontSize: 12.5, display: "grid", gap: 4 }}>
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span>{t(lang, "monthlyBillLabel")}{vatPaisa > 0 ? ` (+ ${formatNum(vatCfg.vatPercent, lang)}% VAT)` : ""}:</span>
              <strong>{formatMoney(paidForCurrentBillPaisa, lang)}</strong>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span>{t(lang, "payPriorDueLabel")} ({formatMoney(client.duePaisa, lang)}):</span>
              <strong>{formatMoney(payDuePaisa, lang)}</strong>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span>{t(lang, "advanceAmountLabel")}:</span>
              <strong>
                {formatMoney(advanceAddedPaisa, lang)}
                {advanceAddedPaisa > 0 && ` (+${formatNum(advMonths, lang)}${t(lang, "monthsUnitWord")} · ${formatMoney(advRemainder, lang)})`}
              </strong>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", borderTop: "1px solid var(--line)", paddingTop: 4, fontWeight: 700 }}>
              <span>{t(lang, "totalLabel")}:</span>
              <span>{formatMoney(totalHandedPaisa, lang)}</span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", color: capExceeded ? "var(--red)" : "var(--muted)", fontSize: 12 }}>
              <span>{t(lang, "newDuePreview")}:</span>
              <span>{formatMoney(newDuePreviewPaisa, lang)}{partialShortfallPaisa > 0 ? ` (Cap ≤ ${formatMoney(effectiveCapPaisa, lang)})` : ""}</span>
            </div>
          </div>

          {method !== "cash" && (
            <label>{t(lang, "trxIdLabel")}
              <input value={trxId} onChange={(e) => setTrxId(e.target.value)} placeholder={t(lang, "trxIdLabel")} />
            </label>
          )}

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 13, color: "var(--muted)", borderTop: "1px solid var(--line)", paddingTop: 10 }}>
            <span>{t(lang, "collectedByAutoLabel")}: <strong style={{ color: "var(--ink)" }}>{receivedByName}</strong></span>
            <strong>{formatMoney(totalHandedPaisa, lang)}</strong>
          </div>

          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "cancel")}</button>
            <button type="submit" className="sc-btn primary" disabled={saving}>
              {saving ? t(lang, "saving") : `${t(lang, "rechargeBtn")} (${formatMoney(totalHandedPaisa, lang)})`}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
