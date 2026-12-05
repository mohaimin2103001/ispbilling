"use client";
import { useEffect, useState } from "react";
import { Shell } from "../../components/Shell";
import { api } from "../../lib/api";

export default function CustomerAppPage() {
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
        <h3>Customer App & Portal — Global Feature Switches</h3>
        {settings && (
          <div style={{ display: "grid", gap: 8, marginTop: 10 }}>
            {[
              ["allowOnlinePayment", "allow_online_payment", "Online Payment"],
              ["allowTickets", "allow_tickets", "Support Tickets"],
              ["allowPackageChange", "allow_package_change", "Package Change Request"],
              ["allowInvoices", "allow_invoices", "Invoices"],
              ["allowBandwidth", "allow_bandwidth", "Bandwidth Graph"],
              ["allowOffers", "allow_offers", "Offers"],
              ["allowBulletin", "allow_bulletin", "Notice Bulletin"],
              ["allowMovieServer", "allow_movie_server", "Movie Server"],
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
        <div className="card"><h3>Offers ({offers.length})</h3>{offers.map((o) => <div key={o.id}><strong>{o.title}</strong>: {o.description}</div>)}</div>
        <div className="card"><h3>Bulletins ({bulletins.length})</h3>{bulletins.map((b) => <div key={b.id}><strong>{b.title}</strong>: {b.body}</div>)}</div>
      </div>
    </Shell>
  );
}
