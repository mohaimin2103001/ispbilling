"use client";
import { floatMenu } from "../../lib/floatMenu";
import { formatDisplayDate, formatMoney, formatNum, formatPercent } from "../../lib/format";
import { useCallback, useEffect, useState } from "react";
import { DateInput } from "../../components/DateInput";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { t, tf } from "../../lib/i18n";
import { TableBox } from "../../components/TableBox";
import { errText } from "../../lib/errors";
import { ResellerForm } from "./ResellerForm";
import type { ResellerItem } from "./types";

export default function ResellersPage() {
  const [items, setItems] = useState<ResellerItem[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  /** The form: a new reseller, one under `parent`, or `editing`. */
  const [form, setForm] = useState<{ editing: ResellerItem | null; parent: ResellerItem | null } | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [openMenuUp, setOpenMenuUp] = useState(false);

  useEffect(() => {
    if (!openMenuId) return;
    const onDown = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null;
      if (!el?.closest?.("[data-reseller-menu]")) setOpenMenuId(null);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [openMenuId]);
  // Collect Payment Modal (Point 44: shares live balance with Billing Reseller Due)
  const [payRow, setPayRow] = useState<ResellerItem | null>(null);
  const [payAmt, setPayAmt] = useState("");
  const [payMethod, setPayMethod] = useState<"cash" | "bkash" | "nagad" | "bank">("cash");

  // Pro-rata invoice & Date Extend Modal
  const [cycleRow, setCycleRow] = useState<ResellerItem | null>(null);
  const [cycleMode, setCycleMode] = useState<"invoice" | "extend">("invoice");
  const [cycleAmt, setCycleAmt] = useState("1000");
  const [cycleJoinDate, setCycleJoinDate] = useState(new Date().toISOString().slice(0, 10));
  const [cycleExtendDate, setCycleExtendDate] = useState("");

  const { lang, me } = useAppShell();

  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [csvPending, setCsvPending] = useState<{
    id: string;
    code: string;
    name: string;
    pppoeUsername: string;
    phone: string;
    approvalStatus: string;
    rejectionReason: string | null;
    packageName: string;
    ownerName: string | null;
  }[]>([]);

  const load = useCallback(() => {
    if (!me || me.role === "sub_reseller" || me.role === "retailer" || (me.role !== "merchant" && !me.permissions.includes("resellers.view"))) {
      return;
    }
    api<{ items: ResellerItem[] }>("/v1/merchant/resellers").then((r) => setItems(r.items)).catch(() => {});
    api<{ items: typeof csvPending }>("/v1/merchant/reseller-csv-pending").then((r) => setCsvPending(r.items ?? [])).catch(() => {});
  }, [me]);

  useEffect(() => { load(); }, [load]);

  const isMerchant = me?.role === "merchant";
  const canManage = isMerchant || !!me?.permissions.includes("resellers.manage");
  /** A reseller sees itself and its sub-resellers here, and can add one. */
  const asReseller = me?.role === "reseller";

  const toTrash = async (r: ResellerItem) => {
    if (!window.confirm(tf(lang, "rs_toTrashAsk", { n: r.name }))) return;
    setErr(null);
    try {
      await api(`/v1/merchant/resellers/${r.id}`, { method: "DELETE" });
      setMsg(tf(lang, "rs_trashed", { n: r.name }));
      load();
    } catch (e) {
      setErr(errText(lang, e));
    }
  };
  const rateText = (r: ResellerItem) => {
    const p = formatPercent(r.sharePercent, lang);
    if (r.shareMode === "package") return tf(lang, "rs_ratePackage", { n: formatNum(r.packageRates.length, lang) });
    return r.shareMode === "global" ? tf(lang, "rs_rateGlobal", { p }) : r.shareMode === "collection" ? tf(lang, "rs_rateCollection", { p }) : t(lang, "rs_modeNone");
  };

  const directResellers = items.filter((r) => !r.parentUserId || !items.some((x) => x.id === r.parentUserId));
  const subMap = new Map<string, ResellerItem[]>();
  for (const r of items) {
    if (r.parentUserId) subMap.set(r.parentUserId, [...(subMap.get(r.parentUserId) ?? []), r]);
  }
  const renderRow = (r: ResellerItem, depth = 0) => {
    const subs = subMap.get(r.id) ?? [];
    const isExp = expanded.has(r.id);
    const docsCount = [r.docNid, r.docTradeLicense, r.docPhoto].filter(Boolean).length;
    const indentPx = depth * 24;
    const roleLabel =
      r.role === "retailer"
        ? (lang === "bn" ? "রিটেইলার" : "Retailer")
        : r.role === "sub_reseller"
          ? t(lang, "subResellerBadge")
          : t(lang, "resellerBadge");
    return (
      <tr key={r.id} style={depth === 1 ? { background: "var(--surface2)" } : depth >= 2 ? { background: "var(--bg)" } : undefined}>
        <td style={depth > 0 ? { borderLeft: `3px solid ${depth === 1 ? "var(--chart-2)" : "var(--chart-5)"}` } : undefined}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, paddingLeft: indentPx }}>
            {subs.length > 0 && (
              <button
                type="button"
                className="sc-btn"
                style={{ minHeight: 24, padding: "2px 6px", fontSize: 11 }}
                onClick={() => setExpanded((prev) => {
                  const n = new Set(prev);
                  if (n.has(r.id)) n.delete(r.id); else n.add(r.id);
                  return n;
                })}
              >
                {isExp ? "▾" : "▸"} {formatNum(subs.length, lang)}
              </button>
            )}
            <strong>{depth > 0 ? `↳ ${r.name}` : r.name}</strong>
          </div>
          <div style={{ fontSize: 11.5, color: "var(--muted)", paddingLeft: indentPx }}>{r.email}</div>
        </td>
        <td><span className="pill gray">{roleLabel}</span></td>
        <td>{formatNum(r.clientCount, lang)}</td>
        <td>
          <span className={`pill ${docsCount === 3 ? "green" : "amber"}`}>{formatNum(docsCount, lang)}/{formatNum(3, lang)}</span>
        </td>
        <td style={{ fontSize: 13 }}>
          <div>{r.popName ?? <span className="pill amber">{t(lang, "rs_noPop")}</span>}{r.zoneName ? ` · ${r.zoneName}` : ""}</div>
          <div style={{ color: "var(--muted)" }}>{rateText(r)}</div>
          {r.hasOwnMikrotik && <div style={{ color: "var(--muted)" }}>{tf(lang, "rs_ownRouters", { n: formatNum(r.ownRouterCount, lang) })}</div>}
        </td>
        <td>{formatNum(r.promiseDays ?? 0, lang)} {t(lang, "daysShortUnit")} · {formatNum(r.freeLineLimit, lang)}</td>
        <td style={{ fontSize: 12 }}>
          <div>{formatDisplayDate(r.joinDate ?? null, lang)}</div>
          <div style={{ color: "var(--muted)" }}>→ {formatDisplayDate(r.extendedUntil ?? r.nextInvoiceDate ?? null, lang)}</div>
        </td>
        <td style={{ fontWeight: 700, color: r.balancePaisa > 0 ? "var(--red)" : "var(--green-600)" }}>
          {formatMoney(r.balancePaisa, lang)}
        </td>
        <td>
          {r.panelStatus === "pending" ? (
            <div style={{ display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap" }}>
              <span className="pill amber">{t(lang, "rs_pending")}</span>
              {me?.role === "merchant" && (
                <button
                  type="button"
                  className="sc-btn primary"
                  onClick={async () => {
                    await api(`/v1/merchant/resellers/${r.id}/approve`, { method: "POST" });
                    setMsg(tf(lang, "rs_approved", { n: r.name }));
                    load();
                  }}
                >
                  {t(lang, "rs_approve")}
                </button>
              )}
            </div>
          ) : (
            <button
              type="button"
              className={`sc-btn ${r.panelStatus === "on" ? "primary" : ""}`}
              disabled={me?.role !== "merchant"}
              onClick={async () => {
                await api(`/v1/merchant/resellers/${r.id}/panel-status`, {
                  method: "PATCH",
                  json: { panelStatus: r.panelStatus === "on" ? "off" : "on" },
                });
                load();
              }}
            >
              {r.panelStatus === "on" ? t(lang, "onStatusUpper") : t(lang, "offStatusUpper")}
            </button>
          )}
        </td>
        <td style={{ textAlign: "right" }}>
          {(canManage || (r.id === me?.id && asReseller)) && <div data-reseller-menu="true" style={{ position: "relative", display: "inline-block" }}>
            <button
              type="button"
              className="sc-btn"
              onClick={(e) => {
                if (openMenuId === r.id) {
                  setOpenMenuId(null);
                } else {
                  const rect = e.currentTarget.getBoundingClientRect();
                  setOpenMenuUp(rect.bottom > window.innerHeight - 300);
                  setOpenMenuId(r.id);
                }
              }}
            >
              ⋮ {t(lang, "actionsCol")}
            </button>
            {openMenuId === r.id && (
              <div
                ref={floatMenu()}
                          className={`action-menu-dropdown ${openMenuUp ? "open-up" : "open-down"}`}
                style={{ display: "grid", gap: 4, padding: 8, minWidth: 190 }}
              >
                {canManage && <button type="button" className="sc-btn" onClick={() => { setOpenMenuId(null); setForm({ editing: r, parent: items.find((x) => x.id === r.parentUserId) ?? null }); }}>{t(lang, "editBtn")}</button>}
                {canManage && <button
                  type="button"
                  className="sc-btn"
                  onClick={() => {
                    setOpenMenuId(null);
                    setCycleRow(r);
                    setCycleMode("invoice");
                    setCycleJoinDate(r.joinDate ?? new Date().toISOString().slice(0, 10));
                    setCycleExtendDate(r.extendedUntil ?? r.nextInvoiceDate ?? new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10));
                    setCycleAmt(r.monthlyFeePaisa && r.monthlyFeePaisa > 0 ? String(Math.round(r.monthlyFeePaisa / 100)) : "1000");
                    setErr(null);
                  }}
                >
                  {t(lang, "proRataInvoiceBtn")}
                </button>}
                {me?.role === "merchant" && (
                  <button
                    type="button"
                    className="sc-btn"
                    onClick={() => {
                      setOpenMenuId(null);
                      setCycleRow(r);
                      setCycleMode("extend");
                      setCycleExtendDate(r.extendedUntil ?? r.nextInvoiceDate ?? new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10));
                      setErr(null);
                    }}
                  >
                    {t(lang, "extendDateBtn")}
                  </button>
                )}
                {me?.role === "merchant" && r.permLoginAs !== false && (
                  <button
                    type="button"
                    className="sc-btn"
                    onClick={async () => {
                      setOpenMenuId(null);
                      await api(`/v1/merchant/resellers/${r.id}/impersonate`, { method: "POST" });
                      window.location.href = "/dashboard/";
                    }}
                  >
                    {t(lang, "loginAsBtn")}
                  </button>
                )}
                {canManage && <button
                  type="button"
                  className="sc-btn"
                  onClick={async () => {
                    setOpenMenuId(null);
                    const cid = window.prompt(`${r.name} — Telegram Chat ID`);
                    if (cid === null) return;
                    await api(`/v1/merchant/resellers/${r.id}/telegram`, { method: "PATCH", json: { chatId: cid.trim() || null } });
                    setMsg(`${r.name} Telegram ✓`);
                  }}
                >
                  Telegram
                </button>}
                {(r.role === "reseller" || r.role === "sub_reseller") && (canManage || r.id === me?.id) && (
                  <button type="button" className="sc-btn" onClick={() => { setOpenMenuId(null); setForm({ editing: null, parent: r }); }}>
                    {r.role === "sub_reseller" ? (lang === "bn" ? "+ রিটেইলার" : "+ Retailer") : t(lang, "subPrefixBtn")}
                  </button>
                )}
                {canManage && <button type="button" className="sc-btn danger" onClick={() => { setOpenMenuId(null); void toTrash(r); }}>{t(lang, "rs_toTrash")}</button>}
                {canManage && <button
                  type="button"
                  className="sc-btn primary"
                  disabled={r.balancePaisa <= 0}
                  onClick={() => { setOpenMenuId(null); setPayRow(r); setPayAmt(String(Math.round(r.balancePaisa / 100))); setErr(null); }}
                >
                  {t(lang, "collectPaymentBtn")}
                </button>}
              </div>
            )}
          </div>}
        </td>
      </tr>
    );
  };

  if (me && (me.role === "sub_reseller" || me.role === "retailer" || (me.role !== "merchant" && !me.permissions.includes("resellers.view")))) {
    return (
      <Shell>
        <div className="error" style={{ marginTop: 20 }}>{lang === "bn" ? "এই পেজ দেখার অনুমতি নেই" : "Access denied"}</div>
      </Shell>
    );
  }

  return (
    <Shell>
      <div className="toolbar" style={{ alignItems: "center" }}>
        <h2 style={{ marginRight: "auto" }}>{t(lang, "allResellerNav")}</h2>
        <button type="button" className="sc-btn primary" onClick={() => setForm({ editing: null, parent: asReseller ? (items.find((x) => x.id === me?.id) ?? null) : null })} disabled={asReseller && !items.length}>
          {t(lang, asReseller ? "addSubResellerTitle" : "addResellerTitle")}
        </button>
      </div>

      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      {/* An open tree keeps every sub-reseller under its parent, so it is not sorted. */}
      <TableBox sortable={expanded.size === 0}>
        <table>
          <thead>
            <tr>
              <th>{t(lang, "nameCol")}</th>
              <th>{t(lang, "roleLabel")}</th>
              <th>{t(lang, "clientsCountCol")}</th>
              <th>{t(lang, "documentsCol")}</th>
              <th>{t(lang, "rs_popRate")}</th>
              <th>{t(lang, "rs_limits")}</th>
              <th>{t(lang, "joinNextBillCol")}</th>
              <th>{t(lang, "dueBalanceCol")}</th>
              <th>{t(lang, "panelCol")}</th>
              <th>{t(lang, "actionsCol")}</th>
            </tr>
          </thead>
          <tbody>
            {(() => {
              const renderTree = (r: ResellerItem, depth = 0): ReturnType<typeof renderRow>[] => {
                const subs = subMap.get(r.id) ?? [];
                const rows: ReturnType<typeof renderRow>[] = [renderRow(r, depth)];
                if (expanded.has(r.id)) {
                  for (const s of subs) rows.push(...renderTree(s, depth + 1));
                }
                return rows;
              };
              return directResellers.flatMap((r) => renderTree(r, 0));
            })()}
            {directResellers.length === 0 && <tr><td colSpan={10} style={{ color: "var(--muted)" }}>{t(lang, "noResellersYet")}</td></tr>}
          </tbody>
        </table>
      </TableBox>

      {csvPending.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <h3>{t(lang, "resellerCsvPendingTitle")} ({formatNum(csvPending.length, lang)})</h3>
          <TableBox style={{ marginTop: 10 }}>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "clientIdCol")}</th>
                  <th>{t(lang, "nameCol")}</th>
                  <th>PPPoE</th>
                  <th>{t(lang, "packageCol")}</th>
                  <th>{t(lang, "ownerLabel")}</th>
                  <th>{t(lang, "statusCol")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {csvPending.map((c) => (
                  <tr key={c.id}>
                    <td><code>{c.code}</code></td>
                    <td>{c.name}</td>
                    <td><code>{c.pppoeUsername}</code></td>
                    <td>{c.packageName}</td>
                    <td>{c.ownerName ?? "—"}</td>
                    <td>
                      <span className={`pill ${c.approvalStatus === "rejected" ? "red" : "amber"}`}>{c.approvalStatus}</span>
                      {c.rejectionReason && <div style={{ fontSize: 11.5, color: "var(--red)" }}>{c.rejectionReason}</div>}
                    </td>
                    <td>
                      {c.approvalStatus === "pending" && me?.role === "merchant" && (
                        <div style={{ display: "flex", gap: 6 }}>
                          <button
                            type="button"
                            className="sc-btn primary"
                            onClick={async () => {
                              await api("/v1/merchant/reseller-csv-pending/resolve", {
                                method: "POST",
                                json: { clientIds: [c.id], decision: "approved" },
                              });
                              setMsg(`${c.pppoeUsername}: ✓`);
                              load();
                            }}
                          >
                            {t(lang, "approveBtn")}
                          </button>
                          <button
                            type="button"
                            className="sc-btn"
                            style={{ color: "var(--red)" }}
                            onClick={async () => {
                              const reason = window.prompt(t(lang, "rejectReasonPrompt"));
                              if (!reason || !reason.trim()) return;
                              await api("/v1/merchant/reseller-csv-pending/resolve", {
                                method: "POST",
                                json: { clientIds: [c.id], decision: "rejected", reason: reason.trim() },
                              });
                              setMsg(`${c.pppoeUsername}: Rejected`);
                              load();
                            }}
                          >
                            {t(lang, "rejectBtn")}
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableBox>
        </div>
      )}

      {form && (
        <ResellerForm
          key={form.editing?.id ?? form.parent?.id ?? "new"}
          lang={lang}
          editing={form.editing}
          parent={form.parent}
          onClose={() => setForm(null)}
          onSaved={(name) => {
            setMsg(tf(lang, asReseller ? "rs_sentPending" : "rs_saved", { n: name }));
            setForm(null);
            load();
          }}
        />
      )}

      {cycleRow && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{cycleMode === "invoice" ? t(lang, "proRataInvoiceBtn") : t(lang, "extendDateBtn")}: {cycleRow.name}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setCycleRow(null)}>×</button>
            </div>
            {cycleMode === "invoice" ? (
              <form
                className="form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const r = await api<{ periodStart: string; periodEnd: string; daysCharged: number; monthDays: number; amountPaisa: number }>(`/v1/merchant/resellers/${cycleRow.id}/pro-rata-invoice`, {
                    method: "POST",
                    json: { amountTaka: Number(cycleAmt) || 0, joinDate: cycleJoinDate },
                  });
                  setCycleRow(null);
                  setMsg(`${cycleRow.name}: Join ${r.periodStart} (${r.daysCharged}/${r.monthDays}d) → ${r.periodEnd} · ${formatMoney(r.amountPaisa, lang)} ✓`);
                  load();
                }}
              >
                {(() => {
                  const jd = cycleJoinDate || new Date().toISOString().slice(0, 10);
                  const [yStr, mStr, dStr] = jd.split("-");
                  const y = Number(yStr) || 2026;
                  const m = Number(mStr) || 12;
                  const d = Number(dStr) || 1;
                  const monthDays = new Date(Date.UTC(y, m, 0)).getUTCDate();
                  const ny = m === 12 ? y + 1 : y;
                  const nm = m === 12 ? 1 : m + 1;
                  const nextBill = `${ny}-${String(nm).padStart(2, "0")}-01`;
                  const daysCharged = Math.max(0, Math.round((Date.UTC(ny, nm - 1, 1) - Date.UTC(y, m - 1, d)) / 86_400_000));
                  const feeTaka = Number(cycleAmt) || 0;
                  const proRataTaka = Math.round((feeTaka * daysCharged) / monthDays);
                  return (
                    <>
                      <label>{t(lang, "joinDateLabel")}<DateInput required value={cycleJoinDate} onChange={setCycleJoinDate} /></label>
                      <label>{t(lang, "monthlyFeeLabel")}<input type="number" min={1} required value={cycleAmt} onChange={(e) => setCycleAmt(e.target.value)} /></label>
                      <div className="card" style={{ padding: 10, background: "var(--surface2)", fontSize: 12.5 }}>
                        <div>{t(lang, "proRataInvoiceBtn")}: <strong>{formatMoney(proRataTaka * 100, lang)}</strong></div>
                        <div style={{ color: "var(--muted)" }}>{formatNum(daysCharged, lang)} / {formatNum(monthDays, lang)} {t(lang, "daysShortUnit")} ({jd} → {nextBill})</div>
                      </div>
                    </>
                  );
                })()}
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <button type="button" className="sc-btn" onClick={() => setCycleRow(null)}>{t(lang, "cancel")}</button>
                  <button type="submit" className="sc-btn primary">{t(lang, "proRataInvoiceBtn")}</button>
                </div>
              </form>
            ) : (
              <form
                className="form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  await api(`/v1/merchant/resellers/${cycleRow.id}/extend-date`, {
                    method: "PATCH",
                    json: { extendToDate: cycleExtendDate },
                  });
                  setCycleRow(null);
                  setMsg(`${cycleRow.name}: → ${cycleExtendDate} ✓`);
                  load();
                }}
              >
                <label>{t(lang, "extendToDateLabel")}<DateInput required value={cycleExtendDate} onChange={setCycleExtendDate} /></label>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <button type="button" className="sc-btn" onClick={() => setCycleRow(null)}>{t(lang, "cancel")}</button>
                  <button type="submit" className="sc-btn primary">{t(lang, "extendDateBtn")}</button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {payRow && (
        <div className="modal-backdrop">
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>{t(lang, "collectPaymentBtn")}: {payRow.name}</h3>
              <button type="button" className="sc-btn" style={{ padding: "2px 8px" }} onClick={() => setPayRow(null)}>×</button>
            </div>
            <p style={{ fontSize: 13, color: "var(--muted)" }}>
              {t(lang, "currentDueLabel")}: <strong>{formatMoney(payRow.balancePaisa, lang)}</strong> · {t(lang, "newDuePreview")}:{" "}
              <strong>{formatMoney(Math.max(0, payRow.balancePaisa - Math.round((Number(payAmt) || 0) * 100)), lang)}</strong>
            </p>
            <form
              className="form"
              onSubmit={async (e) => {
                e.preventDefault();
                await api(`/v1/merchant/resellers/${payRow.id}/collect-payment`, {
                  method: "POST",
                  json: { amountTaka: Number(payAmt) || 0, method: payMethod },
                });
                setPayRow(null);
                setMsg(`${payRow.name}: ✓`);
                load();
              }}
            >
              <label>{t(lang, "amountTakaLabel")} *
                <input type="number" min={1} max={Math.round(payRow.balancePaisa / 100)} required value={payAmt} onChange={(e) => setPayAmt(e.target.value)} />
              </label>
              <label>{t(lang, "paymentMethodLabel")}
                <select value={payMethod} onChange={(e) => setPayMethod(e.target.value as "cash" | "bkash" | "nagad" | "bank")}>
                  <option value="cash">{t(lang, "cashMethodOpt")}</option>
                  <option value="bkash">{t(lang, "bkashPersonalOpt")}</option>
                  <option value="nagad">{t(lang, "nagadPersonalOpt")}</option>
                  <option value="bank">{t(lang, "bankMethodOpt")}</option>
                </select>
              </label>
              <div style={{ fontSize: 12.5, color: "var(--muted)" }}>
                {t(lang, "collectedByAutoLabel")}: <strong>{me?.name ?? t(lang, "staffDefaultLabel")}</strong>
              </div>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setPayRow(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "collectPaymentBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Shell>
  );
}
