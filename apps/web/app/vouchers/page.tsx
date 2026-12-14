"use client";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDisplayDate, formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";

interface RankRow {
  clientId: string;
  code: string;
  name: string;
  pppoeUsername: string;
  packageName: string;
  score: number | null;
  band: "good" | "medium" | "risk" | "insufficient_data";
  tickets90d: number;
  highTicketFlag: boolean;
  monthsActive: number;
}

export default function VouchersAndRankingPage() {
  const { lang } = useAppShell();
  const [tab, setTab] = useState<"ranking" | "issue" | "printed" | "referrals" | "locks">("ranking");
  const [ranks, setRanks] = useState<RankRow[]>([]);
  const [batches, setBatches] = useState<any>({ batches: [], vouchers: [], locks: [] });
  const [referrals, setReferrals] = useState<any[]>([]);
  const [pickedIds, setPickedIds] = useState<string[]>([]);

  // Issue form
  const [kind, setKind] = useState<"pppoe_offer" | "printed">("pppoe_offer");
  const [title, setTitle] = useState("");
  const [offerText, setOfferText] = useState("");
  const [discountType, setDiscountType] = useState<"fixed" | "percent">("fixed");
  const [discountVal, setDiscountVal] = useState("100");
  const [validityDays, setValidityDays] = useState("15");
  const [qty, setQty] = useState("10");
  const [issuedOnce, setIssuedOnce] = useState<{ plainCodeOnce: string; maskedCode: string; expiresAt: string }[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  // Referral form
  const [refClients, setRefClients] = useState<{ id: string; code: string; name: string }[]>([]);
  const [referrerId, setReferrerId] = useState("");
  const [referredId, setReferredId] = useState("");
  const [bonusTaka, setBonusTaka] = useState("200");

  const load = useCallback(() => {
    api<{ items: RankRow[] }>("/v1/merchant/vouchers/ranking").then((r) => setRanks(r.items)).catch(() => {});
    api<typeof batches>("/v1/merchant/vouchers/batches").then(setBatches).catch(() => {});
    api<{ items: any[] }>("/v1/merchant/vouchers/referrals").then((r) => setReferrals(r.items)).catch(() => {});
    api<{ items: typeof refClients }>("/v1/merchant/clients?pageSize=200").then((r) => setRefClients(r.items)).catch(() => {});
  }, []);

  useEffect(() => { load(); }, [load]);

  const togglePick = (id: string) =>
    setPickedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  async function submitIssue(e: FormEvent) {
    e.preventDefault();
    setNotice(null);
    const res = await api<{ issuedCount: number; skippedRotation: string[]; vouchers: typeof issuedOnce }>("/v1/merchant/vouchers/issue", {
      method: "POST",
      json: {
        kind,
        title,
        offerText: offerText || undefined,
        discountType,
        discountValueTakaOrPct: Number(discountVal),
        validityDays: kind === "printed" ? 365 : Number(validityDays || 15),
        clientIds: kind === "pppoe_offer" ? pickedIds : undefined,
        quantity: kind === "printed" ? Number(qty || 10) : undefined,
      },
    });
    setIssuedOnce(res.vouchers ?? []);
    setNotice(`Issued: ${formatNum(res.issuedCount, lang)} · Skipped (rotation/cap): ${formatNum(res.skippedRotation.length, lang)}`);
    load();
  }

  return (
    <Shell>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 12 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "vouchersNav")}</h2>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button type="button" className={`sc-btn ${tab === "ranking" ? "primary" : ""}`} onClick={() => setTab("ranking")}>{t(lang, "clientRankingTitle")}</button>
          <button type="button" className={`sc-btn ${tab === "issue" ? "primary" : ""}`} onClick={() => { setKind("pppoe_offer"); setTab("issue"); }}>{t(lang, "pppoeOfferIssueBtn")}</button>
          <button type="button" className={`sc-btn ${tab === "printed" ? "primary" : ""}`} onClick={() => { setKind("printed"); setTab("printed"); }}>{t(lang, "bearerPrintedBtn")}</button>
          <button type="button" className={`sc-btn ${tab === "referrals" ? "primary" : ""}`} onClick={() => setTab("referrals")}>{t(lang, "referralsTitle")}</button>
          <button type="button" className={`sc-btn ${tab === "locks" ? "primary" : ""}`} onClick={() => setTab("locks")}>{t(lang, "lockedClientsTitle")} ({formatNum(batches.locks.length, lang)})</button>
        </div>
      </div>

      {notice && <div className="notice" style={{ marginBottom: 12 }}>{notice}</div>}

      {tab === "ranking" && (
        <div className="card">
          <div style={{ display: "flex", gap: 8, marginBottom: 10, flexWrap: "wrap", alignItems: "center" }}>
            <button type="button" className="sc-btn" onClick={() => setPickedIds(ranks.filter((r) => r.score !== null).slice(0, 10).map((r) => r.clientId))}>Top 10</button>
            <button type="button" className="sc-btn" onClick={() => setPickedIds(ranks.filter((r) => r.score !== null).slice(0, 30).map((r) => r.clientId))}>Top 30</button>
            <button type="button" className="sc-btn primary" disabled={pickedIds.length === 0} onClick={() => { setKind("pppoe_offer"); setTab("issue"); }}>
              {t(lang, "pppoeOfferIssueBtn")} ({formatNum(pickedIds.length, lang)})
            </button>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Pick</th>
                  <th>{t(lang, "clientIdCol")}</th>
                  <th>{t(lang, "nameCol")}</th>
                  <th>PPPoE</th>
                  <th>Score (100)</th>
                  <th>Band</th>
                  <th>Tickets (90d)</th>
                </tr>
              </thead>
              <tbody>
                {ranks.map((r) => (
                  <tr key={r.clientId}>
                    <td><input type="checkbox" checked={pickedIds.includes(r.clientId)} onChange={() => togglePick(r.clientId)} /></td>
                    <td>{r.code}</td>
                    <td>{r.name}</td>
                    <td><code>{r.pppoeUsername}</code></td>
                    <td><strong>{r.score == null ? "—" : formatNum(r.score, lang)}</strong></td>
                    <td>
                      <span className={`pill ${r.band === "good" ? "green" : r.band === "medium" ? "amber" : r.band === "risk" ? "red" : "gray"}`}>
                        {r.band === "insufficient_data" ? "Insufficient data (<2m)" : r.band.toUpperCase()}
                      </span>
                    </td>
                    <td>
                      {formatNum(r.tickets90d, lang)}
                      {r.highTicketFlag && <span className="pill amber" style={{ marginLeft: 6 }}>Service review needed</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {(tab === "issue" || tab === "printed") && (
        <div className="card">
          <form className="form" onSubmit={submitIssue} style={{ marginBottom: 14 }}>
            <label>Title *<input required value={title} onChange={(e) => setTitle(e.target.value)} /></label>
            <label>Offer Text<input value={offerText} onChange={(e) => setOfferText(e.target.value)} /></label>
            <div className="wiz-grid">
              <label>Discount Type (mutually exclusive)
                <select value={discountType} onChange={(e) => setDiscountType(e.target.value as "fixed" | "percent")}>
                  <option value="fixed">Fixed Amount (৳)</option>
                  <option value="percent">Percentage of Bill (%)</option>
                </select>
              </label>
              <label>{discountType === "fixed" ? "Amount (৳)" : "Percent (%)"}
                <input type="number" min={1} max={discountType === "percent" ? 100 : 100000} required value={discountVal} onChange={(e) => setDiscountVal(e.target.value)} />
              </label>
              {kind === "printed" ? (
                <label>{t(lang, "issuedQtyLabel")} (365-day bearer)<input type="number" min={1} max={500} value={qty} onChange={(e) => setQty(e.target.value)} /></label>
              ) : (
                <label>Expiry Days (default 15)<input type="number" min={1} max={365} value={validityDays} onChange={(e) => setValidityDays(e.target.value)} /></label>
              )}
            </div>
            <button type="submit" className="sc-btn primary" disabled={kind === "pppoe_offer" && pickedIds.length === 0}>
              {kind === "printed" ? t(lang, "bearerPrintedBtn") : `${t(lang, "pppoeOfferIssueBtn")} (${formatNum(pickedIds.length, lang)})`}
            </button>
          </form>

          {issuedOnce.length > 0 && (
            <div className="banner" style={{ marginBottom: 12 }}>
              <strong>Codes Shown Once at Creation (print/export now — stored masked in DB):</strong>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
                {issuedOnce.map((v, i) => (
                  <div key={i} className="card" style={{ padding: 10, minWidth: 160 }}>
                    <code style={{ fontSize: 16, fontWeight: 700 }}>{v.plainCodeOnce}</code>
                    <div style={{ fontSize: 11, color: "var(--muted)" }}>Exp: {formatDisplayDate(v.expiresAt, lang)}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>Kind</th><th>Masked Code</th><th>{t(lang, "nameCol")}</th><th>{t(lang, "statusCol")}</th><th>Door</th><th>Expire</th></tr>
              </thead>
              <tbody>
                {batches.vouchers.map((v: any) => (
                  <tr key={v.id}>
                    <td>{v.kind}{v.isBearer ? " (Bearer)" : ""}</td>
                    <td><code>{v.maskedCode}</code></td>
                    <td>{v.clientName ?? "—"}</td>
                    <td><span className={`pill ${v.status === "active" ? "green" : v.status === "redeemed" ? "blue" : "red"}`}>{formatStatusLabel(v.status, lang)}</span></td>
                    <td>{v.redeemedDoor ?? "—"}</td>
                    <td>{formatDisplayDate(v.expiresAt, lang)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === "referrals" && (
        <div className="card">
          <form className="form" style={{ marginBottom: 14 }} onSubmit={async (e) => {
            e.preventDefault();
            const res = await api<{ awardedBonusPaisa?: number; credited?: boolean }>("/v1/merchant/vouchers/referrals", {
              method: "POST",
              json: { referrerClientId: referrerId, referredClientId: referredId, bonusTaka: Number(bonusTaka) },
            });
            setNotice(res.credited ? `Bonus credited to Advance: ${formatMoney(res.awardedBonusPaisa ?? 0, lang)}` : "Referral link saved (pending payment + active line within 1 month)");
            load();
          }}>
            <div className="wiz-grid">
              <label>Referrer Client
                <select required value={referrerId} onChange={(e) => setReferrerId(e.target.value)}>
                  <option value="">{t(lang, "selectShort")}</option>
                  {refClients.map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name}</option>)}
                </select>
              </label>
              <label>New Referred Client
                <select required value={referredId} onChange={(e) => setReferredId(e.target.value)}>
                  <option value="">{t(lang, "selectShort")}</option>
                  {refClients.map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name}</option>)}
                </select>
              </label>
              <label>Bonus (৳ max = referrer bill)
                <input type="number" min={0} required value={bonusTaka} onChange={(e) => setBonusTaka(e.target.value)} />
              </label>
            </div>
            <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
          </form>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Referrer</th><th>Referred</th><th>Requested</th><th>Awarded (Advance)</th><th>{t(lang, "statusCol")}</th></tr></thead>
              <tbody>
                {referrals.map((r) => (
                  <tr key={r.id}>
                    <td>{r.referrerCode} — {r.referrerName}</td>
                    <td>{r.referredCode} — {r.referredName}</td>
                    <td>{formatMoney(r.requestedBonusPaisa, lang)}</td>
                    <td><strong>{formatMoney(r.awardedBonusPaisa, lang)}</strong></td>
                    <td><span className={`pill ${r.status === "credited" ? "green" : r.status === "expired_window" ? "red" : "amber"}`}>{r.status}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === "locks" && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>{t(lang, "clientIdCol")}</th><th>{t(lang, "nameCol")}</th><th>PPPoE</th><th>Failed Attempts</th><th>{t(lang, "actionsCol")}</th></tr></thead>
            <tbody>
              {batches.locks.map((l: any) => (
                <tr key={l.clientId}>
                  <td>{l.code}</td>
                  <td>{l.name}</td>
                  <td><code>{l.pppoeUsername}</code></td>
                  <td>{formatNum(l.failedAttempts, lang)}</td>
                  <td>
                    <button type="button" className="sc-btn primary" onClick={() => api(`/v1/merchant/vouchers/locks/${l.clientId}/unlock`, { method: "POST" }).then(load)}>
                      {t(lang, "unlockVoucherBtn")}
                    </button>
                  </td>
                </tr>
              ))}
              {batches.locks.length === 0 && <tr><td colSpan={5} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </Shell>
  );
}
