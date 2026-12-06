"use client";
import { formatBDT } from "@isp/domain";
import { useEffect, useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { t } from "../../lib/i18n";

export default function ResellersPage() {
  const { lang } = useAppShell();
  const [items, setItems] = useState<{ id: string; name: string; email: string; role: string; billingModel: string; clientCount: number; balancePaisa: number; panelStatus: string }[]>([]);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<string | null>(null);

  const load = () => api<{ items: typeof items }>("/v1/merchant/resellers").then((r) => setItems(r.items)).catch(() => {});
  useEffect(() => { load(); }, []);

  const add = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      await api("/v1/merchant/resellers", { method: "POST", json: { name, email, password } });
      setName(""); setEmail(""); setPassword("");
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  return (
    <Shell>
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}
      <div className="card" style={{ marginBottom: 16 }}>
        <h3>{t(lang, "addResellerTitle")}</h3>
        <form onSubmit={add} className="toolbar" style={{ marginTop: 10 }}>
          <input required placeholder={t(lang, "nameCol")} value={name} onChange={(e) => setName(e.target.value)} />
          <input required type="email" placeholder={t(lang, "emailInputLabel")} value={email} onChange={(e) => setEmail(e.target.value)} />
          <input required type="password" minLength={10} placeholder={t(lang, "password10PlusPlaceholder")} value={password} onChange={(e) => setPassword(e.target.value)} />
          <button type="submit" className="sc-btn primary">{t(lang, "createResellerBtn")}</button>
        </form>
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr><th>{t(lang, "nameCol")}</th><th>{t(lang, "emailInputLabel")}</th><th>{t(lang, "roleLabel")}</th><th>{t(lang, "billingCol")}</th><th>{t(lang, "clientsCountCol")}</th><th>{t(lang, "balanceCol")}</th><th>{t(lang, "panelCol")}</th></tr></thead>
          <tbody>
            {items.map((r) => (
              <tr key={r.id}>
                <td>{r.name}</td><td>{r.email}</td><td>{r.role}</td><td>{r.billingModel}</td>
                <td>{r.clientCount}</td><td>{formatBDT(Number(r.balancePaisa))}</td>
                <td>
                  <button type="button" className={`sc-btn ${r.panelStatus === "on" ? "primary" : ""}`} onClick={async () => {
                    await api(`/v1/merchant/resellers/${r.id}/panel-status`, { method: "PATCH", json: { panelStatus: r.panelStatus === "on" ? "off" : "on" } });
                    load();
                  }}>{r.panelStatus.toUpperCase()}</button>
                </td>
              </tr>
            ))}
            {items.length === 0 && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noResellersYet")}</td></tr>}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}
