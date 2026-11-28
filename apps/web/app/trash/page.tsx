"use client";
import { useState } from "react";
import { Shell } from "../../components/Shell";
import { api } from "../../lib/api";
import { useApi } from "../../lib/useApi";

interface Row { id: string; code: string; name: string; phone: string; pppoeUsername: string; deletedAt: string }

export default function TrashPage() {
  const { data, error, reload } = useApi<{ items: Row[] }>("/v1/merchant/trash/clients");
  const [msg, setMsg] = useState<string | null>(null);

  async function act(r: Row, kind: "restore" | "purge") {
    if (kind === "purge" && !window.confirm(`${r.name} স্থায়ীভাবে মুছে ফেলবেন? এটি ফেরানো যাবে না।`)) return;
    try {
      await api(kind === "restore" ? `/v1/merchant/trash/clients/${r.id}/restore` : `/v1/merchant/trash/clients/${r.id}`, {
        method: kind === "restore" ? "POST" : "DELETE",
      });
      reload();
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  return (
    <Shell>
      <p style={{ color: "var(--muted)" }}>মুছে ফেলা ক্লায়েন্ট এখানে থাকে। আর্থিক লেনদেন থাকলে স্থায়ী মুছে ফেলা যায় না। Trash-এর ক্লায়েন্ট রাউটারে স্বয়ংক্রিয়ভাবে ফিরে আসে না।</p>
      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {error && <div className="error">{error}</div>}
      <div className="table-wrap">
        <table>
          <thead><tr><th>Code</th><th>নাম</th><th>PPPoE</th><th>মুছেছে</th><th /></tr></thead>
          <tbody>
            {(data?.items ?? []).map((r) => (
              <tr key={r.id}>
                <td>{r.code}</td><td>{r.name}</td><td>{r.pppoeUsername}</td><td>{new Date(r.deletedAt).toLocaleString("bn-BD")}</td>
                <td style={{ display: "flex", gap: 6 }}>
                  <button className="sc-btn primary" onClick={() => act(r, "restore")}>Restore</button>
                  <button className="sc-btn" onClick={() => act(r, "purge")}>স্থায়ী মুছুন</button>
                </td>
              </tr>
            ))}
            {data && data.items.length === 0 && <tr><td colSpan={5} style={{ color: "var(--muted)" }}>Trash খালি</td></tr>}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}
