"use client";
import { formatBDT } from "@isp/domain";
import { useCallback, useEffect, useState } from "react";
import { DateInput } from "../../components/DateInput";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDisplayDate } from "../../lib/format";
import { t } from "../../lib/i18n";

interface DueRow {
  id: string;
  code: string;
  name: string;
  phone: string;
  pppoeUsername: string;
  duePaisa: number;
  overdueDays: number;
  ageingBucket: string;
  promiseUntil: string | null;
}

export default function DuePage() {
  const { lang } = useAppShell();
  const [items, setItems] = useState<DueRow[]>([]);
  const [activeRow, setActiveRow] = useState<DueRow | null>(null);
  const [amt, setAmt] = useState("");
  const [promiseDate, setPromiseDate] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => {
    api<{ items: DueRow[] }>("/v1/merchant/billing/due").then((r) => setItems(r.items)).catch(() => {});
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <Shell>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}
      <div className="card">
        <h3>{t(lang, "dueAgeingTitle")}</h3>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t(lang, "codeCol")}</th>
                <th>{t(lang, "nameCol")}</th>
                <th>PPPoE</th>
                <th>{t(lang, "phone")}</th>
                <th>{t(lang, "dueAmountCol")}</th>
                <th>{t(lang, "overdueDaysCol")}</th>
                <th>{t(lang, "bucketCol")}</th>
                <th>{t(lang, "promiseDateCol")}</th>
                <th>{t(lang, "actionsCol")}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((c) => (
                <tr key={c.id}>
                  <td>{c.code}</td><td>{c.name}</td><td>{c.pppoeUsername}</td><td>{c.phone}</td>
                  <td>{formatBDT(Number(c.duePaisa))}</td><td>{c.overdueDays}</td>
                  <td><span className="pill amber">{c.ageingBucket}</span></td>
                  <td>{formatDisplayDate(c.promiseUntil, lang)}</td>
                  <td>
                    <button
                      type="button"
                      className="sc-btn"
                      onClick={() => {
                        setActiveRow(c);
                        setAmt(String(Number(c.duePaisa) / 100));
                        setPromiseDate(c.promiseUntil ?? "");
                        setErr(null);
                      }}
                    >
                      {t(lang, "duePromiseTitle")}
                    </button>
                  </td>
                </tr>
              ))}
              {items.length === 0 && <tr><td colSpan={9} style={{ color: "var(--muted)" }}>{t(lang, "noDueClients")}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      {activeRow && (
        <div className="modal-backdrop" onClick={() => setActiveRow(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3>{t(lang, "duePromiseTitle")}: {activeRow.name}</h3>
            <form
              className="form"
              style={{ marginTop: 10 }}
              onSubmit={async (e) => {
                e.preventDefault();
                setErr(null);
                try {
                  if (Number(amt) > 0) {
                    await api("/v1/merchant/billing/collect-v2", {
                      method: "POST",
                      headers: { "idempotency-key": `due-page-${activeRow.id}-${Date.now()}` },
                      json: {
                        clientId: activeRow.id,
                        amountTaka: Number(amt),
                        method: "cash",
                        mode: "due",
                        ...(promiseDate ? { promiseDate } : {}),
                      },
                    });
                  } else if (promiseDate) {
                    await api(`/v1/merchant/clients/${activeRow.id}/promise`, { method: "POST", json: { date: promiseDate } });
                  }
                  setMsg(`${activeRow.name}: ${t(lang, "dueBucketLabel")} ✓`);
                  setActiveRow(null);
                  load();
                } catch (ex) {
                  setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
                }
              }}
            >
              <label>{t(lang, "amountTakaLabel")}<input type="number" min="0" max={Number(activeRow.duePaisa) / 100} value={amt} onChange={(e) => setAmt(e.target.value)} /></label>
              <label>{t(lang, "promiseDateCol")}<DateInput value={promiseDate} onChange={setPromiseDate} /></label>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" className="sc-btn" onClick={() => setActiveRow(null)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "collectDueOnlyBtn")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </Shell>
  );
}
