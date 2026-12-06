"use client";
import { useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";

interface Emp { id: string; email: string; name: string; role: string; active: boolean }
const ROLES = ["manager", "collector", "technician", "support", "reseller", "sub_reseller", "retailer"];

export default function EmployeesPage() {
  const { lang } = useAppShell();
  const { data, error, reload } = useApi<{ items: Emp[] }>("/v1/merchant/employees");
  const [msg, setMsg] = useState<string | null>(null);

  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    try {
      await api("/v1/merchant/employees", { method: "POST", json: { email: f.get("email"), name: f.get("name"), role: f.get("role"), password: f.get("password") } });
      e.currentTarget.reset();
      setMsg(null);
      reload();
    } catch (ex) {
      setMsg((ex as Error).message);
    }
  }
  async function off(u: Emp) {
    if (!window.confirm(`${u.name}: ${t(lang, "confirmDeactivateEmp")}`)) return;
    await api(`/v1/merchant/employees/${u.id}/deactivate`, { method: "POST" }).catch((e: Error) => setMsg(e.message));
    reload();
  }

  return (
    <Shell>
      <form className="card form" onSubmit={add} style={{ marginBottom: 16 }}>
        <h3>{t(lang, "addEmployeeTitle")}</h3>
        <label>{t(lang, "nameCol")}<input name="name" required /></label>
        <label>{t(lang, "emailInputLabel")}<input name="email" type="email" required /></label>
        <label>{t(lang, "roleLabel")}<select name="role">{ROLES.map((r) => <option key={r}>{r}</option>)}</select></label>
        <label>{t(lang, "passwordMin10")}<input name="password" type="password" minLength={10} required autoComplete="new-password" /></label>
        <button className="sc-btn primary" type="submit">{t(lang, "createBtn")}</button>
      </form>
      {msg && <div className="error" style={{ marginBottom: 12 }}>{msg}</div>}
      {error && <div className="error">{error}</div>}
      <div className="table-wrap">
        <table>
          <thead><tr><th>{t(lang, "nameCol")}</th><th>{t(lang, "emailInputLabel")}</th><th>{t(lang, "roleLabel")}</th><th>{t(lang, "statusCol")}</th><th /></tr></thead>
          <tbody>
            {(data?.items ?? []).map((u) => (
              <tr key={u.id}>
                <td>{u.name}</td><td>{u.email}</td><td>{u.role}</td>
                <td><span className={`pill ${u.active ? "green" : "gray"}`}>{formatStatusLabel(u.active ? "active" : "inactive", lang)}</span></td>
                <td>{u.active && u.role !== "merchant" && <button className="sc-btn" onClick={() => off(u)}>{t(lang, "deactivateBtn")}</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}
