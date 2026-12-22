"use client";
import {
  calculateAdvanceCoverage,
  computeDateToDateRenewal,
  computeFixedDateRenewal,
  type DateStr,
} from "@isp/domain";
import { useEffect, useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { formatDateTime, formatDisplayDate, formatMoney, formatNum } from "../lib/format";
import { t, type Lang } from "../lib/i18n";
import { ClientStatusDot } from "./ClientStatusDot";
import { DateInput } from "./DateInput";

export interface RechargeClientInfo {
  id: string;
  code?: string;
  name: string;
  phone?: string;
  packageName?: string;
  pppoeUsername?: string | null;
  isMacUser?: boolean;
  macAddress?: string | null;
  isOnline?: boolean | null;
  status?: string;
  billDay?: number;
  billingSystem?: "fixed_date" | "date_to_date";
  monthlyBillPaisa: number;
  duePaisa: number;
  advancePaisa?: number;
  expiresOn?: string | null;
  rechargedMonths?: string[];
}

export interface RechargeResult {
  paymentId: string;
  receiptNo: string;
  billingMonth: string;
  monthsCount: number;
  paymentDate: string;
  method: string;
  receivedByName: string | null;
  totalCollectedPaisa: number;
  newDuePaisa: number;
  finalAdvancePaisa: number;
  newExpiresOn: string | null;
  monthsExtended: number;
  reactivated: boolean;
  alreadyPaidToAdvance?: boolean;
  secondRechargeToAdvance?: boolean;
}

interface CollectorOption {
  id: string;
  name: string;
  role: string;
}

function lastDayOfMonth(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  if (!y || !m) return `${ym}-28`;
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

function openPrintableReceipt(params: {
  receiptNo: string;
  clientCode: string;
  clientName: string;
  identity: string;
  phone: string;
  packageName: string;
  billingMonth: string;
  monthsCount: number;
  paymentDate: string;
  amountText: string;
  methodText: string;
  receivedBy: string;
  newExpiryText: string;
  newDueText: string;
  newAdvText: string;
  note: string;
  lang: Lang;
}) {
  if (typeof window === "undefined") return;
  const w = window.open("", "_blank", "width=460,height=680");
  if (!w) return;
  const title = params.lang === "bn" ? "পেমেন্ট রসিদ" : "Payment Receipt";
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${title} ${params.receiptNo}</title>
  <style>
    body{font-family:"Noto Sans Bengali","Plus Jakarta Sans",system-ui,sans-serif;padding:24px;color:#12211c;max-width:400px;margin:0 auto}
    h2{margin:0 0 4px;font-size:18px}
    .muted{color:#5f726b;font-size:12px}
    table{width:100%;border-collapse:collapse;margin-top:14px;font-size:13px}
    td{padding:6px 0;border-bottom:1px dashed #dce8e2}
    td:last-child{text-align:right;font-weight:700}
    .total{font-size:16px;color:#059669}
    @media print{button{display:none}}
  </style></head><body>
    <h2>${title}</h2>
    <div class="muted">${params.receiptNo} · ${formatDateTime(new Date().toISOString(), params.lang)}</div>
    <table>
      <tr><td>${params.lang === "bn" ? "ক্লায়েন্ট" : "Client"}</td><td>${params.clientCode ? `${params.clientCode} — ` : ""}${params.clientName}</td></tr>
      <tr><td>${params.lang === "bn" ? "পরিচয়" : "Identity"}</td><td>${params.identity}</td></tr>
      <tr><td>${params.lang === "bn" ? "ফোন" : "Phone"}</td><td>${params.phone || "—"}</td></tr>
      <tr><td>${params.lang === "bn" ? "প্যাকেজ" : "Package"}</td><td>${params.packageName || "—"}</td></tr>
      <tr><td>${params.lang === "bn" ? "বিলিং মাস" : "Billing Month"}</td><td>${params.billingMonth}${params.monthsCount > 1 ? ` (×${params.monthsCount})` : ""}</td></tr>
      <tr><td>${params.lang === "bn" ? "পেমেন্ট তারিখ" : "Payment Date"}</td><td>${params.paymentDate}</td></tr>
      <tr><td>${params.lang === "bn" ? "মাধ্যম" : "Method"}</td><td>${params.methodText}</td></tr>
      <tr><td>${params.lang === "bn" ? "সংগ্রহকারী" : "Received By"}</td><td>${params.receivedBy}</td></tr>
      <tr><td>${params.lang === "bn" ? "নতুন মেয়াদ" : "New Expiry"}</td><td>${params.newExpiryText}</td></tr>
      <tr><td>${params.lang === "bn" ? "নতুন বকেয়া" : "New Due"}</td><td>${params.newDueText}</td></tr>
      <tr><td>${params.lang === "bn" ? "নতুন অগ্রিম" : "New Advance"}</td><td>${params.newAdvText}</td></tr>
      ${params.note ? `<tr><td>${params.lang === "bn" ? "নোট" : "Note"}</td><td>${params.note}</td></tr>` : ""}
      <tr><td class="total">${params.lang === "bn" ? "মোট পরিশোধ" : "Total Paid"}</td><td class="total">${params.amountText}</td></tr>
    </table>
    <div style="margin-top:16px;text-align:center"><button onclick="window.print()">${params.lang === "bn" ? "প্রিন্ট করুন" : "Print"}</button></div>
  </body></html>`);
  w.document.close();
  setTimeout(() => { try { w.print(); } catch {} }, 250);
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
  onSuccess: (result?: RechargeResult) => void;
}) {
  const todayDhaka = new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 10);
  const currentMonth = todayDhaka.slice(0, 7);

  const [detail, setDetail] = useState<RechargeClientInfo>(client);
  const [rechargedMonths, setRechargedMonths] = useState<string[]>(client.rechargedMonths ?? []);
  const [collectors, setCollectors] = useState<CollectorOption[]>([]);
  const [receivedByUserId, setReceivedByUserId] = useState("");
  const [smsBalancePaisa, setSmsBalancePaisa] = useState<number>(0);

  const [billingMonth, setBillingMonth] = useState(currentMonth);
  const paymentDate = todayDhaka;
  const [method, setMethod] = useState<"cash" | "bkash_personal" | "nagad_personal" | "gateway" | "pay_system">("cash");
  const [couponCode, setCouponCode] = useState("");
  const [discountMode, setDiscountMode] = useState<"none" | "coupon" | "voucher">("none");
  const [couponDiscountPaisa, setCouponDiscountPaisa] = useState(0);
  const [couponMsg, setCouponMsg] = useState<string | null>(null);
  const [manualDiscountTaka, setManualDiscountTaka] = useState("");
  const [manualDiscountReason, setManualDiscountReason] = useState("");
  const [vatCfg, setVatCfg] = useState<{ vatEnabled: boolean; vatPercent: number }>({ vatEnabled: false, vatPercent: 0 });
  const [effectiveCapPaisa, setEffectiveCapPaisa] = useState(partialDueCapPaisa);
  const [paidTouched, setPaidTouched] = useState(false);
  const [includeBill, setIncludeBill] = useState(true);
  const [includeDue, setIncludeDue] = useState(() => (client.duePaisa ?? 0) > 0);
  const [duePayTaka, setDuePayTaka] = useState(() => String(Math.max(0, Math.round((client.duePaisa ?? 0) / 100))));
  const [includeAdvance, setIncludeAdvance] = useState(false);
  const [advanceInputTaka, setAdvanceInputTaka] = useState("");
  const [promiseDate, setPromiseDate] = useState("");
  const [trxId, setTrxId] = useState("");
  const [senderNumber, setSenderNumber] = useState("");
  const [note, setNote] = useState("");
  const [sendSms, setSendSms] = useState(false);
  const [printReceipt, setPrintReceipt] = useState(false);

  const [stage, setStage] = useState<"form" | "confirm" | "success">("form");
  const [result, setResult] = useState<RechargeResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api<{ vatEnabled?: boolean; vatPercent?: number; partialDueCapPaisa?: number }>("/v1/merchant/settings/invoice")
      .then((r) => {
        setVatCfg({ vatEnabled: Boolean(r.vatEnabled), vatPercent: Number(r.vatPercent ?? 0) });
        if (r.partialDueCapPaisa !== undefined) setEffectiveCapPaisa(Number(r.partialDueCapPaisa));
      })
      .catch(() => {});

    api<{ balancePaisa: number }>("/v1/merchant/sms/wallet")
      .then((w) => {
        const bal = Number(w.balancePaisa ?? 0);
        setSmsBalancePaisa(bal);
        if (bal > 0) setSendSms(true);
      })
      .catch(() => setSmsBalancePaisa(0));

    api<{ items: CollectorOption[] }>("/v1/merchant/billing/collectors")
      .then((r) => {
        setCollectors(r.items ?? []);
        const match = (r.items ?? []).find((u) => u.name === receivedByName);
        if (match) setReceivedByUserId(match.id);
      })
      .catch(() => {});

    api<{ client: Record<string, unknown>; money?: { billPaisa?: number }; payments?: { billingMonth?: string | null; isReversed?: boolean }[] }>(
      `/v1/merchant/clients/${client.id}/profile`,
    )
      .then((p) => {
        const cl = p.client ?? {};
        const months = (p.payments ?? [])
          .filter((x) => !x.isReversed && x.billingMonth)
          .map((x) => String(x.billingMonth));
        setRechargedMonths(months);
        setDetail((prev) => ({
          ...prev,
          code: String(cl.code ?? prev.code ?? ""),
          name: String(cl.name ?? prev.name),
          phone: String(cl.phone ?? prev.phone ?? ""),
          packageName: String(cl.packageName ?? prev.packageName ?? ""),
          pppoeUsername: cl.pppoeUsername ? String(cl.pppoeUsername) : prev.pppoeUsername ?? null,
          isMacUser: Boolean(cl.isMacUser ?? prev.isMacUser),
          macAddress: cl.macAddress ? String(cl.macAddress) : prev.macAddress ?? null,
          status: String(cl.status ?? prev.status ?? ""),
          billDay: Number(cl.billDay ?? prev.billDay ?? 5),
          billingSystem: cl.billingSystem === "date_to_date" ? "date_to_date" : "fixed_date",
          monthlyBillPaisa:
            p.money?.billPaisa != null
              ? Number(p.money.billPaisa)
              : cl.packagePricePaisa != null
                ? Math.max(0, Number(cl.packagePricePaisa) - Number(cl.discountPaisa ?? 0))
                : prev.monthlyBillPaisa,
          duePaisa: Number(cl.due_paisa ?? cl.duePaisa ?? prev.duePaisa ?? 0),
          advancePaisa: Number(cl.advance_paisa ?? cl.advancePaisa ?? prev.advancePaisa ?? 0),
          expiresOn: cl.expiresOn ? String(cl.expiresOn) : prev.expiresOn ?? null,
        }));
      })
      .catch(() => {});
  }, [client.id, receivedByName]);

  const billTaka = Math.max(0, Math.round(detail.monthlyBillPaisa / 100));
  const monthEnd = lastDayOfMonth(billingMonth);
  const prevSameMonthPaid = rechargedMonths.includes(billingMonth);
  const coveredByExpiry =
    Number(detail.duePaisa) === 0 &&
    detail.status === "active" &&
    Boolean(detail.expiresOn) &&
    String(detail.expiresOn) > monthEnd;

  const manualDiscNum = Number(manualDiscountTaka || 0);
  const manualDiscPaisa = Number.isFinite(manualDiscNum) && manualDiscNum > 0 ? Math.round(manualDiscNum * 100) : 0;
  const totalBillMonthsPaisa = detail.monthlyBillPaisa;
  const activeDiscountPaisa = couponDiscountPaisa > 0 ? couponDiscountPaisa : manualDiscPaisa;
  const discountExceedsBill = activeDiscountPaisa > totalBillMonthsPaisa;

  const afterDiscountPaisa = Math.max(0, totalBillMonthsPaisa - activeDiscountPaisa);
  const vatPaisa =
    vatCfg.vatEnabled && vatCfg.vatPercent > 0
      ? Math.round((afterDiscountPaisa * vatCfg.vatPercent) / 100)
      : 0;
  const payableForMonthsPaisa = afterDiscountPaisa + vatPaisa;

  const [paidTaka, setPaidTaka] = useState(() =>
    String(Math.round((payableForMonthsPaisa + Math.max(0, detail.duePaisa)) / 100)),
  );

  // Sync due checkbox & default due amount when profile loads
  useEffect(() => {
    if (detail.duePaisa > 0 && !paidTouched) {
      setIncludeDue(true);
      setDuePayTaka(String(Math.max(0, Math.round(detail.duePaisa / 100))));
    }
  }, [detail.duePaisa, paidTouched]);

  // Update suggested amount ONLY while the user has NOT manually typed a custom amount
  useEffect(() => {
    if (paidTouched) return;
    const dueWantedPaisa = includeDue
      ? Math.min(Math.max(0, detail.duePaisa), Math.max(0, Math.round(Number(duePayTaka || 0) * 100)))
      : 0;
    const advExtraNum = includeAdvance ? Math.max(0, Math.round(Number(advanceInputTaka || 0) * 100)) : 0;
    if (prevSameMonthPaid) {
      const advDefault = includeAdvance || !includeDue ? detail.monthlyBillPaisa : 0;
      setPaidTaka(String(Math.round(((advExtraNum || advDefault) + dueWantedPaisa) / 100)));
    } else {
      const billPart = includeBill ? payableForMonthsPaisa : 0;
      setPaidTaka(String(Math.round((billPart + dueWantedPaisa + advExtraNum) / 100)));
    }
  }, [payableForMonthsPaisa, detail.duePaisa, detail.monthlyBillPaisa, prevSameMonthPaid, paidTouched, includeBill, includeDue, duePayTaka, includeAdvance, advanceInputTaka]);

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
      setCouponDiscountPaisa(r.discountPaisa);
      setManualDiscountTaka("");
      setManualDiscountReason("");
      setCouponMsg(`${r.code}: -${formatMoney(r.discountPaisa, lang)}`);
    } catch (ex) {
      const msg1 = ex instanceof Error ? ex.message : "";
      if (msg1.toLowerCase().includes("exceed") || msg1.toLowerCase().includes("minimum")) {
        setDiscountMode("none");
        setCouponDiscountPaisa(0);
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
        setCouponDiscountPaisa(vr.discountPaisa);
        setManualDiscountTaka("");
        setManualDiscountReason("");
        setCouponMsg(`Voucher ${code.toUpperCase()}: -${formatMoney(vr.discountPaisa, lang)}`);
      } catch (ve) {
        setDiscountMode("none");
        setCouponDiscountPaisa(0);
        const vErr = ve instanceof Error ? ve.message : "Invalid coupon / voucher";
        setCouponMsg(vErr);
        setErr(vErr);
      }
    }
  };

  // Waterfall math with checkboxes + amount-driven expiry + auto-advance deduction
  const totalHandedNum = Number(paidTaka);
  const negativePaid = !Number.isFinite(totalHandedNum) || totalHandedNum < 0;
  const totalHandedPaisa = negativePaid ? 0 : Math.round(totalHandedNum * 100);
  const existingAdvPaisa = Math.max(0, detail.advancePaisa ?? 0);

  const requestedDuePaisa = includeDue
    ? Math.min(Math.max(0, detail.duePaisa), Math.max(0, Math.round(Number(duePayTaka || 0) * 100)))
    : 0;
  const payDuePaisa = includeDue ? Math.min(requestedDuePaisa, totalHandedPaisa) : 0;
  const remainingAfterDuePaisa = Math.max(0, totalHandedPaisa - payDuePaisa);

  const isAlreadyPaidMonth =
    prevSameMonthPaid ||
    (coveredByExpiry && remainingAfterDuePaisa + existingAdvPaisa <= payableForMonthsPaisa);
  const routeToAdvanceOnly = isAlreadyPaidMonth;

  let paidForMonthsPaisa = 0;
  let advanceAddedPaisa = 0;
  let advUsedForBillPaisa = 0;

  if (routeToAdvanceOnly || !includeBill) {
    advanceAddedPaisa = remainingAfterDuePaisa;
  } else {
    paidForMonthsPaisa = Math.min(payableForMonthsPaisa, remainingAfterDuePaisa);
    advanceAddedPaisa = Math.max(0, remainingAfterDuePaisa - payableForMonthsPaisa);
    if (paidForMonthsPaisa < payableForMonthsPaisa && existingAdvPaisa > 0) {
      advUsedForBillPaisa = Math.min(existingAdvPaisa, payableForMonthsPaisa - paidForMonthsPaisa);
    }
  }

  const dueOnlyMode = !routeToAdvanceOnly && !includeBill && payDuePaisa > 0 && advanceAddedPaisa === 0;
  const partialShortfallPaisa =
    routeToAdvanceOnly || !includeBill
      ? 0
      : Math.max(0, payableForMonthsPaisa - (paidForMonthsPaisa + advUsedForBillPaisa));
  const isPartial = !routeToAdvanceOnly && includeBill && partialShortfallPaisa > 0;
  const capExceeded =
    !routeToAdvanceOnly &&
    includeBill &&
    partialShortfallPaisa > effectiveCapPaisa;
  const newDuePreviewPaisa = Math.max(0, detail.duePaisa - payDuePaisa) + partialShortfallPaisa;

  const totalAdvPoolPaisa = Math.max(0, existingAdvPaisa - advUsedForBillPaisa) + advanceAddedPaisa;
  const advCoverage = calculateAdvanceCoverage(totalAdvPoolPaisa, detail.monthlyBillPaisa);
  const advMonthsFromPool = routeToAdvanceOnly || dueOnlyMode || partialShortfallPaisa > 0 ? 0 : advCoverage.months;
  const finalAdvancePreviewPaisa = routeToAdvanceOnly || dueOnlyMode || partialShortfallPaisa > 0 ? totalAdvPoolPaisa : advCoverage.remainingPaisa;

  const previewMonthsExtended =
    routeToAdvanceOnly || dueOnlyMode || capExceeded || !includeBill
      ? 0
      : 1 + advMonthsFromPool;
  const previewNewExpiry: string | null =
    previewMonthsExtended > 0 && paymentDate
      ? detail.billingSystem === "date_to_date"
        ? computeDateToDateRenewal(paymentDate as DateStr, (detail.expiresOn ?? null) as DateStr | null, previewMonthsExtended)
        : computeFixedDateRenewal(detail.billDay ?? 5, paymentDate as DateStr, (detail.expiresOn ?? null) as DateStr | null, previewMonthsExtended)
      : detail.expiresOn ?? null;

  const selectedCollectorName =
    collectors.find((u) => u.id === receivedByUserId)?.name || receivedByName;

  const methodLabel = (m: string) => {
    if (m === "bkash_personal") return t(lang, "bkashPersonalOpt");
    if (m === "nagad_personal") return t(lang, "nagadPersonalOpt");
    if (m === "gateway") return t(lang, "gatewayMethodOpt");
    if (m === "pay_system") return t(lang, "paySystemMethodOpt");
    return t(lang, "cashMethodOpt");
  };

  const identityLabel = detail.isMacUser
    ? `MAC: ${detail.macAddress || "—"}`
    : `PPPoE: ${detail.pppoeUsername || "—"}`;

  const validateAndReview = (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    if (negativePaid || totalHandedPaisa <= 0) {
      setErr(`${t(lang, "paidAmountLabel")}: amount must be positive`);
      return;
    }
    if (discountExceedsBill) {
      setErr("Discount cannot exceed the monthly bill");
      return;
    }
    if (manualDiscPaisa > 0 && !manualDiscountReason.trim()) {
      setErr(`${t(lang, "discountReasonLabel")} *`);
      return;
    }
    if (capExceeded) {
      setErr(`${t(lang, "paidAmountLabel")}: ${t(lang, "newDuePreview")} ${formatMoney(partialShortfallPaisa, lang)} > ${formatMoney(effectiveCapPaisa, lang)}`);
      return;
    }
    if (method !== "cash") {
      if (!trxId.trim()) {
        setErr(`${t(lang, "trxIdLabel")} *`);
        return;
      }
      if (!senderNumber.trim()) {
        setErr(`${t(lang, "senderNumberLabel")} *`);
        return;
      }
    }
    setStage("confirm");
  };

  const commitRecharge = async () => {
    setSaving(true);
    setErr(null);
    try {
      const res = await api<RechargeResult>("/v1/merchant/billing/recharge", {
        method: "POST",
        json: {
          clientId: client.id,
          billingMonth,
          monthsCount: 1,
          paymentDate,
          method,
          paidAmountTaka: Math.round(paidForMonthsPaisa) / 100,
          advanceExtraTaka: Math.round(advanceAddedPaisa) / 100,
          payDueTaka: Math.round(payDuePaisa) / 100,
          couponCode: discountMode === "coupon" && couponDiscountPaisa > 0 ? couponCode.trim() : null,
          voucherCode: discountMode === "voucher" && couponDiscountPaisa > 0 ? couponCode.trim() : null,
          voucherDoor: "office",
          manualDiscountTaka: couponDiscountPaisa > 0 ? 0 : Math.round(manualDiscPaisa) / 100,
          manualDiscountReason: couponDiscountPaisa > 0 ? null : (manualDiscountReason.trim() || null),
          trxId: trxId.trim() || null,
          senderNumber: senderNumber.trim() || null,
          note: note.trim() || null,
          promiseDate: isPartial && promiseDate ? promiseDate : null,
          receivedByUserId: receivedByUserId || undefined,
          sendSms: smsBalancePaisa > 0 ? sendSms : false,
          requireReferences: true,
        },
      });
      setResult(res);
      setStage("success");
      if (printReceipt) {
        openPrintableReceipt({
          receiptNo: res.receiptNo,
          clientCode: detail.code ?? "",
          clientName: detail.name,
          identity: identityLabel,
          phone: detail.phone ?? "",
          packageName: detail.packageName ?? "",
          billingMonth: res.billingMonth,
          monthsCount: res.monthsCount,
          paymentDate: res.paymentDate,
          amountText: formatMoney(res.totalCollectedPaisa, lang),
          methodText: methodLabel(res.method),
          receivedBy: res.receivedByName || selectedCollectorName,
          newExpiryText: res.newExpiresOn ? formatDisplayDate(res.newExpiresOn, lang) : "—",
          newDueText: formatMoney(res.newDuePaisa, lang),
          newAdvText: formatMoney(res.finalAdvancePaisa, lang),
          note: note.trim(),
          lang,
        });
      }
      onSuccess(res);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Recharge failed");
      setStage("form");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card" style={{ width: "min(640px, 96vw)", maxHeight: "92vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
        {/* Header with Full Client Identification */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10, paddingBottom: 10, borderBottom: "1px solid var(--line)", marginBottom: 12 }}>
          <div>
            <h3 style={{ display: "flex", alignItems: "center", gap: 8, margin: 0 }}>
              <ClientStatusDot online={detail.isOnline} lang={lang} />
              <span>{t(lang, "rechargeBtn")} — {detail.code ? `${detail.code} · ` : ""}{detail.name}</span>
            </h3>
            <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 4, display: "flex", gap: 10, flexWrap: "wrap" }}>
              <span>{identityLabel}</span>
              {detail.phone && <span>· {detail.phone}</span>}
              {detail.packageName && <span>· {detail.packageName}</span>}
            </div>
          </div>
          <button type="button" className="sc-btn" onClick={onClose} aria-label={t(lang, "cancel")}>×</button>
        </div>

        {/* Money & Expiry Strip */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(105px, 1fr))", gap: 8, marginBottom: 12, fontSize: 12 }}>
          <div className="card" style={{ padding: "8px 10px" }}>
            <div style={{ color: "var(--muted)" }}>{t(lang, "monthlyBillLabel")}</div>
            <div style={{ fontWeight: 800, fontSize: 14 }}>{formatMoney(detail.monthlyBillPaisa, lang)}</div>
          </div>
          <div className="card" style={{ padding: "8px 10px" }}>
            <div style={{ color: "var(--muted)" }}>{t(lang, "currentDueLabel")}</div>
            <div style={{ fontWeight: 800, fontSize: 14, color: detail.duePaisa > 0 ? "var(--red)" : "var(--green-600)" }}>
              {formatMoney(detail.duePaisa, lang)}
            </div>
          </div>
          <div className="card" style={{ padding: "8px 10px" }}>
            <div style={{ color: "var(--muted)" }}>{t(lang, "advanceBucketLabel")}</div>
            <div style={{ fontWeight: 800, fontSize: 14, color: existingAdvPaisa > 0 ? "var(--green-600)" : "var(--ink)" }}>
              {formatMoney(existingAdvPaisa, lang)}
            </div>
          </div>
          <div className="card" style={{ padding: "8px 10px" }}>
            <div style={{ color: "var(--muted)" }}>{t(lang, "currentExpiryLabel")}</div>
            <div style={{ fontWeight: 700, fontSize: 13 }}>{detail.expiresOn ? formatDisplayDate(detail.expiresOn, lang) : "—"}</div>
          </div>
          <div className="card" style={{ padding: "8px 10px", borderColor: previewMonthsExtended > 0 ? "var(--green-500)" : "var(--line)" }}>
            <div style={{ color: "var(--muted)" }}>{t(lang, "newExpiryPreviewLabel")}</div>
            <div style={{ fontWeight: 800, fontSize: 13, color: previewMonthsExtended > 0 ? "var(--green-600)" : "var(--ink)" }}>
              {previewNewExpiry ? formatDisplayDate(previewNewExpiry, lang) : "—"}
            </div>
          </div>
        </div>

        {err && <div className="error" style={{ marginBottom: 10 }}>{err}</div>}

        {stage === "form" && (
          <form onSubmit={validateAndReview} style={{ display: "grid", gap: 12 }}>
            {routeToAdvanceOnly && (
              <div className="banner" style={{ marginTop: 0, borderColor: "var(--amber)", background: "var(--amber-bg)", fontSize: 12.5 }}>
                <div>
                  <strong>{t(lang, "alreadyPaidMonthWarn")}</strong> {t(lang, "alreadyPaidAdvHint")}
                </div>
              </div>
            )}

            <div className="wiz-grid">
              <label className="wiz-field">
                <span>{t(lang, "billingMonthLabel")} *</span>
                <input type="month" value={billingMonth} onChange={(e) => setBillingMonth(e.target.value)} required />
              </label>
              <label className="wiz-field">
                <span>{t(lang, "paymentMethodLabel")} *</span>
                <select value={method} onChange={(e) => setMethod(e.target.value as typeof method)}>
                  <option value="cash">{t(lang, "cashMethodOpt")}</option>
                  <option value="bkash_personal">{t(lang, "bkashPersonalOpt")}</option>
                  <option value="nagad_personal">{t(lang, "nagadPersonalOpt")}</option>
                  <option value="gateway">{t(lang, "gatewayMethodOpt")}</option>
                  <option value="pay_system">{t(lang, "paySystemMethodOpt")}</option>
                </select>
              </label>
            </div>

            {/* Coupon / Voucher + Manual Discount */}
            <div style={{ border: "1px solid var(--line)", borderRadius: 10, padding: 10, background: "var(--surface2)", display: "grid", gap: 8 }}>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input
                  style={{ flex: 1, padding: "7px 10px", borderRadius: 8, border: "1px solid var(--line)", background: "var(--surface)", color: "var(--ink)" }}
                  placeholder={t(lang, "voucherCodeFieldLabel")}
                  value={couponCode}
                  onChange={(e) => setCouponCode(e.target.value)}
                />
                <button type="button" className="sc-btn" disabled={!couponCode.trim()} onClick={applyCoupon}>
                  {t(lang, "applyCouponBtn")}
                </button>
              </div>
              {couponMsg && <div style={{ fontSize: 12, color: "var(--green-600)", fontWeight: 600 }}>{couponMsg}</div>}
              {couponDiscountPaisa === 0 && !routeToAdvanceOnly && (
                <div className="wiz-grid">
                  <label className="wiz-field">
                    <span>{t(lang, "manualDiscountLabel")}</span>
                    <input
                      type="number"
                      min={0}
                      value={manualDiscountTaka}
                      onChange={(e) => setManualDiscountTaka(e.target.value)}
                      placeholder="0"
                    />
                  </label>
                  <label className="wiz-field">
                    <span>{t(lang, "discountReasonLabel")}{manualDiscPaisa > 0 ? " *" : ""}</span>
                    <input
                      value={manualDiscountReason}
                      onChange={(e) => setManualDiscountReason(e.target.value)}
                      required={manualDiscPaisa > 0}
                    />
                  </label>
                </div>
              )}
              <div style={{ fontSize: 12, color: "var(--muted)" }}>
                {t(lang, "subtotalAfterDiscLabel")}: <strong>{formatMoney(afterDiscountPaisa, lang)}</strong>
                {vatPaisa > 0 ? ` · VAT (${formatNum(vatCfg.vatPercent, lang)}%): ${formatMoney(vatPaisa, lang)}` : ""}
                {existingAdvPaisa > 0 ? ` · ${t(lang, "advanceBucketLabel")}: -${formatMoney(Math.min(existingAdvPaisa, payableForMonthsPaisa), lang)}` : ""}
                {` · ${t(lang, "payableTotalLabel")}: `}<strong>{formatMoney(Math.max(0, payableForMonthsPaisa - existingAdvPaisa), lang)}</strong>
              </div>
            </div>

            {/* Checkboxes: Monthly Bill / Collect Due / Advance */}
            <div style={{ border: "1px solid var(--line)", borderRadius: 10, padding: 10, background: "var(--surface2)", display: "grid", gap: 8, fontSize: 13 }}>
              <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, opacity: routeToAdvanceOnly ? 0.6 : 1 }}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <input
                    type="checkbox"
                    checked={!routeToAdvanceOnly && includeBill}
                    disabled={routeToAdvanceOnly}
                    onChange={(e) => { setPaidTouched(false); setIncludeBill(e.target.checked); }}
                    style={{ width: "auto", minHeight: 16 }}
                  />
                  <span>{t(lang, "monthlyBillLabel")} ({previewMonthsExtended > 0 ? `${previewMonthsExtended}×` : "0×"})</span>
                </span>
                <strong>{formatMoney(routeToAdvanceOnly ? 0 : payableForMonthsPaisa, lang)}</strong>
              </label>

              <div style={{ display: "grid", gap: 6 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <input
                      type="checkbox"
                      checked={includeDue}
                      onChange={(e) => {
                        setPaidTouched(false);
                        setIncludeDue(e.target.checked);
                        if (e.target.checked && Number(duePayTaka || 0) === 0 && detail.duePaisa > 0) {
                          setDuePayTaka(String(Math.round(detail.duePaisa / 100)));
                        }
                      }}
                      style={{ width: "auto", minHeight: 16 }}
                    />
                    <span>{t(lang, "collectDueBtn")} ({t(lang, "currentDueLabel")}: {formatMoney(detail.duePaisa, lang)})</span>
                  </label>
                  {includeDue ? (
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                      <input
                        type="number"
                        min={0}
                        max={Math.max(0, Math.round(detail.duePaisa / 100))}
                        step="1"
                        placeholder="0"
                        value={duePayTaka}
                        onChange={(e) => { setPaidTouched(false); setDuePayTaka(e.target.value); }}
                        style={{ width: 100, padding: "4px 8px", borderRadius: 6, border: "1px solid var(--line)", background: "var(--surface)", color: "var(--ink)", textAlign: "right" }}
                      />
                      <span style={{ fontSize: 12, color: "var(--muted)" }}>
                        {t(lang, "newDuePreview")}: <strong style={{ color: newDuePreviewPaisa > 0 ? "var(--red)" : "var(--green-600)" }}>{formatMoney(newDuePreviewPaisa, lang)}</strong>
                      </span>
                    </div>
                  ) : (
                    <strong style={{ color: detail.duePaisa > 0 ? "var(--red)" : "var(--muted)" }}>{formatMoney(detail.duePaisa, lang)}</strong>
                  )}
                </div>
              </div>

              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <input
                    type="checkbox"
                    checked={routeToAdvanceOnly || includeAdvance || advanceAddedPaisa > 0}
                    disabled={routeToAdvanceOnly}
                    onChange={(e) => { setPaidTouched(false); setIncludeAdvance(e.target.checked); if (!e.target.checked) setAdvanceInputTaka(""); }}
                    style={{ width: "auto", minHeight: 16 }}
                  />
                  <span>{t(lang, "advanceAmountLabel")}</span>
                </label>
                {includeAdvance && !routeToAdvanceOnly ? (
                  <input
                    type="number"
                    min={0}
                    step="1"
                    placeholder="0"
                    value={advanceInputTaka}
                    onChange={(e) => { setPaidTouched(false); setAdvanceInputTaka(e.target.value); }}
                    style={{ width: 120, padding: "4px 8px", borderRadius: 6, border: "1px solid var(--line)", background: "var(--surface)", color: "var(--ink)", textAlign: "right" }}
                  />
                ) : (
                  <strong style={{ color: "var(--green-600)" }}>{formatMoney(advanceAddedPaisa, lang)}</strong>
                )}
              </div>
            </div>

            {/* Paid Amount & Partial Due Promise Date */}
            <div className="wiz-grid">
              <label className="wiz-field">
                <span>{t(lang, "paidAmountLabel")} *</span>
                <input
                  type="number"
                  step="1"
                  min="1"
                  value={paidTaka}
                  onChange={(e) => { setPaidTouched(true); setPaidTaka(e.target.value); setErr(null); }}
                  required
                />
              </label>
              <label className="wiz-field">
                <span>{t(lang, "collectedByAutoLabel")}</span>
                <select value={receivedByUserId} onChange={(e) => setReceivedByUserId(e.target.value)}>
                  {collectors.length === 0 && <option value="">{receivedByName}</option>}
                  {collectors.map((u) => (
                    <option key={u.id} value={u.id}>{u.name} ({u.role})</option>
                  ))}
                </select>
              </label>
              {isPartial && (
                <label className="wiz-field full">
                  <span>{t(lang, "duePromiseDateLabel")}</span>
                  <DateInput value={promiseDate} onChange={setPromiseDate} />
                </label>
              )}
            </div>

            {/* Live Breakdown */}
            <div className="card" style={{ padding: 10, background: "var(--surface2)", fontSize: 12.5, display: "grid", gap: 4 }}>
              {isPartial && (
                <div style={{ color: capExceeded ? "var(--red)" : "var(--amber)", fontWeight: 700 }}>
                  {t(lang, "partialPaymentLabel")}: {formatMoney(partialShortfallPaisa, lang)} {t(lang, "newDuePreview")}
                  {capExceeded ? ` (> Cap ${formatMoney(effectiveCapPaisa, lang)})` : ` · ${t(lang, "lineTurnsOnMsg")}`}
                </div>
              )}
              {advUsedForBillPaisa > 0 && (
                <div style={{ display: "flex", justifyContent: "space-between", color: "var(--green-600)", fontWeight: 600 }}>
                  <span>{t(lang, "advanceBucketLabel")} → {t(lang, "monthlyBillLabel")}:</span>
                  <span>-{formatMoney(advUsedForBillPaisa, lang)}</span>
                </div>
              )}
              {advMonthsFromPool > 0 && (
                <div style={{ display: "flex", justifyContent: "space-between", color: "var(--green-600)", fontWeight: 600 }}>
                  <span>{t(lang, "advanceBucketLabel")} → {t(lang, "newExpiryPreviewLabel")}:</span>
                  <span>+{formatNum(advMonthsFromPool, lang)} {t(lang, "monthsUnitWord")}</span>
                </div>
              )}
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span>{t(lang, "monthlyBillLabel")} ({previewMonthsExtended > 0 ? `${previewMonthsExtended}×` : "0×"}):</span>
                <strong>{formatMoney(paidForMonthsPaisa, lang)}</strong>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span>{t(lang, "payPriorDueLabel")} ({formatMoney(detail.duePaisa, lang)}):</span>
                <strong>{formatMoney(payDuePaisa, lang)}</strong>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span>{t(lang, "advanceAmountLabel")}:</span>
                <strong>{formatMoney(advanceAddedPaisa, lang)}</strong>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", color: "var(--muted)", borderTop: "1px solid var(--line)", paddingTop: 4, marginTop: 2 }}>
                <span>{t(lang, "newDuePreview")} / {t(lang, "advanceAmountLabel")}:</span>
                <span>
                  <strong style={{ color: newDuePreviewPaisa > 0 ? "var(--red)" : "var(--ink)" }}>{formatMoney(newDuePreviewPaisa, lang)}</strong>
                  {" / "}
                  <strong style={{ color: finalAdvancePreviewPaisa > 0 ? "var(--green-600)" : "var(--ink)" }}>{formatMoney(finalAdvancePreviewPaisa, lang)}</strong>
                  {routeToAdvanceOnly || dueOnlyMode ? ` · ${t(lang, "lineUnchangedMsg")}` : ""}
                </span>
              </div>
            </div>

            {method !== "cash" && (
              <div className="wiz-grid">
                <label className="wiz-field">
                  <span>{t(lang, "trxIdLabel")} *</span>
                  <input required value={trxId} onChange={(e) => setTrxId(e.target.value)} />
                </label>
                <label className="wiz-field">
                  <span>{t(lang, "senderNumberLabel")} *</span>
                  <input required value={senderNumber} onChange={(e) => setSenderNumber(e.target.value)} placeholder="01XXXXXXXXX" />
                </label>
              </div>
            )}

            <label className="wiz-field">
              <span>{t(lang, "noteRemarkLabel")}</span>
              <input value={note} onChange={(e) => setNote(e.target.value)} />
            </label>

            {/* Checkboxes: Send SMS + Print Receipt */}
            <div style={{ display: "flex", gap: 16, flexWrap: "wrap", alignItems: "center", fontSize: 13 }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, opacity: smsBalancePaisa <= 0 ? 0.55 : 1 }}>
                <input
                  type="checkbox"
                  checked={smsBalancePaisa > 0 && sendSms}
                  disabled={smsBalancePaisa <= 0}
                  onChange={(e) => setSendSms(e.target.checked)}
                  style={{ width: "auto", minHeight: 16 }}
                />
                <span>
                  {t(lang, "sendSmsCheckboxLabel")}
                  {smsBalancePaisa <= 0 ? ` (${t(lang, "smsZeroDisabledHint")})` : ""}
                </span>
              </label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <input
                  type="checkbox"
                  checked={printReceipt}
                  onChange={(e) => setPrintReceipt(e.target.checked)}
                  style={{ width: "auto", minHeight: 16 }}
                />
                <span>{t(lang, "printReceiptCheckboxLabel")}</span>
              </label>
            </div>

            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", paddingTop: 10, borderTop: "1px solid var(--line)" }}>
              <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "cancel")}</button>
              <button type="submit" className="sc-btn primary">
                {t(lang, "reviewConfirmBtn")} ({formatMoney(totalHandedPaisa, lang)})
              </button>
            </div>
          </form>
        )}

        {stage === "confirm" && (
          <div style={{ display: "grid", gap: 12 }}>
            <div className="card" style={{ background: "var(--surface2)", padding: 14, display: "grid", gap: 6, fontSize: 13.5 }}>
              <h4 style={{ margin: "0 0 6px" }}>{t(lang, "confirmSummaryTitle")}</h4>
              <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t(lang, "clients")}:</span><strong>{detail.code ? `${detail.code} — ` : ""}{detail.name}</strong></div>
              <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t(lang, "billingMonthLabel")}:</span><strong>{billingMonth}{previewMonthsExtended > 1 ? ` (×${previewMonthsExtended})` : ""}</strong></div>
              <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t(lang, "paymentDateLabel")}:</span><strong>{formatDisplayDate(paymentDate, lang)}</strong></div>
              <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t(lang, "paymentMethodLabel")}:</span><strong>{methodLabel(method)}</strong></div>
              <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t(lang, "collectedByAutoLabel")}:</span><strong>{selectedCollectorName}</strong></div>
              <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t(lang, "paidAmountLabel")}:</span><strong style={{ color: "var(--green-600)" }}>{formatMoney(totalHandedPaisa, lang)}</strong></div>
              <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t(lang, "newDuePreview")}:</span><strong>{formatMoney(newDuePreviewPaisa, lang)}</strong></div>
              <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t(lang, "advanceAmountLabel")}:</span><strong>{formatMoney(finalAdvancePreviewPaisa, lang)}</strong></div>
              <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t(lang, "newExpiryPreviewLabel")}:</span><strong>{previewNewExpiry ? formatDisplayDate(previewNewExpiry, lang) : "—"}</strong></div>
            </div>
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
              <button type="button" className="sc-btn" onClick={() => setStage("form")} disabled={saving}>{t(lang, "backEditBtn")}</button>
              <button type="button" className="sc-btn primary" onClick={commitRecharge} disabled={saving}>
                {saving ? t(lang, "saving") : t(lang, "confirmRechargeBtn")}
              </button>
            </div>
          </div>
        )}

        {stage === "success" && result && (
          <div style={{ display: "grid", gap: 12 }}>
            <div className="success">
              {t(lang, "rechargeSuccessTitle")} · {t(lang, "receiptNoLabel")}: <strong>{result.receiptNo}</strong>
            </div>
            <div className="card" style={{ background: "var(--surface2)", padding: 14, display: "grid", gap: 6, fontSize: 13.5 }}>
              <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t(lang, "paidAmountLabel")}:</span><strong>{formatMoney(result.totalCollectedPaisa, lang)}</strong></div>
              <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t(lang, "billingMonthLabel")}:</span><strong>{result.billingMonth}{result.monthsCount > 1 ? ` (×${result.monthsCount})` : ""}</strong></div>
              <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t(lang, "paymentMethodLabel")}:</span><strong>{methodLabel(result.method)}</strong></div>
              <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t(lang, "collectedByAutoLabel")}:</span><strong>{result.receivedByName || selectedCollectorName}</strong></div>
              <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t(lang, "newDuePreview")}:</span><strong>{formatMoney(result.newDuePaisa, lang)}</strong></div>
              <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t(lang, "advanceAmountLabel")}:</span><strong>{formatMoney(result.finalAdvancePaisa, lang)}</strong></div>
              <div style={{ display: "flex", justifyContent: "space-between" }}><span>{t(lang, "newExpiryPreviewLabel")}:</span><strong>{result.newExpiresOn ? formatDisplayDate(result.newExpiresOn, lang) : "—"}</strong></div>
            </div>
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
              <button
                type="button"
                className="sc-btn"
                onClick={() =>
                  openPrintableReceipt({
                    receiptNo: result.receiptNo,
                    clientCode: detail.code ?? "",
                    clientName: detail.name,
                    identity: identityLabel,
                    phone: detail.phone ?? "",
                    packageName: detail.packageName ?? "",
                    billingMonth: result.billingMonth,
                    monthsCount: result.monthsCount,
                    paymentDate: result.paymentDate,
                    amountText: formatMoney(result.totalCollectedPaisa, lang),
                    methodText: methodLabel(result.method),
                    receivedBy: result.receivedByName || selectedCollectorName,
                    newExpiryText: result.newExpiresOn ? formatDisplayDate(result.newExpiresOn, lang) : "—",
                    newDueText: formatMoney(result.newDuePaisa, lang),
                    newAdvText: formatMoney(result.finalAdvancePaisa, lang),
                    note: note.trim(),
                    lang,
                  })
                }
              >
                {t(lang, "printReceiptBtn")}
              </button>
              <button type="button" className="sc-btn primary" onClick={onClose}>{t(lang, "doneBtn")}</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
