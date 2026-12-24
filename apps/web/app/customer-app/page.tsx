"use client";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ClientStatusDot } from "../../components/ClientStatusDot";
import { SectionTrash } from "../../components/SectionTrash";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";
import { TableBox } from "../../components/TableBox";

interface OfferItem {
  id: string;
  title: string;
  description: string;
  pricePaisa?: number | null;
  imageUrl?: string | null;
  packageName?: string | null;
}

interface PackageChangeReq {
  id: string;
  clientId: string;
  clientName: string;
  pppoeUsername: string;
  clientOnline?: boolean | null;
  fromPackageName: string;
  toPackageName: string;
  toPackagePricePaisa: number;
  status: "pending" | "approved" | "rejected";
  reviewedByName?: string | null;
  createdAt: string;
}

export default function CustomerAppPage() {
  const { lang, me } = useAppShell();
  const [settings, setSettings] = useState<Record<string, any> | null>(null);
  const [offers, setOffers] = useState<OfferItem[]>([]);
  const [bulletins, setBulletins] = useState<{ id: string; title: string; body: string }[]>([]);
  const [requests, setRequests] = useState<PackageChangeReq[]>([]);
  const [packages, setPackages] = useState<{ id: string; name: string; pricePaisa: number }[]>([]);

  // Offer Form
  const [offTitle, setOffTitle] = useState("");
  const [offDesc, setOffDesc] = useState("");
  const [offPrice, setOffPrice] = useState("");
  const [offImage, setOffImage] = useState("");
  const [offPkgId, setOffPkgId] = useState("");

  // Bulletin Form
  const [bulTitle, setBulTitle] = useState("");
  const [bulBody, setBulBody] = useState("");
  const [pkgFilter, setPkgFilter] = useState("");
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(() => {
    const qs = pkgFilter ? `?packageId=${pkgFilter}` : "";
    api<{ settings: any; offers: OfferItem[]; bulletins: typeof bulletins; packageRequests: PackageChangeReq[] }>(`/v1/merchant/customer-app/settings${qs}`)
      .then((r) => {
        setSettings(r.settings);
        setOffers(r.offers ?? []);
        setBulletins(r.bulletins ?? []);
        setRequests(r.packageRequests ?? []);
      })
      .catch(() => {});
    api<{ items: typeof packages }>("/v1/merchant/packages").then((r) => setPackages(r.items)).catch(() => {});
  }, [pkgFilter]);

  useEffect(() => { load(); }, [load]);

  const toggle = async (key: string, val: boolean) => {
    await api("/v1/merchant/customer-app/settings", { method: "PATCH", json: { [key]: val } });
    load();
  };

  const addOffer = async (e: FormEvent) => {
    e.preventDefault();
    await api("/v1/merchant/customer-app/offers", {
      method: "POST",
      json: {
        title: offTitle,
        description: offDesc,
        priceTaka: offPrice ? Number(offPrice) : null,
        imageUrl: offImage || null,
        packageId: offPkgId || null,
      },
    });
    setOffTitle(""); setOffDesc(""); setOffPrice(""); setOffImage(""); setOffPkgId("");
    setMsg(t(lang, "offerPublishedMsg"));
    load();
  };

  const addBulletin = async (e: FormEvent) => {
    e.preventDefault();
    await api("/v1/merchant/customer-app/bulletins", { method: "POST", json: { title: bulTitle, body: bulBody } });
    setBulTitle(""); setBulBody("");
    setMsg(t(lang, "bulletinPublishedMsg"));
    load();
  };

  const resolveRequest = async (id: string, decision: "approved" | "rejected") => {
    await api(`/v1/merchant/customer-app/package-requests/${id}/resolve`, {
      method: "POST",
      json: { decision },
    });
    setMsg(`${formatStatusLabel(decision, lang)} ✓`);
    load();
  };

  return (
    <Shell>
      <div className="page-head">
        <h1>{t(lang, "ca_title")}</h1>
        {(me?.role === "merchant" || me?.permissions.includes("settings.manage")) && <SectionTrash section="app" lang={lang} onRestored={load} />}
      </div>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}

      {/* Point 30 & Part 6.8: Package Change Approval Queue with Package-wise Filter */}
      <div className="card" style={{ marginBottom: 16 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
          <h3 style={{ margin: 0 }}>{t(lang, "packageChangeRequestsTitle")} ({formatNum(requests.filter((r) => r.status === "pending").length, lang)} {t(lang, "pendingCountSuffix")})</h3>
          <select value={pkgFilter} onChange={(e) => setPkgFilter(e.target.value)} style={{ minWidth: 200 }}>
            <option value="">{t(lang, "allPkgOpt")}</option>
            {packages.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </div>
        <TableBox style={{ marginTop: 10 }}>
          <table>
            <thead>
              <tr>
                <th>{t(lang, "clientNameCol")}</th>
                <th>PPPoE</th>
                <th>{t(lang, "fromPackageCol")}</th>
                <th>{t(lang, "requestedPackageCol")}</th>
                <th>{t(lang, "statusCol")}</th>
                <th>{t(lang, "actionsCol")}</th>
              </tr>
            </thead>
            <tbody>
              {requests.map((r) => (
                <tr key={r.id}>
                  <td>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <ClientStatusDot online={r.clientOnline} lang={lang} />
                      <strong>{r.clientName}</strong>
                    </span>
                  </td>
                  <td>{r.pppoeUsername}</td>
                  <td>{r.fromPackageName}</td>
                  <td><strong>{r.toPackageName}</strong> ({formatMoney(r.toPackagePricePaisa, lang)})</td>
                  <td>
                    <span className={`pill ${r.status === "approved" ? "green" : r.status === "rejected" ? "red" : "amber"}`}>
                      {formatStatusLabel(r.status, lang)}
                    </span>
                  </td>
                  <td>
                    {r.status === "pending" ? (
                      <div style={{ display: "flex", gap: 6 }}>
                        <button type="button" className="sc-btn primary" onClick={() => resolveRequest(r.id, "approved")}>{t(lang, "approveBtn")}</button>
                        <button type="button" className="sc-btn danger" onClick={() => resolveRequest(r.id, "rejected")}>{t(lang, "rejectBtn")}</button>
                      </div>
                    ) : (
                      <span style={{ fontSize: 12, color: "var(--muted)" }}>{r.reviewedByName ?? "—"}</span>
                    )}
                  </td>
                </tr>
              ))}
              {requests.length === 0 && <tr><td colSpan={6} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
            </tbody>
          </table>
        </TableBox>
      </div>

      {/* Point 29: Offer Module + Bulletin */}
      <div className="grid-2" style={{ marginBottom: 16 }}>
        <div className="card">
          <h3>{t(lang, "offerModuleTitle")} ({formatNum(offers.length, lang)})</h3>
          <form className="form" style={{ marginTop: 10, marginBottom: 14 }} onSubmit={addOffer}>
            <input required placeholder={t(lang, "offerTitlePlaceholder")} value={offTitle} onChange={(e) => setOffTitle(e.target.value)} />
            <input required placeholder={t(lang, "offerDescPlaceholder")} value={offDesc} onChange={(e) => setOffDesc(e.target.value)} />
            <div className="wiz-grid">
              <input type="number" min={0} placeholder={t(lang, "offerPricePlaceholder")} value={offPrice} onChange={(e) => setOffPrice(e.target.value)} />
              <select value={offPkgId} onChange={(e) => setOffPkgId(e.target.value)}>
                <option value="">{t(lang, "linkedPackageOpt")}</option>
                {packages.map((p) => <option key={p.id} value={p.id}>{p.name} ({formatMoney(p.pricePaisa, lang)})</option>)}
              </select>
            </div>
            <input placeholder={t(lang, "imageUrlOptPlaceholder")} value={offImage} onChange={(e) => setOffImage(e.target.value)} />
            <button type="submit" className="sc-btn primary">{t(lang, "createBtn")}</button>
          </form>
          {offers.map((o) => (
            <div key={o.id} style={{ padding: "8px 0", borderTop: "1px solid var(--line)", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
              <div>
                <strong>{o.title}</strong> {o.pricePaisa != null ? <span className="pill green">{formatMoney(o.pricePaisa, lang)}</span> : null}
                <div style={{ fontSize: 12.5, color: "var(--muted)" }}>{o.description}</div>
              </div>
              <button type="button" className="sc-btn danger" onClick={async () => {
                await api(`/v1/merchant/customer-app/offers/${o.id}`, { method: "DELETE" });
                load();
              }}>{t(lang, "deleteBtn")}</button>
            </div>
          ))}
        </div>

        <div className="card">
          <h3>{t(lang, "bulletinsTitle")} ({formatNum(bulletins.length, lang)})</h3>
          <form className="form" style={{ marginTop: 10, marginBottom: 14 }} onSubmit={addBulletin}>
            <input required placeholder={t(lang, "bulletinTitlePlaceholder")} value={bulTitle} onChange={(e) => setBulTitle(e.target.value)} />
            <input required placeholder={t(lang, "bulletinMsgPlaceholder")} value={bulBody} onChange={(e) => setBulBody(e.target.value)} />
            <button type="submit" className="sc-btn primary">{t(lang, "createBtn")}</button>
          </form>
          {bulletins.map((b) => (
            <div key={b.id} style={{ padding: "8px 0", borderTop: "1px solid var(--line)" }}>
              <strong>{b.title}</strong>: <span style={{ color: "var(--muted)" }}>{b.body}</span>
            </div>
          ))}
        </div>
      </div>

      {/* Part 9: Complete 15 Customer App Permission Switches (OFF = hidden from client portal completely) */}
      <div className="card">
        <h3>{t(lang, "portalSwitchesTitle")}</h3>
        <p className="hint" style={{ margin: "0 0 12px" }}>{t(lang, "ca_pppoe")}</p>
        {settings && (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 10, marginTop: 12 }}>
            {[
              ["allowPasswordChange", "allow_password_change", t(lang, "ca_password")],
              ["allowStore", "allow_store", t(lang, "ca_store")],
              ["allowPackageChange", "allow_package_change", t(lang, "pkgChangeSwitch")],
              ["allowOffers", "allow_offers", t(lang, "offersSwitch")],
              ["allowTickets", "allow_tickets", t(lang, "ticketsSwitch")],
              ["allowOnlinePayment", "allow_online_payment", t(lang, "onlinePaymentSwitch")],
              ["allowInvoices", "allow_invoices", t(lang, "invoicesSwitch")],
              ["allowPaymentHistory", "allow_payment_history", t(lang, "paymentHistorySwitch")],
              ["allowAdvancePayment", "allow_advance_payment", t(lang, "advancePaymentSwitch")],
              ["allowPackagePriceList", "allow_package_price_list", t(lang, "packagePriceListSwitch")],
              ["allowProfileEdit", "allow_profile_edit", t(lang, "profileEditSwitch")],
              ["allowSupportPhone", "allow_support_phone", t(lang, "supportPhoneSwitch")],
              ["allowQuickPay", "allow_quick_pay", t(lang, "quickPaySwitch")],
              ["allowBandwidth", "allow_bandwidth", t(lang, "bandwidthSwitch")],
              ["allowBulletin", "allow_bulletin", t(lang, "bulletinSwitch")],
              ["allowMovieServer", "allow_movie_server", t(lang, "movieServerSwitch")],
            ].map(([camel, snake, label]) => (
              <label key={camel} style={{ display: "flex", gap: 10, alignItems: "center", padding: "6px 10px", border: "1px solid var(--line)", borderRadius: 8 }}>
                <input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={Boolean(settings[snake!])} onChange={(e) => toggle(camel!, e.target.checked)} />
                <span>{label}</span>
              </label>
            ))}
          </div>
        )}
      </div>
    </Shell>
  );
}
