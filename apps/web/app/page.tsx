"use client";
import { formatBDT } from "@isp/domain";
import { useEffect, useState } from "react";
import { Shell } from "../components/Shell";
import { api } from "../lib/api";

interface Dashboard {
  todayCollectionPaisa: number;
  totalClients: number;
  activeClients: number;
  expiredClients: number;
  totalDuePaisa: number;
  last7Days: { day: string; totalPaisa: number }[];
}

export default function DashboardPage() {
  const [d, setD] = useState<Dashboard | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api<Dashboard>("/v1/merchant/billing/dashboard").then(setD).catch((e: Error) => setErr(e.message));
  }, []);

  const max = Math.max(1, ...(d?.last7Days.map((x) => x.totalPaisa) ?? [1]));
  return (
    <Shell>
      {err && <div className="error">ডেটা লোড করা যায়নি: {err}</div>}
      {d && (
        <>
          <div className="stats">
            <div className="stat"><div className="label">আজকের কালেকশন</div><div className="num">{formatBDT(d.todayCollectionPaisa)}</div></div>
            <div className="stat"><div className="label">মোট ক্লায়েন্ট</div><div className="num">{d.totalClients}</div></div>
            <div className="stat"><div className="label">Active</div><div className="num">{d.activeClients}</div></div>
            <div className="stat"><div className="label">Expired</div><div className="num">{d.expiredClients}</div></div>
            <div className="stat"><div className="label">মোট বকেয়া</div><div className="num">{formatBDT(d.totalDuePaisa)}</div></div>
          </div>
          <div className="card">
            <h3>গত ৭ দিনের কালেকশন</h3>
            <div className="bars">
              {d.last7Days.map((x) => (
                <div key={x.day} style={{ flex: 1 }}>
                  <div className="bar" style={{ height: `${(x.totalPaisa / max) * 140}px` }} title={formatBDT(x.totalPaisa)} />
                  <div className="bar-label">{x.day.slice(5)}</div>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </Shell>
  );
}
