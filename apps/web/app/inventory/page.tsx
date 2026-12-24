"use client";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { SectionTrash } from "../../components/SectionTrash";
import { Shell, useAppShell } from "../../components/Shell";
import { INV, useStockAccess, type StockRow } from "../../components/StockParts";
import { t, type DictKey } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";
import { Boxes, Devices } from "./Field";
import { History } from "./History";
import { Sales } from "./Sales";
import { Stock } from "./Stock";

const TABS: [string, DictKey][] = [
  ["stock", "iv_tabStock"], ["sales", "iv_tabSales"], ["history", "iv_tabHistory"], ["tj", "invTjTab"], ["devices", "invDevicesTab"], ["damaged", "invDamagedTab"],
];

export default function InventoryPage() {
  return (
    <Suspense>
      <Shell><InventoryInner /></Shell>
    </Suspense>
  );
}

function InventoryInner() {
  const { lang } = useAppShell();
  const go = useRouter();
  const params = useSearchParams();
  const tab = TABS.some(([k]) => k === params.get("tab")) ? params.get("tab")! : "stock";
  const { manage } = useStockAccess();
  const stock = useApi<{ items: StockRow[] }>(`${INV}/stock`);
  const [notice, setNotice] = useState<string | null>(null);
  const open = (key: string, item?: string) => {
    setNotice(null);
    go.push(key === "stock" ? "/inventory/" : `/inventory/?tab=${key}${item ? `&item=${item}` : ""}`);
  };
  const props = { lang, canManage: manage, rows: stock.data?.items ?? null, say: setNotice, reload: stock.reload };
  return (
    <>
      <div className="page-head">
        <div><h1>{t(lang, "inventoryNav")}</h1><p>{t(lang, "iv_lead")}</p></div>
        <SectionTrash section="inventory" lang={lang} onRestored={stock.reload} />
      </div>
      <div className="tabs" role="tablist">
        {TABS.map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} className={tab === key ? "active" : ""} onClick={() => open(key)}>{t(lang, label)}</button>
        ))}
      </div>
      {notice && <div className="success" role="status" style={{ marginBottom: 12 }}>{notice}</div>}
      {stock.error && <div className="error" style={{ marginBottom: 12 }}>{stock.error}</div>}
      {tab === "stock" && <Stock {...props} onHistory={(id) => open("history", id)} />}
      {tab === "sales" && <Sales {...props} />}
      {tab === "history" && <History key={params.get("item") ?? ""} lang={lang} rows={props.rows} item={params.get("item") ?? ""} />}
      {tab === "tj" && <Boxes {...props} />}
      {(tab === "devices" || tab === "damaged") && <Devices {...props} damaged={tab === "damaged"} />}
    </>
  );
}
