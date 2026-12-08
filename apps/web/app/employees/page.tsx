"use client";
import { formatBDT } from "@isp/domain";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { formatStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";

interface Emp {
  id: string;
  email: string;
  name: string;
  role: string;
  permissions: string[];
  active: boolean;
  homeBranchId?: string | null;
  homeBranchName?: string | null;
  managedBranchId?: string | null;
  managedBranchName?: string | null;
  specificClientsOnly?: boolean;
  branchIds?: string[];
  clientIds?: string[];
}

interface PayrollRow {
  id: string;
  userId: string;
  employeeName: string;
  role: string;
  month: string;
  salaryPaisa: number;
  advancePaisa: number;
  payablePaisa: number;
  paidPaisa: number;
  duePaisa: number;
  status: string;
}

const EMP_ROLES = ["manager", "collector", "technician", "support"];

export default function EmployeesPage() {
  const { lang } = useAppShell();
  const [tab, setTab] = useState<"list" | "roles" | "payroll">("list");

  const [emps, setEmps] = useState<Emp[]>([]);
  const [branches, setBranches] = useState<{ id: string; name: string }[]>([]);
  const [clients, setClients] = useState<{ id: string; name: string; pppoeUsername: string }[]>([]);
  const [rolesCatalog, setRolesCatalog] = useState<{ allPermissions: string[]; roles: { role: string; permissions: string[] }[] }>({
    allPermissions: [],
    roles: [],
  });

  // Payroll state
  const [month, setMonth] = useState(new Date().toISOString().slice(0, 7));
  const [payroll, setPayroll] = useState<PayrollRow[]>([]);
  const [payUserId, setPayUserId] = useState("");
  const [salaryTaka, setSalaryTaka] = useState("");
  const [advanceTaka, setAdvanceTaka] = useState("0");

  // Add/Edit Employee form
  const [editing, setEditing] = useState<Emp | null>(null);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("collector");
  const [password, setPassword] = useState("");
  const [homeBranchId, setHomeBranchId] = useState("");
  const [isManager, setIsManager] = useState(false);
  const [branchIds, setBranchIds] = useState<string[]>([]);
  const [specificClientsOnly, setSpecificClientsOnly] = useState(false);
  const [clientIds, setClientIds] = useState<string[]>([]);

  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => {
    api<{ items: Emp[] }>("/v1/merchant/employees").then((r) => setEmps(r.items)).catch(() => {});
    api<{ items: typeof branches }>("/v1/merchant/branches/accessible").then((r) => setBranches(r.items)).catch(() => {});
    api<typeof rolesCatalog>("/v1/merchant/employees/roles").then(setRolesCatalog).catch(() => {});
    api<{ items: typeof clients }>("/v1/merchant/clients?pageSize=200").then((r) => setClients(r.items)).catch(() => {});
  }, []);

  const loadPayroll = useCallback(() => {
    api<{ items: PayrollRow[] }>(`/v1/merchant/employees/payroll?month=${month}`).then((r) => setPayroll(r.items)).catch(() => {});
  }, [month]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (tab === "payroll") loadPayroll(); }, [tab, loadPayroll]);

  const resetForm = () => {
    setEditing(null);
    setName(""); setEmail(""); setRole("collector"); setPassword("");
    setHomeBranchId(branches[0]?.id ?? ""); setIsManager(false);
    setBranchIds([]); setSpecificClientsOnly(false); setClientIds([]);
  };

  const submitEmployee = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    setMsg(null);
    try {
      const managedBranchId = isManager && homeBranchId ? homeBranchId : null;
      if (editing) {
        await api(`/v1/merchant/employees/${editing.id}`, {
          method: "PATCH",
          json: {
            name,
            role,
            homeBranchId: homeBranchId || null,
            managedBranchId,
            branchIds,
            specificClientsOnly,
            clientIds: specificClientsOnly ? clientIds : [],
          },
        });
        setMsg(`${name}: Updated ✓`);
      } else {
        await api("/v1/merchant/employees", {
          method: "POST",
          json: {
            name,
            email,
            role,
            password,
            homeBranchId: homeBranchId || null,
            managedBranchId,
            branchIds,
            specificClientsOnly,
            clientIds: specificClientsOnly ? clientIds : [],
          },
        });
        setMsg(`${name}: Created ✓`);
      }
      resetForm();
      load();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(lang, "failedLabel"));
    }
  };

  const toggleArr = (arr: string[], val: string, setFn: (v: string[]) => void) => {
    setFn(arr.includes(val) ? arr.filter((x) => x !== val) : [...arr, val]);
  };

  const submitPayroll = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      await api("/v1/merchant/employees/payroll", {
        method: "POST",
        json: { userId: payUserId, month, salaryTaka: Number(salaryTaka), advanceTaka: Number(advanceTaka) || 0 },
      });
      setMsg("Payroll entry saved ✓");
      setSalaryTaka(""); setAdvanceTaka("0");
      loadPayroll();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Failed");
    }
  };

  return (
    <Shell>
      {/* Point 31: Employee Module Tabs */}
      <div className="toolbar">
        <button type="button" className={`sc-btn ${tab === "list" ? "primary" : ""}`} onClick={() => setTab("list")}>{t(lang, "employeeNav")}</button>
        <button type="button" className={`sc-btn ${tab === "roles" ? "primary" : ""}`} onClick={() => setTab("roles")}>Roles & Permissions</button>
        <button type="button" className={`sc-btn ${tab === "payroll" ? "primary" : ""}`} onClick={() => setTab("payroll")}>{t(lang, "payrollTab")}</button>
      </div>

      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      {tab === "list" && (
        <>
          <form className="card form" onSubmit={submitEmployee} style={{ marginBottom: 16, maxWidth: 720 }}>
            <h3>{editing ? `Edit: ${editing.name}` : t(lang, "addEmployeeTitle")}</h3>
            <div className="wiz-grid">
              <label>{t(lang, "nameCol")} *<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
              {!editing && <label>{t(lang, "emailInputLabel")} *<input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>}
              <label>{t(lang, "roleLabel")}
                <select value={role} onChange={(e) => setRole(e.target.value)}>
                  {EMP_ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
              </label>
              {!editing && <label>{t(lang, "passwordMin10")} *<input type="password" minLength={10} required value={password} onChange={(e) => setPassword(e.target.value)} /></label>}

              {/* Points 47–48: Home Branch + Branch Manager (max 1 managed branch, only from Home Branch) */}
              <label>Home Branch
                <select value={homeBranchId} onChange={(e) => setHomeBranchId(e.target.value)}>
                  <option value="">— Default —</option>
                  {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 8, paddingTop: 22 }}>
                <input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={isManager} onChange={(e) => setIsManager(e.target.checked)} disabled={!homeBranchId} />
                Assign as Manager of Home Branch (Max 1)
              </label>
            </div>

            {/* Point 48: Multi-branch access checkboxes */}
            <div>
              <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 4 }}>Branch Access Checkboxes</div>
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                {branches.map((b) => (
                  <label key={b.id} style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 13 }}>
                    <input type="checkbox" style={{ width: 15, minHeight: 15 }} checked={branchIds.includes(b.id)} onChange={() => toggleArr(branchIds, b.id, setBranchIds)} />
                    {b.name}
                  </label>
                ))}
              </div>
            </div>

            {/* Point 32: Specific client access option */}
            <div style={{ borderTop: "1px solid var(--line)", paddingTop: 8 }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <input type="checkbox" style={{ width: 16, minHeight: 16 }} checked={specificClientsOnly} onChange={(e) => setSpecificClientsOnly(e.target.checked)} />
                <strong>Restrict to Specific Assigned Clients Only</strong>
              </label>
              {specificClientsOnly && (
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", maxHeight: 140, overflowY: "auto", marginTop: 6, padding: 8, background: "var(--surface2)", borderRadius: 8 }}>
                  {clients.map((cl) => (
                    <label key={cl.id} style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12 }}>
                      <input type="checkbox" style={{ width: 14, minHeight: 14 }} checked={clientIds.includes(cl.id)} onChange={() => toggleArr(clientIds, cl.id, setClientIds)} />
                      {cl.name} ({cl.pppoeUsername})
                    </label>
                  ))}
                </div>
              )}
            </div>

            <div style={{ display: "flex", gap: 8 }}>
              {editing && <button type="button" className="sc-btn" onClick={resetForm}>{t(lang, "cancel")}</button>}
              <button className="sc-btn primary" type="submit">{editing ? t(lang, "save") : t(lang, "createBtn")}</button>
            </div>
          </form>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "nameCol")}</th>
                  <th>{t(lang, "emailInputLabel")}</th>
                  <th>{t(lang, "roleLabel")}</th>
                  <th>Home / Managed Branch</th>
                  <th>Scope</th>
                  <th>{t(lang, "statusCol")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {emps.map((u) => (
                  <tr key={u.id}>
                    <td><strong>{u.name}</strong></td>
                    <td>{u.email}</td>
                    <td>{u.role}</td>
                    <td>
                      <div>{u.homeBranchName ?? "—"}</div>
                      {u.managedBranchName && <span className="pill green">Manager: {u.managedBranchName}</span>}
                    </td>
                    <td>
                      {u.specificClientsOnly
                        ? <span className="pill amber">Specific ({u.clientIds?.length ?? 0})</span>
                        : <span>{u.branchIds?.length ?? 0} branches</span>}
                    </td>
                    <td><span className={`pill ${u.active ? "green" : "gray"}`}>{formatStatusLabel(u.active ? "active" : "inactive", lang)}</span></td>
                    <td>
                      <div style={{ display: "flex", gap: 6 }}>
                        {u.role !== "merchant" && (
                          <button type="button" className="sc-btn" onClick={() => {
                            setEditing(u);
                            setName(u.name); setRole(u.role);
                            setHomeBranchId(u.homeBranchId ?? "");
                            setIsManager(Boolean(u.managedBranchId));
                            setBranchIds(u.branchIds ?? []);
                            setSpecificClientsOnly(Boolean(u.specificClientsOnly));
                            setClientIds(u.clientIds ?? []);
                          }}>{t(lang, "editBtn")}</button>
                        )}
                        {u.active && u.role !== "merchant" && (
                          <button type="button" className="sc-btn danger" onClick={async () => {
                            if (!window.confirm(`${u.name}: ${t(lang, "confirmDeactivateEmp")}`)) return;
                            await api(`/v1/merchant/employees/${u.id}/deactivate`, { method: "POST" });
                            load();
                          }}>{t(lang, "deactivateBtn")}</button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === "roles" && (
        <div className="card">
          <h3>Role Presets & Permission Matrix</h3>
          <div style={{ display: "grid", gap: 12, marginTop: 12 }}>
            {rolesCatalog.roles.map((r) => (
              <div key={r.role} className="card" style={{ padding: 12 }}>
                <strong style={{ textTransform: "capitalize" }}>{r.role}</strong>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
                  {r.permissions.map((p) => <span key={p} className="pill gray">{p}</span>)}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === "payroll" && (
        <>
          <form className="card form" onSubmit={submitPayroll} style={{ marginBottom: 16 }}>
            <h3>{t(lang, "payrollTab")} — {month}</h3>
            <div className="wiz-grid">
              <label>Month<input type="month" value={month} onChange={(e) => setMonth(e.target.value)} /></label>
              <label>{t(lang, "employeeCol")} *
                <select required value={payUserId} onChange={(e) => setPayUserId(e.target.value)}>
                  <option value="">Select Employee…</option>
                  {emps.filter((e) => e.active && e.role !== "merchant").map((e) => (
                    <option key={e.id} value={e.id}>{e.name} ({e.role})</option>
                  ))}
                </select>
              </label>
              <label>Base Salary (৳) *<input type="number" min={0} required value={salaryTaka} onChange={(e) => setSalaryTaka(e.target.value)} /></label>
              <label>Advance Taken (৳)<input type="number" min={0} value={advanceTaka} onChange={(e) => setAdvanceTaka(e.target.value)} /></label>
            </div>
            <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
          </form>

          <div className="table-wrap">
            <table>
              <thead><tr><th>{t(lang, "employeeCol")}</th><th>Salary</th><th>Advance</th><th>Payable</th><th>Paid</th><th>Due</th><th>{t(lang, "statusCol")}</th><th /></tr></thead>
              <tbody>
                {payroll.map((p) => (
                  <tr key={p.id}>
                    <td><strong>{p.employeeName}</strong> ({p.role})</td>
                    <td>{formatBDT(p.salaryPaisa)}</td>
                    <td>{formatBDT(p.advancePaisa)}</td>
                    <td><strong>{formatBDT(p.payablePaisa)}</strong></td>
                    <td>{formatBDT(p.paidPaisa)}</td>
                    <td style={{ color: p.duePaisa > 0 ? "var(--red)" : "var(--green-600)" }}>{formatBDT(p.duePaisa)}</td>
                    <td><span className={`pill ${p.status === "paid" ? "green" : p.status === "partial" ? "amber" : "red"}`}>{p.status}</span></td>
                    <td>
                      {p.duePaisa > 0 && (
                        <button type="button" className="sc-btn primary" onClick={async () => {
                          await api(`/v1/merchant/employees/payroll/${p.id}/pay`, {
                            method: "POST",
                            json: { amountTaka: Math.round(p.duePaisa / 100) },
                          });
                          loadPayroll();
                        }}>Pay Full</button>
                      )}
                    </td>
                  </tr>
                ))}
                {payroll.length === 0 && <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Shell>
  );
}
