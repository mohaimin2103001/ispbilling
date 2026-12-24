"use client";
import { TableBox } from "../../components/TableBox";
import { formatMoney, formatNum } from "../../lib/format";
import { t, type Lang } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

interface Given {
  id: string;
  name: string;
  reachable: boolean | null;
  clientCount: number;
  /** null while the MikroTik does not answer */
  onlineCount: number | null;
  packages: { id: string; name: string; pricePaisa: number }[];
}

/** The MikroTiks a reseller was given: to look at, with nothing to press. */
export function GivenRouters({ lang }: { lang: Lang }) {
  const { data, error } = useApi<{ items: Given[] }>("/v1/merchant/my-routers");
  if (error) return <div className="error">{error}</div>;
  if (!data) return null;
  return (
    <section style={{ marginBottom: 24 }}>
      <div className="page-head">
        <div>
          <h1>{t(lang, "gr_title")}</h1>
          <p>{t(lang, "gr_lead")}</p>
        </div>
      </div>
      <TableBox>
        <table>
          <thead><tr><th>MikroTik</th><th>{t(lang, "statusCol")}</th><th>{t(lang, "gr_clients")}</th><th>{t(lang, "gr_online")}</th><th>{t(lang, "gr_packages")}</th></tr></thead>
          <tbody>
            {data.items.map((r) => (
              <tr key={r.id}>
                <td><strong>{r.name}</strong></td>
                <td><span className={`pill ${r.reachable ? "green" : r.reachable === null ? "gray" : "red"}`}>{t(lang, r.reachable ? "gr_up" : r.reachable === null ? "gr_unknown" : "gr_down")}</span></td>
                <td>{formatNum(r.clientCount, lang)}</td>
                <td>{r.onlineCount === null ? "—" : formatNum(r.onlineCount, lang)}</td>
                <td>{r.packages.map((p) => `${p.name} (${formatMoney(p.pricePaisa, lang)})`).join(", ") || "—"}</td>
              </tr>
            ))}
            {!data.items.length && <tr><td colSpan={5} style={{ color: "var(--muted)" }}>{t(lang, "gr_none")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
    </section>
  );
}
