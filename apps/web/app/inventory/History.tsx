"use client";
import { useState } from "react";
import { DateInput } from "../../components/DateInput";
import { fullName, INV, moveNote, qtyText, type StockRow } from "../../components/StockParts";
import { TableBox } from "../../components/TableBox";
import { formatDateTime } from "../../lib/format";
import { t, type DictKey, type Lang } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

interface Move {
  id: string; itemName: string; parentName: string | null; unit: string; qty: string; reason: string; byName: string | null; saleNo: number | null;
  locationLabel: string | null; clientName: string | null; technicianName: string | null; expenseId: string | null; note: string | null; createdAt: string;
}
const REASONS = ["purchase", "issue", "sell", "return", "adjust"] as const;

/** Every movement in and out, newest first. */
export function History({ lang, rows, item: start }: { lang: Lang; rows: StockRow[] | null; item: string }) {
  const [item, setItem] = useState(start);
  const [reason, setReason] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const query = new URLSearchParams(Object.entries({ itemId: item, reason, from, to }).filter(([, v]) => v));
  const list = useApi<{ items: Move[] }>(`${INV}/ledger?${query}`);
  return (
    <>
      <div className="toolbar">
        <select value={item} onChange={(e) => setItem(e.target.value)} aria-label={t(lang, "iv_item")}>
          <option value="">{t(lang, "iv_allCategories")}</option>
          {[...(rows ?? [])].sort((a, b) => fullName(a).localeCompare(fullName(b))).map((r) => <option key={r.id} value={r.id}>{fullName(r)}</option>)}
        </select>
        <select value={reason} onChange={(e) => setReason(e.target.value)} aria-label={t(lang, "iv_what")}>
          <option value="">{t(lang, "iv_what")}: {t(lang, "a_all")}</option>
          {REASONS.map((r) => <option key={r} value={r}>{t(lang, `iv_r_${r}` as DictKey)}</option>)}
        </select>
        <DateInput value={from} onChange={setFrom} placeholder={t(lang, "fromDate")} />
        <DateInput value={to} onChange={setTo} placeholder={t(lang, "toDate")} />
      </div>
      {list.error && <div className="error" style={{ marginBottom: 12 }}>{list.error}</div>}
      <TableBox>
        <table>
          <thead>
            <tr>
              <th>{t(lang, "dateCol")}</th><th>{t(lang, "iv_item")}</th><th>{t(lang, "iv_what")}</th><th>{t(lang, "qtyLabel")}</th>
              <th>{t(lang, "iv_to")}</th><th>{t(lang, "iv_by")}</th><th>{t(lang, "noteLabel")}</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.items.map((m) => {
              const into = Number(m.qty) > 0;
              return (
                <tr key={m.id}>
                  <td data-sort={m.createdAt}>{formatDateTime(m.createdAt, lang)}</td>
                  <td><strong>{m.itemName}</strong>{m.parentName && <div className="hint">{m.parentName}</div>}</td>
                  <td>{t(lang, `iv_r_${m.reason}` as DictKey)}</td>
                  <td data-sort={m.qty}><span className={`pill ${into ? "green" : "amber"}`}>{into ? "+" : "−"}{qtyText(lang, Math.abs(Number(m.qty)), m.unit)}</span></td>
                  <td>{[m.clientName, m.technicianName, m.locationLabel].filter(Boolean).join(" · ") || "—"}</td>
                  <td>{m.byName ?? "—"}</td>
                  <td>{moveNote(lang, m)}{m.expenseId && <span className="pill blue" style={{ marginLeft: 6 }}>{t(lang, "iv_inAccounts")}</span>}</td>
                </tr>
              );
            })}
            {list.data && !list.data.items.length && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
    </>
  );
}
