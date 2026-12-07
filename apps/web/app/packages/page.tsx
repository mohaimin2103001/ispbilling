"use client";
import { useEffect, useState } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatMoney, formatNum } from "../../lib/format";
import { t } from "../../lib/i18n";

export default function PackagesPage() {
  const { lang } = useAppShell();
  const [items, setItems] = useState<{ id: string; name: string; pricePaisa: number; realSpeedMbps: number; displaySpeedMbps: number; bdixSpeedMbps: number | null; mikrotikProfile: string; quotaType: string }[]>([]);

  useEffect(() => {
    api<{ items: typeof items }>("/v1/merchant/packages").then((r) => setItems(r.items)).catch(() => {});
  }, []);

  return (
    <Shell>
      <div className="card">
        <h3>{t(lang, "packagesSyncedTitle")}</h3>
        <div className="table-wrap" style={{ marginTop: 10 }}>
          <table>
            <thead>
              <tr>
                <th>{t(lang, "packageIdCol")}</th>
                <th>{t(lang, "nameCol")}</th>
                <th>{t(lang, "priceTakaLabel")}</th>
                <th>{t(lang, "realSpeedCol")}</th>
                <th>{t(lang, "displaySpeedCol")}</th>
                <th>BDIX</th>
                <th>{t(lang, "profileNameLabel")}</th>
                <th>{t(lang, "quotaCol")}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((p) => (
                <tr key={p.id}>
                  <td><code style={{ fontSize: 11.5 }}>{p.id}</code></td>
                  <td><strong>{p.name}</strong></td>
                  <td>{formatMoney(Number(p.pricePaisa), lang)}</td>
                  <td>{formatNum(p.realSpeedMbps, lang)} Mbps</td>
                  <td>{formatNum(p.displaySpeedMbps, lang)} Mbps</td>
                  <td>{p.bdixSpeedMbps ? `${formatNum(p.bdixSpeedMbps, lang)} Mbps` : "—"}</td>
                  <td><code>{p.mikrotikProfile}</code></td>
                  <td>{p.quotaType}</td>
                </tr>
              ))}
              {items.length === 0 && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "noPackagesYet")}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </Shell>
  );
}
