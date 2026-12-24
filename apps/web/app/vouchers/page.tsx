"use client";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ClientBulkBar, PickPage, PickRow, usePicks } from "../../components/ClientBulkBar";
import { QrCodeSvg } from "../../components/QrCodeSvg";
import { SectionTrash } from "../../components/SectionTrash";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDisplayDate, formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { downloadCsv } from "../../lib/csv";
import { errText } from "../../lib/errors";
import { t, tf } from "../../lib/i18n";
import { TableBox, useTableRows } from "../../components/TableBox";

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

interface WinBackRow {
  clientId: string;
  code: string;
  name: string;
  pppoeUsername: string;
  phone: string;
  packageName: string;
  status: string;
  expiresOn: string | null;
  lastSeenAt: string | null;
  daysAgo: number;
  duePaisa: string;
}

export default function VouchersAndRankingPage() {
  const { lang, me } = useAppShell();
  const [tab, setTab] = useState<"ranking" | "winback" | "issue" | "printed" | "referrals" | "locks">("ranking");
  const [ranks, setRanks] = useState<RankRow[]>([]);
  const [winBack, setWinBack] = useState<WinBackRow[]>([]);
  const [batches, setBatches] = useState<any>({ batches: [], vouchers: [], locks: [] });
  const [referrals, setReferrals] = useState<any[]>([]);
  const picks = usePicks();
  const pickedIds = [...picks.ids];
  const [list, setList] = useState<"ranking" | "winback">("ranking");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const rankTable = useTableRows(ranks, {
    code: (r) => r.code, name: (r) => r.name, login: (r) => r.pppoeUsername, score: (r) => r.score, band: (r) => r.band, tickets: (r) => r.tickets90d,
  });
  const backTable = useTableRows(winBack, {
    code: (r) => r.code, name: (r) => r.name, login: (r) => r.pppoeUsername, phone: (r) => r.phone, expires: (r) => r.expiresOn, days: (r) => r.daysAgo, status: (r) => r.status,
  });

  // Issue form
  const [kind, setKind] = useState<"pppoe_offer" | "printed">("pppoe_offer");
  const [title, setTitle] = useState("");
  const [offerText, setOfferText] = useState("");
  const [discountType, setDiscountType] = useState<"fixed" | "percent">("fixed");
  const [discountVal, setDiscountVal] = useState("100");
  const [validityDays, setValidityDays] = useState("15");
  const [qty, setQty] = useState("10");
  const [issuedOnce, setIssuedOnce] = useState<{ plainCodeOnce: string; maskedCode: string; expiresAt: string }[]>([]);
  const [lastIssuedMeta, setLastIssuedMeta] = useState<{ title: string; discountType: string; discountVal: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Referral form
  const [refClients, setRefClients] = useState<{ id: string; code: string; name: string }[]>([]);
  const [referrerId, setReferrerId] = useState("");
  const [referredId, setReferredId] = useState("");
  const [bonusTaka, setBonusTaka] = useState("200");

  const load = useCallback(() => {
    api<{ items: RankRow[] }>("/v1/merchant/vouchers/ranking").then((r) => setRanks(r.items)).catch(() => {});
    api<{ items: WinBackRow[] }>("/v1/merchant/vouchers/win-back").then((r) => setWinBack(r.items)).catch(() => {});
    api<typeof batches>("/v1/merchant/vouchers/batches").then(setBatches).catch(() => {});
    api<{ items: any[] }>("/v1/merchant/vouchers/referrals").then((r) => setReferrals(r.items)).catch(() => {});
    api<{ items: typeof refClients }>("/v1/merchant/clients?pageSize=200").then((r) => setRefClients(r.items)).catch(() => {});
  }, []);

  useEffect(() => { load(); }, [load]);

  /** Ticks made in one list do not carry over to the other. */
  const openList = (next: "ranking" | "winback") => {
    if (next !== list) {
      picks.set([]);
      setList(next);
    }
    setTab(next);
  };

  async function submitIssue(e: FormEvent) {
    e.preventDefault();
    setNotice(null);
    setErr(null);
    setBusy(true);
    try {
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
      setLastIssuedMeta({ title, discountType, discountVal });
      const n = formatNum(res.issuedCount, lang);
      setNotice(kind === "printed" ? `${t(lang, "savedMsg")} (${n})` : tf(lang, "vch_issued", { n, s: formatNum(res.skippedRotation.length, lang) }));
      if (kind === "pppoe_offer") picks.set([]);
      load();
    } catch (ex) {
      setErr(ex);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 12 }}>
        <h2 style={{ margin: 0 }}>{t(lang, "vouchersNav")}</h2>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button type="button" className={`sc-btn ${tab === "ranking" ? "primary" : ""}`} onClick={() => openList("ranking")}>{t(lang, "clientRankingTitle")}</button>
          <button type="button" className={`sc-btn ${tab === "winback" ? "primary" : ""}`} onClick={() => openList("winback")}>
            {t(lang, "winBackTabTitle")} ({formatNum(winBack.length, lang)})
          </button>
          <button type="button" className={`sc-btn ${tab === "issue" ? "primary" : ""}`} onClick={() => { setKind("pppoe_offer"); setTab("issue"); }}>{t(lang, "pppoeOfferIssueBtn")}</button>
          <button type="button" className={`sc-btn ${tab === "printed" ? "primary" : ""}`} onClick={() => { setKind("printed"); setTab("printed"); }}>{t(lang, "bearerPrintedBtn")}</button>
          <button type="button" className={`sc-btn ${tab === "referrals" ? "primary" : ""}`} onClick={() => setTab("referrals")}>{t(lang, "referralsTitle")}</button>
          <button type="button" className={`sc-btn ${tab === "locks" ? "primary" : ""}`} onClick={() => setTab("locks")}>{t(lang, "lockedClientsTitle")} ({formatNum(batches.locks.length, lang)})</button>
          {(me?.role === "merchant" || me?.permissions.includes("settings.manage")) && <SectionTrash section="vouchers" lang={lang} onRestored={load} />}
        </div>
      </div>

      {notice && <div className="notice" style={{ marginBottom: 12 }}>{notice}</div>}
      {err !== null && <div className="error" role="alert" style={{ marginBottom: 12 }}>{errText(lang, err)}</div>}

      {tab === "ranking" && (
        <div className="card">
          <div style={{ display: "flex", gap: 8, marginBottom: 10, flexWrap: "wrap", alignItems: "center" }}>
            <button type="button" className="sc-btn" onClick={() => picks.set(ranks.filter((r) => r.score !== null).slice(0, 10).map((r) => r.clientId))}>{t(lang, "top10Btn")}</button>
            <button type="button" className="sc-btn" onClick={() => picks.set(ranks.filter((r) => r.score !== null).slice(0, 30).map((r) => r.clientId))}>{t(lang, "top30Btn")}</button>
            <button type="button" className="sc-btn primary" disabled={pickedIds.length === 0} onClick={() => { setKind("pppoe_offer"); setTab("issue"); }}>
              {t(lang, "pppoeOfferIssueBtn")} ({formatNum(pickedIds.length, lang)})
            </button>
          </div>
          <TableBox
            pager={rankTable.pager}
            sort={rankTable.sort}
            left={
              <ClientBulkBar
                picks={picks}
                allIds={ranks.map((r) => r.clientId)}
                onDone={load}
                onExport={() => downloadCsv("client-ranking", [
                  [t(lang, "clientIdCol"), t(lang, "nameCol"), "PPPoE", t(lang, "packageCol"), t(lang, "scoreCol"), t(lang, "bandCol"), t(lang, "tickets90dCol")],
                  ...ranks.filter((r) => picks.ids.has(r.clientId)).map((r) => [
                    r.code, r.name, r.pppoeUsername, r.packageName, r.score,
                    r.band === "insufficient_data" ? t(lang, "insufficientDataLabel") : formatStatusLabel(r.band, lang), r.tickets90d,
                  ]),
                ])}
              />
            }
          >
            <table>
              <thead>
                <tr>
                  <th><PickPage picks={picks} ids={rankTable.shown.map((r) => r.clientId)} /></th>
                  <th data-key="code">{t(lang, "clientIdCol")}</th>
                  <th data-key="name">{t(lang, "nameCol")}</th>
                  <th data-key="login">PPPoE</th>
                  <th data-key="score">{t(lang, "scoreCol")}</th>
                  <th data-key="band">{t(lang, "bandCol")}</th>
                  <th data-key="tickets">{t(lang, "tickets90dCol")}</th>
                </tr>
              </thead>
              <tbody>
                {rankTable.shown.map((r) => (
                  <tr key={r.clientId}>
                    <td><PickRow picks={picks} id={r.clientId} label={r.name} /></td>
                    <td>{formatNum(r.code, lang)}</td>
                    <td>{r.name}</td>
                    <td><code>{r.pppoeUsername}</code></td>
                    <td><strong>{r.score == null ? "—" : formatNum(r.score, lang)}</strong></td>
                    <td>
                      <span className={`pill ${r.band === "good" ? "green" : r.band === "medium" ? "amber" : r.band === "risk" ? "red" : "gray"}`}>
                        {r.band === "insufficient_data" ? t(lang, "insufficientDataLabel") : formatStatusLabel(r.band, lang)}
                      </span>
                    </td>
                    <td>
                      {formatNum(r.tickets90d, lang)}
                      {r.highTicketFlag && <span className="pill amber" style={{ marginLeft: 6 }}>{t(lang, "serviceReviewNeededLabel")}</span>}
                    </td>
                  </tr>
                ))}
                {ranks.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </TableBox>
        </div>
      )}

      {tab === "winback" && (
        <div className="card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
            <div style={{ fontSize: 13, color: "var(--muted)" }}>{t(lang, "winBackSubtitle")}</div>
            <button
              type="button"
              className="sc-btn primary"
              disabled={pickedIds.length === 0}
              onClick={() => {
                setKind("pppoe_offer");
                setTitle(lang === "bn" ? "উইন-ব্যাক বিশেষ ছাড়" : "Win-Back Comeback Offer");
                setTab("issue");
              }}
            >
              {t(lang, "issueWinBackOfferBtn")} ({formatNum(pickedIds.length, lang)})
            </button>
          </div>
          <TableBox
            pager={backTable.pager}
            sort={backTable.sort}
            left={
              <ClientBulkBar
                picks={picks}
                allIds={winBack.map((r) => r.clientId)}
                onDone={load}
                onExport={() => downloadCsv("win-back", [
                  [t(lang, "clientIdCol"), t(lang, "nameCol"), "PPPoE", t(lang, "phone"), t(lang, "packageCol"), t(lang, "expireCol"), t(lang, "daysAgoCol"), t(lang, "dueAmountCol"), t(lang, "statusCol")],
                  ...winBack.filter((r) => picks.ids.has(r.clientId)).map((r) => [
                    r.code, r.name, r.pppoeUsername, r.phone, r.packageName, r.expiresOn, r.daysAgo, Number(r.duePaisa) / 100, formatStatusLabel(r.status, lang),
                  ]),
                ])}
              />
            }
          >
            <table>
              <thead>
                <tr>
                  <th><PickPage picks={picks} ids={backTable.shown.map((r) => r.clientId)} /></th>
                  <th data-key="code">{t(lang, "clientIdCol")}</th>
                  <th data-key="name">{t(lang, "nameCol")}</th>
                  <th data-key="login">PPPoE</th>
                  <th data-key="phone">{t(lang, "phone")}</th>
                  <th data-key="expires">{t(lang, "expireCol")}</th>
                  <th data-key="days">{t(lang, "daysAgoCol")}</th>
                  <th data-key="status">{t(lang, "statusCol")}</th>
                </tr>
              </thead>
              <tbody>
                {backTable.shown.map((wb) => (
                  <tr key={wb.clientId}>
                    <td><PickRow picks={picks} id={wb.clientId} label={wb.name} /></td>
                    <td>{formatNum(wb.code, lang)}</td>
                    <td>{wb.name}</td>
                    <td><code>{wb.pppoeUsername}</code></td>
                    <td>{formatNum(wb.phone, lang)}</td>
                    <td>{formatDisplayDate(wb.expiresOn, lang)}</td>
                    <td><strong>{formatNum(wb.daysAgo, lang)}</strong></td>
                    <td><span className="pill red">{formatStatusLabel(wb.status, lang)}</span></td>
                  </tr>
                ))}
                {winBack.length === 0 && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </TableBox>
        </div>
      )}

      {(tab === "issue" || tab === "printed") && (
        <div className="card">
          <form className="form" style={{ maxWidth: "100%", marginBottom: 14 }} onSubmit={submitIssue}>
            <div className="wiz-grid">
              <label>{t(lang, "voucherTitleField")}<input required value={title} onChange={(e) => setTitle(e.target.value)} /></label>
              <label>{t(lang, "voucherOfferTextField")}<input value={offerText} onChange={(e) => setOfferText(e.target.value)} /></label>
            </div>
            <div className="wiz-grid">
              <label>{t(lang, "discountTypeField")}
                <select value={discountType} onChange={(e) => setDiscountType(e.target.value as "fixed" | "percent")}>
                  <option value="fixed">{t(lang, "fixedDiscountOpt")}</option>
                  <option value="percent">{t(lang, "percentDiscountOpt")}</option>
                </select>
              </label>
              <label>{discountType === "fixed" ? t(lang, "fixedDiscountOpt") : t(lang, "percentDiscountOpt")}
                <input type="number" min={1} max={discountType === "percent" ? 100 : 100000} required value={discountVal} onChange={(e) => setDiscountVal(e.target.value)} />
              </label>
              {kind === "printed" ? (
                <label>{t(lang, "issuedQtyLabel")} ({t(lang, "bearerYearNote")})
                  <input type="number" min={1} max={500} value={qty} onChange={(e) => setQty(e.target.value)} />
                </label>
              ) : (
                <label>{t(lang, "expiryDaysLabel")} ({formatNum(15, lang)})
                  <input type="number" min={1} max={365} value={validityDays} onChange={(e) => setValidityDays(e.target.value)} />
                </label>
              )}
            </div>
            <button type="submit" className="sc-btn primary" disabled={busy || (kind === "pppoe_offer" && pickedIds.length === 0)}>
              {kind === "printed" ? t(lang, "bearerPrintedBtn") : `${t(lang, "pppoeOfferIssueBtn")} (${formatNum(pickedIds.length, lang)})`}
            </button>
          </form>

          {issuedOnce.length > 0 && (
            <div className="banner" style={{ marginBottom: 12, display: "grid", gap: 10 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                <strong>{t(lang, "codesOnceBanner")}</strong>
                <button type="button" className="sc-btn" onClick={() => window.print()}>{t(lang, "printCardsBtn")}</button>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(230px, 1fr))", gap: 10 }}>
                {issuedOnce.map((v, i) => (
                  <div key={i} className="card" style={{ padding: 10, display: "flex", gap: 10, alignItems: "center", borderStyle: "dashed" }}>
                    <QrCodeSvg value={v.plainCodeOnce} size={78} />
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 11.5, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {lastIssuedMeta?.title || "AutoNovaQ"}
                      </div>
                      <code style={{ fontSize: 18, fontWeight: 800, letterSpacing: 1 }}>{v.plainCodeOnce}</code>
                      <div style={{ fontSize: 11.5, color: "var(--green-600)", fontWeight: 700 }}>
                        {lastIssuedMeta?.discountType === "percent"
                          ? `${formatNum(Number(lastIssuedMeta.discountVal), lang)}%`
                          : formatMoney(Number(lastIssuedMeta?.discountVal || 0) * 100, lang)}
                      </div>
                      <div style={{ fontSize: 11, color: "var(--muted)" }}>{t(lang, "expireCol")}: {formatDisplayDate(v.expiresAt, lang)}</div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <TableBox>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "voucherKindCol")}</th>
                  <th>{t(lang, "maskedCodeCol")}</th>
                  <th>{t(lang, "nameCol")}</th>
                  <th>{t(lang, "statusCol")}</th>
                  <th>{t(lang, "doorCol")}</th>
                  <th>{t(lang, "expireCol")}</th>
                </tr>
              </thead>
              <tbody>
                {batches.vouchers.map((v: any) => (
                  <tr key={v.id}>
                    <td>{v.kind}{v.isBearer ? " (QR)" : ""}</td>
                    <td><code>{v.maskedCode}</code></td>
                    <td>{v.clientName ?? "—"}</td>
                    <td><span className={`pill ${v.status === "active" ? "green" : v.status === "redeemed" ? "blue" : "red"}`}>{formatStatusLabel(v.status, lang)}</span></td>
                    <td>{v.redeemedDoor ?? "—"}</td>
                    <td>{formatDisplayDate(v.expiresAt, lang)}</td>
                  </tr>
                ))}
                {batches.vouchers.length === 0 && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </TableBox>
        </div>
      )}

      {tab === "referrals" && (
        <div className="card">
          <form className="form" style={{ maxWidth: "100%", marginBottom: 14 }} onSubmit={async (e) => {
            e.preventDefault();
            const res = await api<{ awardedBonusPaisa?: number; credited?: boolean }>("/v1/merchant/vouchers/referrals", {
              method: "POST",
              json: { referrerClientId: referrerId, referredClientId: referredId, bonusTaka: Number(bonusTaka) },
            });
            setNotice(res.credited ? `${t(lang, "awardedAdvanceCol")}: ${formatMoney(res.awardedBonusPaisa ?? 0, lang)}` : t(lang, "savedMsg"));
            load();
          }}>
            <div className="wiz-grid">
              <label>{t(lang, "referrerClientLabel")}
                <select required value={referrerId} onChange={(e) => setReferrerId(e.target.value)}>
                  <option value="">{t(lang, "selectShort")}</option>
                  {refClients.map((c) => <option key={c.id} value={c.id}>{formatNum(c.code, lang)} — {c.name}</option>)}
                </select>
              </label>
              <label>{t(lang, "referredClientLabel")}
                <select required value={referredId} onChange={(e) => setReferredId(e.target.value)}>
                  <option value="">{t(lang, "selectShort")}</option>
                  {refClients.map((c) => <option key={c.id} value={c.id}>{formatNum(c.code, lang)} — {c.name}</option>)}
                </select>
              </label>
              <label>{t(lang, "bonusLimitLabel")}
                <input type="number" min={0} required value={bonusTaka} onChange={(e) => setBonusTaka(e.target.value)} />
              </label>
            </div>
            <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
          </form>
          <TableBox>
            <table>
              <thead><tr><th>{t(lang, "referrerClientLabel")}</th><th>{t(lang, "referredClientLabel")}</th><th>{t(lang, "requestedCol")}</th><th>{t(lang, "awardedAdvanceCol")}</th><th>{t(lang, "statusCol")}</th></tr></thead>
              <tbody>
                {referrals.map((r) => (
                  <tr key={r.id}>
                    <td>{formatNum(r.referrerCode, lang)} — {r.referrerName}</td>
                    <td>{formatNum(r.referredCode, lang)} — {r.referredName}</td>
                    <td>{formatMoney(r.requestedBonusPaisa, lang)}</td>
                    <td><strong>{formatMoney(r.awardedBonusPaisa, lang)}</strong></td>
                    <td><span className={`pill ${r.status === "credited" ? "green" : r.status === "expired_window" ? "red" : "amber"}`}>{formatStatusLabel(r.status, lang)}</span></td>
                  </tr>
                ))}
                {referrals.length === 0 && <tr><td colSpan={5} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </TableBox>
        </div>
      )}

      {tab === "locks" && (
        <TableBox>
          <table>
            <thead><tr><th>{t(lang, "clientIdCol")}</th><th>{t(lang, "nameCol")}</th><th>PPPoE</th><th>{t(lang, "failedAttemptsCol")}</th><th>{t(lang, "actionsCol")}</th></tr></thead>
            <tbody>
              {batches.locks.map((l: any) => (
                <tr key={l.clientId}>
                  <td>{formatNum(l.code, lang)}</td>
                  <td>{l.clientName}</td>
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
        </TableBox>
      )}
    </Shell>
  );
}
