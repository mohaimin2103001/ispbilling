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
  const [paidTouched, setPaidTouched] = useState(false);

  const billTaka = Math.max(0, Math.round(client.monthlyBillPaisa / 100));
  const afterDiscountPaisa = Math.max(0, client.monthlyBillPaisa - discountPaisa);
  const vatPaisa = vatCfg.vatEnabled && vatCfg.vatPercent > 0 ? Math.round((afterDiscountPaisa * vatCfg.vatPercent) / 100) : 0;
  const payablePaisa = afterDiscountPaisa + vatPaisa;
  const payableTaka = Math.round(payablePaisa / 100);

  const [paidTaka, setPaidTaka] = useState(String(Math.round(client.monthlyBillPaisa / 100)));
  const [advanceTaka, setAdvanceTaka] = useState("0");
  const [includeDue, setIncludeDue] = useState(false);
  const [payDueTaka, setPayDueTaka] = useState(String(Math.round(client.duePaisa / 100)));
  const [trxId, setTrxId] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api<{ vatEnabled?: boolean; vatPercent?: number }>("/v1/merchant/settings/invoice")
      .then((r) => {
        const nextCfg = { vatEnabled: Boolean(r.vatEnabled), vatPercent: Number(r.vatPercent ?? 0) };
        setVatCfg(nextCfg);
        if (!paidTouched && nextCfg.vatEnabled && nextCfg.vatPercent > 0) {
          const rem = Math.max(0, client.monthlyBillPaisa - discountPaisa);
          const v = Math.round((rem * nextCfg.vatPercent) / 100);
          setPaidTaka(String(Math.round((rem + v) / 100)));
        }
      })
      .catch(() => {});
  }, [client.monthlyBillPaisa, discountPaisa, paidTouched]);

  const isSecondSameMonth = Boolean(client.rechargedMonths?.includes(billingMonth));

  // Part 10.1: Coupon allowed on ALL payment methods inside software
  const couponEnabled = true;

  const applyCoupon = async () => {
    const code = couponCode.trim();
    if (!couponEnabled || !code) return;
    setCouponMsg(null);
    setErr(null);
    try {
      const r = await api<{ valid: boolean; code: string; discountPaisa: number; payablePaisa: number }>("/v1/merchant/billing/coupons/validate", {
        method: "POST",
        json: { code, method, billTaka },
      });
      setDiscountMode("coupon");
      setDiscountPaisa(r.discountPaisa);
      const nextVat = vatCfg.vatEnabled && vatCfg.vatPercent > 0 ? Math.round((Math.max(0, client.monthlyBillPaisa - r.discountPaisa) * vatCfg.vatPercent) / 100) : 0;
      setPaidTaka(String(Math.round((Math.max(0, client.monthlyBillPaisa - r.discountPaisa) + nextVat) / 100)));
      setCouponMsg(`${r.code}: -${formatMoney(r.discountPaisa, lang)}`);
    } catch {
      try {
        const vr = await api<{ ok: boolean; discountPaisa: number }>("/v1/merchant/vouchers/validate", {
          method: "POST",
          json: { clientId: client.id, code, door: "office" },
        });
        setDiscountMode("voucher");
        setDiscountPaisa(vr.discountPaisa);
        const rem = Math.max(0, client.monthlyBillPaisa - vr.discountPaisa);
        const nextVat = vatCfg.vatEnabled && vatCfg.vatPercent > 0 ? Math.round((rem * vatCfg.vatPercent) / 100) : 0;
        setPaidTaka(String(Math.round((rem + nextVat) / 100)));
        setCouponMsg(`Voucher ${code.toUpperCase()}: -${formatMoney(vr.discountPaisa, lang)}`);
      } catch (ve) {
        setDiscountMode("none");
        setDiscountPaisa(0);
        setCouponMsg(ve instanceof Error ? ve.message : "Invalid coupon / voucher");
      }
    }
  };

  const paidPaisa = Math.max(0, Math.round((Number(paidTaka) || 0) * 100));
  const partialShortfall = isSecondSameMonth ? 0 : Math.max(0, payablePaisa - paidPaisa);
  const capExceeded = !isSecondSameMonth && partialShortfall > partialDueCapPaisa;

  const overpaymentPaisa = isSecondSameMonth ? paidPaisa : Math.max(0, paidPaisa - payablePaisa);
  const advInputPaisa = Math.max(0, Math.round((Number(advanceTaka) || 0) * 100));
  const advPoolPaisa = (client.advancePaisa ?? 0) + overpaymentPaisa + advInputPaisa;
  const advCoverage = calculateAdvanceCoverage(advPoolPaisa, client.monthlyBillPaisa);
  const advMonths = isSecondSameMonth ? 0 : advCoverage.months;
  const advRemainder = isSecondSameMonth ? advPoolPaisa : advCoverage.remainingPaisa;

  const payDuePaisa = includeDue ? Math.min(client.duePaisa, Math.max(0, Math.round((Number(payDueTaka) || 0) * 100))) : 0;
  const newDuePreviewPaisa = Math.max(0, client.duePaisa - payDuePaisa) + partialShortfall;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (capExceeded) {
      setErr(`${t(lang, "newDuePreview")} > ${formatMoney(partialDueCapPaisa, lang)}`);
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
          paidAmountTaka: Number(paidTaka) || 0,
          advanceExtraTaka: Number(advanceTaka) || 0,
          payDueTaka: includeDue ? Number(payDueTaka) || 0 : 0,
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
              {couponMsg ?? `${t(lang, "subtotalAfterDiscLabel")}: ${formatMoney(afterDiscountPaisa, lang)}${vatPaisa > 0 ? ` · ${t(lang, "vatPercentRateLabel")} (${formatNum(vatCfg.vatPercent, lang)}%): ${formatMoney(vatPaisa, lang)}` : ""} · ${t(lang, "payableTotalLabel")}: ${formatMoney(payablePaisa, lang)}`}
            </div>
          </div>

          <div className="wiz-grid">
            <label>{t(lang, "paidAmountLabel")}
              <input type="number" min={0} step="1" value={paidTaka} onChange={(e) => { setPaidTouched(true); setPaidTaka(e.target.value); }} required />
              {partialShortfall > 0 && (
                <span style={{ fontSize: 11.5, color: capExceeded ? "var(--red)" : "var(--amber)" }}>
                  +{formatMoney(partialShortfall, lang)} (≤ {formatMoney(partialDueCapPaisa, lang)})
                </span>
              )}
              {overpaymentPaisa > 0 && !isSecondSameMonth && (
                <span style={{ fontSize: 11.5, color: "var(--green-600)" }}>
                  {t(lang, "overpaymentAdvPreview")} +{formatNum(advMonths, lang)}{t(lang, "monthsUnitWord")} · {formatMoney(advRemainder, lang)}
                </span>
              )}
            </label>
            <label>{t(lang, "advanceAmountLabel")}
              <input type="number" min={0} step="1" value={advanceTaka} onChange={(e) => setAdvanceTaka(e.target.value)} />
              <span style={{ fontSize: 11.5, color: "var(--muted)" }}>
                +{formatNum(advMonths, lang)}{t(lang, "monthsUnitWord")} ({formatNum(advCoverage.days, lang)}{t(lang, "daysUnitWord")}) · {formatMoney(advRemainder, lang)}
              </span>
            </label>
          </div>

          {client.duePaisa > 0 && (
            <div style={{ border: "1px solid var(--line)", borderRadius: 10, padding: 10 }}>
              <label style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 8, cursor: "pointer" }}>
                <input type="checkbox" style={{ width: "auto", minHeight: 16 }} checked={includeDue} onChange={(e) => setIncludeDue(e.target.checked)} />
                <span>{t(lang, "payPriorDueLabel")} ({formatMoney(client.duePaisa, lang)})</span>
              </label>
              {includeDue && (
                <input
                  style={{ marginTop: 8, width: "100%" }}
                  type="number"
                  min={0}
                  max={Math.round(client.duePaisa / 100)}
                  value={payDueTaka}
                  onChange={(e) => setPayDueTaka(e.target.value)}
                />
              )}
            </div>
          )}

          {method !== "cash" && (
            <label>{t(lang, "trxIdLabel")}
              <input value={trxId} onChange={(e) => setTrxId(e.target.value)} placeholder={t(lang, "trxIdLabel")} />
            </label>
          )}

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 13, color: "var(--muted)", borderTop: "1px solid var(--line)", paddingTop: 10 }}>
            <span>{t(lang, "collectedByAutoLabel")}: <strong style={{ color: "var(--ink)" }}>{receivedByName}</strong></span>
            <span>{formatMoney(payablePaisa, lang)}</span>
          </div>

          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "cancel")}</button>
            <button type="submit" className="sc-btn primary" disabled={saving || capExceeded}>
              {saving ? t(lang, "saving") : `${t(lang, "rechargeBtn")} (${formatMoney(paidPaisa + advInputPaisa + payDuePaisa, lang)})`}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
