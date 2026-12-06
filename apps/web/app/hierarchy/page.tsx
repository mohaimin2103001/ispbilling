"use client";
import { formatBDT } from "@isp/domain";
import { useEffect, useState } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { t } from "../../lib/i18n";

export default function HierarchyPage() {
  const { lang } = useAppShell();
  const [pops, setPops] = useState<{ popId: string; popName: string; clientCount: number; totalDuePaisa: number; totalCollectionPaisa: number }[]>([]);
  const [branches, setBranches] = useState<{ id: string; name: string }[]>([]);

  useEffect(() => {
    api<{ items: typeof pops }>("/v1/merchant/hierarchy/accounting").then((r) => setPops(r.items)).catch(() => {});
    api<{ items: typeof branches }>("/v1/merchant/hierarchy/branches").then((r) => setBranches(r.items)).catch(() => {});
  }, []);

  return (
    <Shell>
      <div className="card" style={{ marginBottom: 16 }}>
        <h3>{t(lang, "branchesTitle")}</h3>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {branches.map((b) => <span key={b.id} className="pill green">{b.name}</span>)}
          {branches.length === 0 && <span style={{ color: "var(--muted)" }}>{t(lang, "noBranchesLoaded")}</span>}
        </div>
      </div>

      <div className="card">
        <h3>{t(lang, "popAccountingTitle")}</h3>
        <div className="table-wrap">
          <table>
            <thead><tr><th>{t(lang, "popNameCol")}</th><th>{t(lang, "clientsCountCol")}</th><th>{t(lang, "totalCollectionCol")}</th><th>{t(lang, "dueAmountCol")}</th></tr></thead>
            <tbody>
              {pops.map((p) => (
                <tr key={p.popId}>
                  <td>{p.popName}</td><td>{p.clientCount}</td>
                  <td>{formatBDT(Number(p.totalCollectionPaisa))}</td>
                  <td>{formatBDT(Number(p.totalDuePaisa))}</td>
                </tr>
              ))}
              {pops.length === 0 && <tr><td colSpan={4} style={{ color: "var(--muted)" }}>{t(lang, "noPopsFound")}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </Shell>
  );
}
