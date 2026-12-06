"use client";
import { formatBDT } from "@isp/domain";
import { useEffect, useState } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatDisplayDate } from "../../lib/format";
import { t } from "../../lib/i18n";

export default function DuePage() {
  const { lang } = useAppShell();
  const [items, setItems] = useState<{ id: string; code: string; name: string; phone: string; pppoeUsername: string; duePaisa: number; overdueDays: number; ageingBucket: string; promiseUntil: string | null }[]>([]);

  useEffect(() => {
    api<{ items: typeof items }>("/v1/merchant/billing/due").then((r) => setItems(r.items)).catch(() => {});
  }, []);

  return (
    <Shell>
      <div className="card">
        <h3>{t(lang, "dueAgeingTitle")}</h3>
        <div className="table-wrap">
          <table>
            <thead><tr><th>{t(lang, "codeCol")}</th><th>{t(lang, "nameCol")}</th><th>PPPoE</th><th>{t(lang, "phone")}</th><th>{t(lang, "dueAmountCol")}</th><th>{t(lang, "overdueDaysCol")}</th><th>{t(lang, "bucketCol")}</th><th>{t(lang, "promiseDateCol")}</th></tr></thead>
            <tbody>
              {items.map((c) => (
                <tr key={c.id}>
                  <td>{c.code}</td><td>{c.name}</td><td>{c.pppoeUsername}</td><td>{c.phone}</td>
                  <td>{formatBDT(Number(c.duePaisa))}</td><td>{c.overdueDays}</td>
                  <td><span className="pill amber">{c.ageingBucket}</span></td>
                  <td>{formatDisplayDate(c.promiseUntil, lang)}</td>
                </tr>
              ))}
              {items.length === 0 && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "noDueClients")}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </Shell>
  );
}
