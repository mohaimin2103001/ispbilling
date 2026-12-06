"use client";
import { useEffect, useState } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { t } from "../../lib/i18n";

export default function CustomerAppPage() {
  const { lang } = useAppShell();
  const [settings, setSettings] = useState<Record<string, any> | null>(null);
  const [offers, setOffers] = useState<{ id: string; title: string; description: string }[]>([]);
  const [bulletins, setBulletins] = useState<{ id: string; title: string; body: string }[]>([]);

  const load = () => {
    api<{ settings: any; offers: typeof offers; bulletins: typeof bulletins }>("/v1/merchant/customer-app/settings")
      .then((r) => { setSettings(r.settings); setOffers(r.offers); setBulletins(r.bulletins); })
      .catch(() => {});
  };
  useEffect(() => { load(); }, []);

  const toggle = async (key: string, val: boolean) => {
    await api("/v1/merchant/customer-app/settings", { method: "PATCH", json: { [key]: val } });
    load();
  };

  return (
    <Shell>
      <div className="card" style={{ marginBottom: 16 }}>
        <h3>{t(lang, "portalSwitchesTitle")}</h3>
        {settings && (
          <div style={{ display: "grid", gap: 8, marginTop: 10 }}>
            {[
              ["allowOnlinePayment", "allow_online_payment", t(lang, "onlinePaymentSwitch")],
              ["allowTickets", "allow_tickets", t(lang, "ticketsSwitch")],
              ["allowPackageChange", "allow_package_change", t(lang, "pkgChangeSwitch")],
              ["allowInvoices", "allow_invoices", t(lang, "invoicesSwitch")],
              ["allowBandwidth", "allow_bandwidth", t(lang, "bandwidthSwitch")],
              ["allowOffers", "allow_offers", t(lang, "offersSwitch")],
              ["allowBulletin", "allow_bulletin", t(lang, "bulletinSwitch")],
              ["allowMovieServer", "allow_movie_server", t(lang, "movieServerSwitch")],
            ].map(([camel, snake, label]) => (
              <label key={camel} style={{ display: "flex", gap: 10, alignItems: "center" }}>
                <input type="checkbox" checked={Boolean(settings[snake!])} onChange={(e) => toggle(camel!, e.target.checked)} />
                <span>{label}</span>
              </label>
            ))}
          </div>
        )}
      </div>
      <div className="grid-2">
        <div className="card"><h3>{t(lang, "offersTitle")} ({offers.length})</h3>{offers.map((o) => <div key={o.id}><strong>{o.title}</strong>: {o.description}</div>)}</div>
        <div className="card"><h3>{t(lang, "bulletinsTitle")} ({bulletins.length})</h3>{bulletins.map((b) => <div key={b.id}><strong>{b.title}</strong>: {b.body}</div>)}</div>
      </div>
    </Shell>
  );
}
