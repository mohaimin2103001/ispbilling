"use client";
import { useState } from "react";
import { useAdmin } from "../../../components/AdminShell";
import { useAppShell } from "../../../components/Shell";
import { PasswordField } from "../../../components/ui";
import { api } from "../../../lib/api";
import { errText } from "../../../lib/errors";
import { formatDateTime, formatStatusLabel } from "../../../lib/format";
import { t, type DictKey } from "../../../lib/i18n";
import { useApi } from "../../../lib/useApi";
import { TableBox } from "../../../components/TableBox";

const ROLES = ["owner", "admin", "billing", "support"];
interface Member { id: string; email: string; name: string; role: string; active: boolean; lastLoginAt: string | null }

export default function AdminTeam() {
  const { lang } = useAppShell();
  const me = useAdmin();
  const { data, error, reload } = useApi<{ items: Member[] }>("/v1/platform/team");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const change = (id: string, json: object) => api(`/v1/platform/team/${id}`, { method: "PATCH", json }).then(() => setErr(null)).catch((e) => setErr(errText(lang, e))).finally(reload);
  return (
    <>
      <div className="page-head"><div><h1>{t(lang, "a_team")}</h1><p>{t(lang, "a_roleHelp")}</p></div></div>
      {(error || err) && <div className="error" role="alert" style={{ marginBottom: 14 }}>{err ?? error}</div>}
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "a_colName")}</th><th>{t(lang, "a_colRole")}</th><th>{t(lang, "a_colLogin")}</th><th>{t(lang, "a_colState")}</th><th /></tr></thead>
          <tbody>
            {data?.items.map((m) => (
              <tr key={m.id}>
                <td><strong>{m.name}</strong><div className="hint">{m.email}</div></td>
                <td><select value={m.role} disabled={m.id === me.id} aria-label={t(lang, "a_colRole")} onChange={(e) => void change(m.id, { role: e.target.value })} style={{ background: "var(--surface)", color: "var(--ink)", border: "1px solid var(--line)", borderRadius: 10, padding: "4px 10px" }}>{ROLES.map((r) => <option key={r} value={r}>{t(lang, `a_role_${r}` as DictKey)}</option>)}</select></td>
                <td>{m.lastLoginAt ? formatDateTime(m.lastLoginAt, lang) : formatStatusLabel("never", lang)}</td>
                <td><span className={`pill ${m.active ? "green" : "gray"}`}>{formatStatusLabel(m.active ? "active" : "disabled", lang)}</span></td>
                <td>{m.id !== me.id && <button type="button" className={`sc-btn${m.active ? " danger" : ""}`} onClick={() => void change(m.id, { active: !m.active })}>{t(lang, m.active ? "a_disable" : "a_enable")}</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableBox>
      <form className="card form" style={{ marginTop: 16 }} onSubmit={async (e) => {
        e.preventDefault();
        const el = e.currentTarget;
        const f = new FormData(el);
        try {
          await api("/v1/platform/team", { method: "POST", json: { name: String(f.get("name")), email: String(f.get("email")), role: String(f.get("role")), password } });
          el.reset();
          setPassword("");
          setErr(null);
          reload();
        } catch (ex) {
          setErr(errText(lang, ex));
        }
      }}>
        <h3>{t(lang, "a_teamNew")}</h3>
        <div className="row">
          <label>{t(lang, "a_colName")}<input name="name" required minLength={2} maxLength={80} /></label>
          <label>{t(lang, "s_email")}<input name="email" type="email" required autoComplete="off" /></label>
          <label>{t(lang, "a_colRole")}<select name="role" defaultValue="support">{ROLES.map((r) => <option key={r} value={r}>{t(lang, `a_role_${r}` as DictKey)}</option>)}</select></label>
          <label htmlFor="firstpw">{t(lang, "a_firstPw")}<PasswordField id="firstpw" value={password} onChange={setPassword} lang={lang} autoComplete="new-password" minLength={12} /></label>
        </div>
        <span className="hint">{t(lang, "a_teamHint")}</span>
        <div className="modal-actions"><button type="submit" className="sc-btn primary">{t(lang, "a_create")}</button></div>
      </form>
    </>
  );
}
