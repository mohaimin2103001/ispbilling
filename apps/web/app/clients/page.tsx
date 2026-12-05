"use client";
import { formatBDT } from "@isp/domain";
import { useEffect, useState } from "react";
import { Shell } from "../../components/Shell";
import { api } from "../../lib/api";

interface ClientRow {
  id: string;
  code: string;
  name: string;
  phone: string;
  pppoeUsername: string;
  status: string;
  duePaisa: string | number;
  expiresOn: string | null;
}

const PILL: Record<string, string> = {
  active: "green",
  due: "amber",
  expired: "red",
  inactive: "gray",
  blocked: "red",
  disabled: "amber",
  left: "gray",
};
const LABEL: Record<string, string> = {
  active: "Active",
  due: "Due",
  expired: "Expired",
  inactive: "Inactive",
  blocked: "Blocked",
  disabled: "Disabled",
  left: "Left",
};

export default function ClientsPage() {
  const [q, setQ] = useState("");
  const [status, setStatus] = useState(() => {
    if (typeof window === "undefined") return "";
    return new URLSearchParams(window.location.search).get("status") ?? "";
  });
  const [rows, setRows] = useState<ClientRow[]>([]);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (status) params.set("status", status);
    const t = setTimeout(() => {
      api<{ items: ClientRow[] }>(`/v1/merchant/clients?${params}`)
        .then((r) => {
          setRows(r.items);
          setErr(null);
        })
        .catch((e: Error) =>
          setErr(e.message === "query_too_short" ? "খুঁজতে কমপক্ষে ৩ অক্ষর লিখুন (PPPoE / ঠিকানা / ফোন)" : e.message),
        );
    }, 250);
    return () => clearTimeout(t);
  }, [q, status]);

  return (
    <Shell>
      <div className="toolbar">
        <input placeholder="নাম / PPPoE / ফোন দিয়ে খুঁজুন" value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">সব</option>
          <option value="active">Active</option>
          <option value="due">Due</option>
          <option value="expired">Expired</option>
          <option value="online">Online</option>
          <option value="offline">Offline</option>
          <option value="disabled">Disabled</option>
        </select>
      </div>
      {err && <div className="notice">{err}</div>}
      {!err && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr><th>Code</th><th>নাম</th><th>PPPoE</th><th>ফোন</th><th>স্ট্যাটাস</th><th>বকেয়া</th><th>মেয়াদ</th></tr>
            </thead>
            <tbody>
              {rows.map((c) => (
                <tr key={c.id}>
                  <td>{c.code}</td>
                  <td>{c.name}</td>
                  <td>{c.pppoeUsername}</td>
                  <td>{c.phone}</td>
                  <td><span className={`pill ${PILL[c.status] ?? "gray"}`}>{LABEL[c.status] ?? c.status}</span></td>
                  <td>{formatBDT(Number(c.duePaisa))}</td>
                  <td>{c.expiresOn ?? "—"}</td>
                </tr>
              ))}
              {rows.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>কোনো ক্লায়েন্ট পাওয়া যায়নি</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </Shell>
  );
}
