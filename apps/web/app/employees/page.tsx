"use client";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { CopyIdField } from "../../components/CopyIdBadge";
import { DateInput } from "../../components/DateInput";
import { PasswordInput } from "../../components/PasswordInput";
import { SectionTrash } from "../../components/SectionTrash";
import { Shell, useAppShell } from "../../components/Shell";
import { api } from "../../lib/api";
import { errText } from "../../lib/errors";
import { formatDisplayDate, formatMoney, formatNum, formatStatusLabel } from "../../lib/format";
import { t, tf, type Lang } from "../../lib/i18n";
import { smallPhoto } from "../../lib/image";
import { TableBox } from "../../components/TableBox";

interface Emp {
  id: string;
  employeeCode: string | null;
  username: string | null;
  email: string;
  name: string;
  phone: string | null;
  presentAddress: string | null;
  nidNumber: string | null;
  idCardNumber: string | null;
  photoDataUrl: string | null;
  joiningDate: string | null;
  salaryPaisa: number;
  role: string;
  roleId: string | null;
  roleName: string | null;
  rolePermissions: string[];
  permissions: string[];
  revokedPermissions: string[];
  effectivePermissions: string[];
  active: boolean;
  hardLocked?: boolean;
  lockedUntil?: string | null;
  homeBranchId?: string | null;
  homeBranchName?: string | null;
  managedBranchId?: string | null;
  managedBranchName?: string | null;
  specificClientsOnly?: boolean;
  branchIds?: string[];
  clientIds?: string[];
}

interface RoleItem {
  id: string;
  slug: string;
  role: string;
  name: string;
  description: string;
  permissions: string[];
  isSystem: boolean;
  employeeCount: number;
}

interface EmpSummary {
  totalEmployees: number;
  activeCount: number;
  inactiveCount: number;
  totalMonthlySalaryPaisa: number;
}

interface PayrollRow {
  id: string;
  payrollId: string | null;
  userId: string;
  employeeCode: string;
  employeeName: string;
  photoDataUrl: string | null;
  role: string;
  roleName: string;
  homeBranchId: string | null;
  homeBranchName: string | null;
  month: string;
  salaryPaisa: number;
  advancePaisa: number;
  payablePaisa: number;
  paidPaisa: number;
  duePaisa: number;
  status: "paid" | "due";
  paidAt: string | null;
  paidByName: string | null;
  paidAccountType: string | null;
}

interface PayAccount {
  id: string;
  accountType: "cash" | "bank";
  bankAccountId: string | null;
  label: string;
  balancePaisa: number;
}

interface PayrollSummary {
  totalSalaryPaisa: number;
  totalAdvancePaisa: number;
  totalPayablePaisa: number;
  alreadyPaidPaisa: number;
  totalDuePaisa: number;
}

const PERMISSION_GROUPS: {
  key: string;
  en: string;
  bn: string;
  perms: { code: string; en: string; bn: string }[];
}[] = [
  {
    key: "clients",
    en: "Clients",
    bn: "ক্লায়েন্ট",
    perms: [
      { code: "clients.view", en: "View Clients", bn: "ক্লায়েন্ট দেখা" },
      { code: "clients.list", en: "Browse List", bn: "তালিকা ব্রাউজ" },
      { code: "branches.all", en: "Open Clients of Every Branch", bn: "সব ব্রাঞ্চের ক্লায়েন্ট খোলা" },
      { code: "clients.create", en: "Add Client", bn: "ক্লায়েন্ট যোগ" },
      { code: "clients.edit", en: "Edit Client", bn: "ক্লায়েন্ট সম্পাদনা" },
      { code: "clients.edit.package_fee", en: "Edit Package & Fee", bn: "প্যাকেজ ও ফি পরিবর্তন" },
      { code: "clients.edit.zone", en: "Edit POP/Zone/Area", bn: "POP/জোন/এরিয়া পরিবর্তন" },
      { code: "clients.edit.nid", en: "Edit NID Number", bn: "NID নম্বর পরিবর্তন" },
      { code: "clients.edit.password", en: "Change PPPoE Password", bn: "PPPoE পাসওয়ার্ড পরিবর্তন" },
      { code: "clients.mac_bind", en: "Bind / Unbind Router MAC", bn: "রাউটার MAC বাইন্ডিং" },
      { code: "clients.lock", en: "Lock / Unlock", bn: "লক / আনলক" },
      { code: "clients.delete", en: "Delete Client", bn: "ক্লায়েন্ট মুছুন" },
      { code: "clients.password.reveal", en: "Reveal PPPoE Password", bn: "PPPoE পাসওয়ার্ড দেখা" },
      { code: "clients.session_clear", en: "Session Clear", bn: "সেশন ক্লিয়ার" },
      { code: "trash.view", en: "View Trash", bn: "ট্র্যাশ দেখা" },
      { code: "trash.restore", en: "Restore Trash", bn: "পুনরুদ্ধার" },
    ],
  },
  {
    key: "billing",
    en: "Billing & Collection",
    bn: "বিল ও কালেকশন",
    perms: [
      { code: "billing.view", en: "View Billing", bn: "বিলিং দেখা" },
      { code: "billing.collect", en: "Collect Due / Recharge", bn: "বকেয়া আদায় / রিচার্জ" },
      { code: "billing.discount", en: "Apply Discount", bn: "ডিসকাউন্ট" },
      { code: "billing.invoice", en: "Invoices & Print", bn: "ইনভয়েস" },
      { code: "collection.view", en: "View Collections", bn: "সংগ্রহ দেখা" },
      { code: "payments.unmatched.manage", en: "Unmatched Payments", bn: "অমিল পেমেন্ট" },
      { code: "payment.reference_edit", en: "Payment Replace / Ref Edit", bn: "পেমেন্ট রিপ্লেস / রেফারেন্স" },
      { code: "payment.refund", en: "Refund Payment", bn: "পেমেন্ট রিফান্ড" },
      { code: "reports.view", en: "View Reports", bn: "রিপোর্ট দেখা" },
      { code: "reseller.csv_import_direct", en: "Reseller Direct CSV Import", bn: "রিসেলার সরাসরি CSV আমদানি" },
      { code: "vouchers.manage", en: "Manage Offer Vouchers & Referrals", bn: "অফার ভাউচার ও রেফারেল" },
      { code: "vouchers.unlock", en: "Unlock Locked Client Vouchers", bn: "ভাউচার আনলক" },
    ],
  },
  {
    key: "network",
    en: "Network",
    bn: "নেটওয়ার্ক",
    perms: [
      { code: "mikrotik.view", en: "MikroTik View", bn: "MikroTik দেখা" },
      { code: "mikrotik.manage", en: "MikroTik Manage", bn: "MikroTik পরিচালনা" },
      { code: "mikrotik.sync", en: "MikroTik Sync", bn: "MikroTik সিঙ্ক" },
      { code: "packages.view", en: "Packages View", bn: "প্যাকেজ দেখা" },
      { code: "packages.manage", en: "Packages Manage", bn: "প্যাকেজ পরিচালনা" },
      { code: "olt.view", en: "OLT / ONU View", bn: "OLT / ONU দেখা" },
      { code: "olt.manage", en: "OLT / ONU Manage", bn: "OLT / ONU পরিচালনা" },
      { code: "olt.onu_control", en: "ONU Reboot / Enable / Disable", bn: "ONU রিবুট / চালু / বন্ধ" },
      { code: "hotspot.view", en: "Hotspot View", bn: "হটস্পট দেখা" },
      { code: "hotspot.manage", en: "Hotspot Manage, Sell & See Codes", bn: "হটস্পট পরিচালনা, বিক্রি ও কোড দেখা" },
      { code: "bandwidth.view", en: "Bandwidth View", bn: "ব্যান্ডউইথ দেখা" },
      { code: "iplog.view", en: "IP Log View", bn: "IP লগ দেখা" },
    ],
  },
  {
    key: "reseller",
    en: "Reseller",
    bn: "রিসেলার",
    perms: [
      { code: "resellers.view", en: "View Resellers", bn: "রিসেলার দেখা" },
      { code: "resellers.manage", en: "Manage Resellers", bn: "রিসেলার পরিচালনা" },
    ],
  },
  {
    key: "tickets",
    en: "Support Tickets",
    bn: "সাপোর্ট টিকেট",
    perms: [
      { code: "tickets.view", en: "View Tickets", bn: "টিকেট দেখা" },
      { code: "tickets.manage", en: "Manage Tickets", bn: "টিকেট পরিচালনা" },
    ],
  },
  {
    key: "accounts",
    en: "Accounts",
    bn: "অ্যাকাউন্টস",
    perms: [
      { code: "accounts.view", en: "View Accounts", bn: "অ্যাকাউন্টস দেখা" },
      { code: "accounts.manage", en: "Add Expense & Banks", bn: "খরচ ও ব্যাংক পরিচালনা" },
      { code: "inventory.view", en: "View Inventory", bn: "ইনভেন্টরি দেখা" },
      { code: "inventory.manage", en: "Manage Inventory", bn: "ইনভেন্টরি পরিচালনা" },
      { code: "assets.view", en: "View Fixed Assets", bn: "অ্যাসেট দেখা" },
      { code: "assets.manage", en: "Manage Fixed Assets", bn: "অ্যাসেট পরিচালনা" },
      { code: "schedule.view", en: "View Field Schedule", bn: "ফিল্ড শিডিউল দেখা" },
      { code: "schedule.manage", en: "Manage Field Schedule", bn: "ফিল্ড শিডিউল পরিচালনা" },
    ],
  },
  {
    key: "sms",
    en: "SMS",
    bn: "SMS",
    perms: [
      { code: "sms.view", en: "View SMS", bn: "SMS দেখা" },
      { code: "sms.send", en: "Send SMS", bn: "SMS পাঠানো" },
      { code: "sms.manage", en: "Manage Templates", bn: "টেমপ্লেট পরিচালনা" },
    ],
  },
  {
    key: "settings",
    en: "Settings & Admin",
    bn: "সেটিংস ও প্রশাসন",
    perms: [
      { code: "dashboard.view", en: "Dashboard View", bn: "ড্যাশবোর্ড" },
      { code: "employees.view", en: "View Employees", bn: "কর্মচারী দেখা" },
      { code: "employees.manage", en: "Manage Employees", bn: "কর্মচারী পরিচালনা" },
      { code: "activity.view", en: "Activity Log", bn: "অ্যাক্টিভিটি লগ" },
      { code: "backup.view", en: "View Backups", bn: "ব্যাকআপ দেখা" },
      { code: "settings.view", en: "View Profile Settings", bn: "সেটিংস দেখা" },
      { code: "ai_assistant.use", en: "Use AI Assistant", bn: "AI সহকারী ব্যবহার" },
    ],
  },
];

function Avatar({ name, photoDataUrl }: { name: string; photoDataUrl?: string | null }) {
  if (photoDataUrl) {
    return (
      <img
        src={photoDataUrl}
        alt={name}
        style={{ width: 32, height: 32, borderRadius: "50%", objectFit: "cover", border: "1px solid var(--line)", flexShrink: 0 }}
      />
    );
  }
  const init = (name || "EM").trim().slice(0, 2).toUpperCase();
  return (
    <span
      style={{
        width: 32,
        height: 32,
        borderRadius: "50%",
        background: "var(--green-600)",
        color: "var(--surface)",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: 12,
        fontWeight: 700,
        flexShrink: 0,
      }}
    >
      {init}
    </span>
  );
}

const labelText = (lang: Lang, en: string, bn: string) => (lang === "bn" ? bn : en);

export default function EmployeesPage() {
  const { lang, me } = useAppShell();
  const [tab, setTab] = useState<"employees" | "roles" | "permissions" | "payroll">("employees");

  const [emps, setEmps] = useState<Emp[]>([]);
  const [summary, setSummary] = useState<EmpSummary>({
    totalEmployees: 0,
    activeCount: 0,
    inactiveCount: 0,
    totalMonthlySalaryPaisa: 0,
  });
  const [branches, setBranches] = useState<{ id: string; name: string }[]>([]);
  const [clients, setClients] = useState<{ id: string; name: string; pppoeUsername: string }[]>([]);
  const [roles, setRoles] = useState<RoleItem[]>([]);
  const [allPerms, setAllPerms] = useState<string[]>([]);

  // Part 1: Add / Edit Employee Form (4 exact groups)
  const [showEmpForm, setShowEmpForm] = useState(false);
  const [editingEmp, setEditingEmp] = useState<Emp | null>(null);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [presentAddress, setPresentAddress] = useState("");
  const [nidNumber, setNidNumber] = useState("");
  const [idCard, setIdCard] = useState("");
  const [photoDataUrl, setPhotoDataUrl] = useState<string | null>(null);
  const [joiningDate, setJoiningDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [roleId, setRoleId] = useState("");
  const [homeBranchId, setHomeBranchId] = useState("");
  const [branchIds, setBranchIds] = useState<string[]>([]);
  const [isManager, setIsManager] = useState(false);
  const [specificClientsOnly, setSpecificClientsOnly] = useState(false);
  const [clientIds, setClientIds] = useState<string[]>([]);
  const [clientFilter, setClientFilter] = useState("");
  const [salaryTaka, setSalaryTaka] = useState("10000");

  // Part 2: Roles Tab
  const [showRoleForm, setShowRoleForm] = useState(false);
  const [editingRole, setEditingRole] = useState<RoleItem | null>(null);
  const [roleName, setRoleName] = useState("");
  const [roleDesc, setRoleDesc] = useState("");
  const [copyFromRoleId, setCopyFromRoleId] = useState("");
  const [rolePerms, setRolePerms] = useState<Set<string>>(new Set());

  // Part 3: Permissions Tab (Per Employee)
  const [permEmpId, setPermEmpId] = useState("");
  const [permDraft, setPermDraft] = useState<Set<string>>(new Set());

  // Part 4: Payroll Tab
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [payroll, setPayroll] = useState<PayrollRow[]>([]);
  const [paySummary, setPaySummary] = useState<PayrollSummary>({
    totalSalaryPaisa: 0,
    totalAdvancePaisa: 0,
    totalPayablePaisa: 0,
    alreadyPaidPaisa: 0,
    totalDuePaisa: 0,
  });
  const [payAccounts, setPayAccounts] = useState<PayAccount[]>([]);
  const [advEdits, setAdvEdits] = useState<Record<string, string>>({});
  const [payModalRow, setPayModalRow] = useState<PayrollRow | null>(null);
  const [chosenAccountKey, setChosenAccountKey] = useState("cash");
  const [payNote, setPayNote] = useState("");
  const [payingBusy, setPayingBusy] = useState(false);

  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const nonOwnerEmps = useMemo(() => emps.filter((u) => u.role !== "merchant"), [emps]);
  const assignableRoles = useMemo(() => roles.filter((r) => !r.isSystem && r.slug !== "merchant"), [roles]);

  const load = useCallback(() => {
    api<{ items: Emp[]; summary: EmpSummary }>("/v1/merchant/employees")
      .then((r) => {
        setEmps(r.items);
        if (r.summary) setSummary(r.summary);
        const firstStaff = r.items.find((u) => u.role !== "merchant");
        if (firstStaff && !permEmpId) {
          setPermEmpId(firstStaff.id);
          setPermDraft(new Set(firstStaff.effectivePermissions ?? []));
        }
      })
      .catch((e: unknown) => setErr(errText(lang, e)));
    api<{ items: typeof branches }>("/v1/merchant/branches/accessible")
      .then((r) => {
        setBranches(r.items);
        if (r.items[0] && !homeBranchId) setHomeBranchId(r.items[0].id);
      })
      .catch(() => {});
    api<{ allPermissions: string[]; roles: RoleItem[] }>("/v1/merchant/employees/roles")
      .then((r) => {
        setRoles(r.roles);
        setAllPerms(r.allPermissions);
        const defRole = r.roles.find((x) => !x.isSystem && x.slug === "collector") ?? r.roles.find((x) => !x.isSystem);
        if (defRole && !roleId) setRoleId(defRole.id);
      })
      .catch(() => {});
    api<{ items: typeof clients }>("/v1/merchant/clients?pageSize=200")
      .then((r) => setClients(r.items))
      .catch(() => {});
  }, [homeBranchId, permEmpId, roleId]);

  const loadPayroll = useCallback(() => {
    api<{ items: PayrollRow[]; summary: PayrollSummary; accounts: PayAccount[] }>(`/v1/merchant/employees/payroll?month=${month}`)
      .then((r) => {
        setPayroll(r.items);
        if (r.summary) setPaySummary(r.summary);
        setPayAccounts(r.accounts ?? []);
        const advs: Record<string, string> = {};
        for (const row of r.items) advs[row.userId] = String(Math.round(row.advancePaisa / 100));
        setAdvEdits(advs);
      })
      .catch((e: unknown) => setErr(errText(lang, e)));
  }, [month]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (tab === "payroll") loadPayroll(); }, [tab, loadPayroll]);

  const selectedPermEmp = useMemo(() => nonOwnerEmps.find((e) => e.id === permEmpId) ?? null, [nonOwnerEmps, permEmpId]);
  useEffect(() => {
    if (selectedPermEmp) {
      setPermDraft(new Set(selectedPermEmp.effectivePermissions ?? []));
    }
  }, [selectedPermEmp]);

  const resetEmpForm = () => {
    setEditingEmp(null);
    setName("");
    setPhone("");
    setEmail("");
    setPresentAddress("");
    setNidNumber("");
    setIdCard("");
    setPhotoDataUrl(null);
    setJoiningDate(new Date().toISOString().slice(0, 10));
    setUsername("");
    setPassword("");
    const defRole = assignableRoles.find((r) => r.slug === "collector") ?? assignableRoles[0];
    setRoleId(defRole?.id ?? "");
    const firstBr = branches[0]?.id ?? "";
    setHomeBranchId(firstBr);
    setBranchIds(firstBr ? [firstBr] : []);
    setIsManager(false);
    setSpecificClientsOnly(false);
    setClientIds([]);
    setSalaryTaka("10000");
  };

  const openAddEmp = () => {
    setErr(null);
    setMsg(null);
    resetEmpForm();
    setShowEmpForm(true);
  };

  const openEditEmp = (u: Emp) => {
    setErr(null);
    setMsg(null);
    setEditingEmp(u);
    setName(u.name);
    setPhone(u.phone ?? "");
    setEmail(u.email);
    setPresentAddress(u.presentAddress ?? "");
    setNidNumber(u.nidNumber ?? "");
    setIdCard(u.idCardNumber ?? "");
    setPhotoDataUrl(u.photoDataUrl ?? null);
    setJoiningDate(u.joiningDate ?? new Date().toISOString().slice(0, 10));
    setUsername(u.username ?? "");
    setPassword("");
    setRoleId(u.roleId ?? assignableRoles.find((r) => r.slug === u.role)?.id ?? "");
    setHomeBranchId(u.homeBranchId ?? "");
    setBranchIds(u.branchIds ?? []);
    setIsManager(Boolean(u.managedBranchId));
    setSpecificClientsOnly(Boolean(u.specificClientsOnly));
    setClientIds(u.clientIds ?? []);
    setSalaryTaka(String(Math.round((u.salaryPaisa ?? 0) / 100)));
    setShowEmpForm(true);
  };

  const handlePhotoUpload = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErr(null);
    smallPhoto(file).then(setPhotoDataUrl).catch(() => setErr(t(lang, "em_badPhoto")));
  };

  const canManage = me?.role === "merchant" || !!me?.permissions.includes("employees.manage");
  const toTrash = async (u: Emp) => {
    if (!window.confirm(tf(lang, "em_deleteAsk", { n: u.name }))) return;
    setErr(null);
    try {
      await api(`/v1/merchant/employees/${u.id}`, { method: "DELETE" });
      setMsg(tf(lang, "em_deleted", { n: u.name }));
      load();
    } catch (e) {
      setErr(errText(lang, e));
    }
  };
  // The profile page links here with ?edit=<id>.
  const editAsked = useRef(false);
  useEffect(() => {
    if (editAsked.current || !emps.length) return;
    const u = emps.find((x) => x.id === new URLSearchParams(window.location.search).get("edit"));
    editAsked.current = true;
    if (u) openEditEmp(u);
  });

  const submitEmployee = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    setMsg(null);
    try {
      const managedBranchId = isManager && homeBranchId ? homeBranchId : null;
      const chosenBranches = branchIds.length > 0 ? branchIds : homeBranchId ? [homeBranchId] : [];
      if (editingEmp) {
        await api(`/v1/merchant/employees/${editingEmp.id}`, {
          method: "PATCH",
          json: {
            name: name.trim(),
            phone: phone.trim() || null,
            email: email.trim(),
            presentAddress: presentAddress.trim() || null,
            nidNumber: nidNumber.trim() || null,
            photoDataUrl,
            joiningDate: joiningDate || null,
            username: username.trim(),
            ...(password ? { password } : {}),
            roleId: roleId || undefined,
            homeBranchId: homeBranchId || null,
            managedBranchId,
            branchIds: chosenBranches,
            specificClientsOnly,
            clientIds: specificClientsOnly ? clientIds : [],
            salaryTaka: Number(salaryTaka) || 0,
          },
        });
        setMsg(`${name}: ${t(lang, "updatedMsg")}`);
      } else {
        const res = await api<{ employeeCode: string }>("/v1/merchant/employees", {
          method: "POST",
          json: {
            name: name.trim(),
            phone: phone.trim() || null,
            email: email.trim(),
            presentAddress: presentAddress.trim() || null,
            nidNumber: nidNumber.trim() || null,
            photoDataUrl,
            joiningDate: joiningDate || null,
            username: username.trim(),
            password,
            roleId: roleId || undefined,
            homeBranchId: homeBranchId || null,
            managedBranchId,
            branchIds: chosenBranches,
            specificClientsOnly,
            clientIds: specificClientsOnly ? clientIds : [],
            salaryTaka: Number(salaryTaka) || 0,
          },
        });
        setMsg(`${name} (${res.employeeCode}): ${t(lang, "createdMsg")}`);
      }
      setShowEmpForm(false);
      resetEmpForm();
      load();
    } catch (ex) {
      setErr(errText(lang, ex));
    }
  };

  const toggleArr = (arr: string[], val: string, setFn: (v: string[]) => void) => {
    setFn(arr.includes(val) ? arr.filter((x) => x !== val) : [...arr, val]);
  };

  const openAddRole = () => {
    setErr(null);
    setMsg(null);
    setEditingRole(null);
    setRoleName("");
    setRoleDesc("");
    setCopyFromRoleId("");
    setRolePerms(new Set(["dashboard.view"]));
    setShowRoleForm(true);
  };

  const openEditRole = (r: RoleItem) => {
    setErr(null);
    setMsg(null);
    setEditingRole(r);
    setRoleName(r.name);
    setRoleDesc(r.description);
    setCopyFromRoleId("");
    setRolePerms(new Set(r.permissions));
    setShowRoleForm(true);
  };

  const handleCopyFromRole = (srcId: string) => {
    setCopyFromRoleId(srcId);
    const src = roles.find((r) => r.id === srcId);
    if (src) {
      setRolePerms(new Set(src.permissions.filter((p) => p !== "backup.restore" && p !== "settings.manage" && p !== "clients.block")));
    }
  };

  const submitRole = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    setMsg(null);
    try {
      const perms = [...rolePerms].filter((p) => allPerms.includes(p));
      if (editingRole) {
        await api(`/v1/merchant/employees/roles/${editingRole.id}`, {
          method: "PATCH",
          json: { name: roleName.trim(), description: roleDesc.trim(), permissions: perms },
        });
        setMsg(`${roleName}: ${t(lang, "updatedMsg")}`);
      } else {
        await api("/v1/merchant/employees/roles", {
          method: "POST",
          json: {
            name: roleName.trim(),
            description: roleDesc.trim(),
            ...(copyFromRoleId ? { copyFromRoleId } : {}),
            permissions: perms,
          },
        });
        setMsg(`${roleName}: ${t(lang, "createdMsg")}`);
      }
      setShowRoleForm(false);
      load();
    } catch (ex) {
      setErr(errText(lang, ex));
    }
  };

  const deleteRole = async (r: RoleItem) => {
    setErr(null);
    setMsg(null);
    try {
      await api(`/v1/merchant/employees/roles/${r.id}`, { method: "DELETE" });
      setMsg(`${r.name}: ${t(lang, "deletedMsg")}`);
      load();
    } catch (ex) {
      setErr(errText(lang, ex));
    }
  };

  const saveEmployeePermissions = async () => {
    if (!selectedPermEmp) return;
    setErr(null);
    setMsg(null);
    try {
      await api(`/v1/merchant/employees/${selectedPermEmp.id}/permissions`, {
        method: "PUT",
        json: { effectivePermissions: [...permDraft] },
      });
      setMsg(`${selectedPermEmp.name}: ${t(lang, "savedMsg")}`);
      load();
    } catch (ex) {
      setErr(errText(lang, ex));
    }
  };

  const saveRowAdvance = async (row: PayrollRow) => {
    setErr(null);
    try {
      await api("/v1/merchant/employees/payroll", {
        method: "POST",
        json: {
          userId: row.userId,
          month,
          salaryTaka: Math.round(row.salaryPaisa / 100),
          advanceTaka: Number(advEdits[row.userId] ?? 0) || 0,
        },
      });
      setMsg(`${row.employeeName}: ${t(lang, "empAdvanceUpdateSaved")}`);
      loadPayroll();
    } catch (ex) {
      setErr(errText(lang, ex));
    }
  };

  const confirmPayrollPay = async (e: FormEvent) => {
    e.preventDefault();
    if (!payModalRow) return;
    setPayingBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const acct = payAccounts.find((a) => a.id === chosenAccountKey);
      const adv = Number(advEdits[payModalRow.userId] ?? Math.round(payModalRow.advancePaisa / 100)) || 0;
      await api("/v1/merchant/employees/payroll/pay", {
        method: "POST",
        json: {
          userId: payModalRow.userId,
          month,
          advanceTaka: adv,
          accountType: acct?.accountType ?? "cash",
          bankAccountId: acct?.accountType === "bank" ? acct.bankAccountId : null,
          note: payNote.trim() || undefined,
        },
      });
      setPayModalRow(null);
      setPayNote("");
      setMsg(`${payModalRow.employeeName}: ${t(lang, "empPaidBtn")} ✓`);
      loadPayroll();
    } catch (ex) {
      setErr(errText(lang, ex));
    } finally {
      setPayingBusy(false);
    }
  };

  const filteredClients = clients.filter((c) => {
    const q = clientFilter.trim().toLowerCase();
    if (!q) return true;
    return c.name.toLowerCase().includes(q) || c.pppoeUsername.toLowerCase().includes(q);
  });

  const nonDelegable = new Set(["backup.restore", "settings.manage", "clients.block"]);

  return (
    <Shell>
      {/* Part 5.1: 4 Tabs */}
      <div className="toolbar" style={{ marginBottom: 14 }}>
        <button type="button" className={`sc-btn ${tab === "employees" ? "primary" : ""}`} onClick={() => setTab("employees")}>
          {t(lang, "empTabEmployees")}
        </button>
        <button type="button" className={`sc-btn ${tab === "roles" ? "primary" : ""}`} onClick={() => setTab("roles")}>
          {t(lang, "empTabRoles")}
        </button>
        <button type="button" className={`sc-btn ${tab === "permissions" ? "primary" : ""}`} onClick={() => setTab("permissions")}>
          {t(lang, "empTabPermissions")}
        </button>
        <button type="button" className={`sc-btn ${tab === "payroll" ? "primary" : ""}`} onClick={() => setTab("payroll")}>
          {t(lang, "empTabPayroll")}
        </button>
        {tab === "employees" && (
          <span style={{ marginLeft: "auto", display: "inline-flex", gap: 8 }}>
            {canManage && <SectionTrash section="employees" lang={lang} onRestored={load} />}
            <button type="button" className="sc-btn primary" onClick={openAddEmp}>+ {t(lang, "addEmployeeTitle")}</button>
          </span>
        )}
        {tab === "roles" && (
          <button type="button" className="sc-btn primary" style={{ marginLeft: "auto" }} onClick={openAddRole}>
            {t(lang, "empAddRoleBtn")}
          </button>
        )}
      </div>

      {msg && <div className="notice" style={{ marginBottom: 12 }}>{msg}</div>}
      {err && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}

      {/* ───────── TAB 1: EMPLOYEES ───────── */}
      {tab === "employees" && (
        <>
          <div className="stats" style={{ marginBottom: 16 }}>
            <div className="stat">
              <div className="k">{t(lang, "empTotalCard")}</div>
              <div className="v">{formatNum(summary.totalEmployees, lang)}</div>
            </div>
            <div className="stat">
              <div className="k">{t(lang, "empActiveCard")}</div>
              <div className="v" style={{ color: "var(--green-600)" }}>{formatNum(summary.activeCount, lang)}</div>
            </div>
            <div className="stat">
              <div className="k">{t(lang, "empInactiveCard")}</div>
              <div className="v" style={{ color: "var(--muted)" }}>{formatNum(summary.inactiveCount, lang)}</div>
            </div>
            <div className="stat">
              <div className="k">{t(lang, "empTotalSalaryCard")}</div>
              <div className="v">{formatMoney(summary.totalMonthlySalaryPaisa, lang)}</div>
            </div>
          </div>

          {showEmpForm && (
            <form className="card form" onSubmit={submitEmployee} style={{ marginBottom: 18 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                <h3 style={{ margin: 0 }}>{editingEmp ? `${t(lang, "empEditTitle")}: ${editingEmp.name}` : t(lang, "addEmployeeTitle")}</h3>
                <button type="button" className="sc-btn" onClick={() => { setShowEmpForm(false); resetEmpForm(); }}>{t(lang, "cancel")}</button>
              </div>
              {editingEmp && (
                <div style={{ marginBottom: 10 }}>
                  <CopyIdField idValue={editingEmp.id} lang={lang} />
                </div>
              )}

              {/* Group 1: Personal Details */}
              <fieldset style={{ border: "1px solid var(--line)", borderRadius: 10, padding: 14, marginBottom: 12 }}>
                <legend style={{ fontWeight: 700, padding: "0 8px" }}>1. {t(lang, "empPersonalDetailsGroup")}</legend>
                <div className="wiz-grid">
                  <label>{t(lang, "empFullNameLabel")} *<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
                  <label>{t(lang, "phone")}<input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="017..." /></label>
                  <label>{t(lang, "emailInputLabel")} *<input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
                  <label>{t(lang, "empAddressLabel")}<input value={presentAddress} onChange={(e) => setPresentAddress(e.target.value)} /></label>
                  <label>{t(lang, "empNidLabel")}<input value={nidNumber} onChange={(e) => setNidNumber(e.target.value)} /></label>
                  <label>{t(lang, "em_idCard")}<input value={idCard} maxLength={40} onChange={(e) => setIdCard(e.target.value)} /></label>
                  <label>{t(lang, "empJoiningDateLabel")}<DateInput value={joiningDate} onChange={(v) => setJoiningDate(v)} /></label>
                  <label>
                    {t(lang, "empPhotoLabel")}
                    <input type="file" accept="image/*" onChange={handlePhotoUpload} />
                  </label>
                  {photoDataUrl && (
                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                      <Avatar name={name} photoDataUrl={photoDataUrl} />
                      <button type="button" className="sc-btn" onClick={() => setPhotoDataUrl(null)}>{t(lang, "removeBtn")}</button>
                    </div>
                  )}
                </div>
              </fieldset>

              {/* Group 2: Login & ID */}
              <fieldset style={{ border: "1px solid var(--line)", borderRadius: 10, padding: 14, marginBottom: 12 }}>
                <legend style={{ fontWeight: 700, padding: "0 8px" }}>2. {t(lang, "empLoginIdGroup")}</legend>
                <div className="wiz-grid">
                  <label>
                    {t(lang, "empIdCol")}
                    <input
                      readOnly
                      disabled
                      value={editingEmp?.employeeCode ?? t(lang, "empAutoIdHint")}
                      style={{ opacity: 0.75 }}
                    />
                  </label>
                  <label>
                    {t(lang, "empUsernameLabel")} *
                    <input
                      required
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder="rahim_col"
                    />
                  </label>
                  <label>
                    {editingEmp ? `${t(lang, "passwordInputLabel")} (${t(lang, "keepPassPlaceholder")})` : `${t(lang, "passwordInputLabel")} *`}
                    <PasswordInput
                      minLength={6}
                      required={!editingEmp}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••"
                    />
                  </label>
                </div>
              </fieldset>

              {/* Group 3: Job */}
              <fieldset style={{ border: "1px solid var(--line)", borderRadius: 10, padding: 14, marginBottom: 12 }}>
                <legend style={{ fontWeight: 700, padding: "0 8px" }}>3. {t(lang, "empJobGroup")}</legend>
                <div className="wiz-grid">
                  <label>
                    {t(lang, "roleLabel")} *
                    <select required value={roleId} onChange={(e) => setRoleId(e.target.value)}>
                      {assignableRoles.map((r) => (
                        <option key={r.id} value={r.id}>{r.name}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {t(lang, "empHomeBranchCol")}
                    <select value={homeBranchId} onChange={(e) => setHomeBranchId(e.target.value)}>
                      <option value="">—</option>
                      {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                    </select>
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: 8, paddingTop: 22 }}>
                    <input
                      type="checkbox"
                      style={{ width: 16, minHeight: 16 }}
                      checked={isManager}
                      onChange={(e) => setIsManager(e.target.checked)}
                      disabled={!homeBranchId}
                    />
                    <span>{t(lang, "empMakeManagerLabel")}</span>
                  </label>
                </div>

                <div style={{ marginTop: 10 }}>
                  <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 4 }}>{t(lang, "empBranchAccessHint")}</div>
                  <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                    {branches.map((b) => (
                      <label key={b.id} style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 13 }}>
                        <input
                          type="checkbox"
                          style={{ width: 15, minHeight: 15 }}
                          checked={branchIds.includes(b.id)}
                          onChange={() => toggleArr(branchIds, b.id, setBranchIds)}
                        />
                        <span>{b.name}</span>
                      </label>
                    ))}
                  </div>
                </div>

                <div style={{ borderTop: "1px solid var(--line)", paddingTop: 10, marginTop: 10 }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <input
                      type="checkbox"
                      style={{ width: 16, minHeight: 16 }}
                      checked={specificClientsOnly}
                      onChange={(e) => setSpecificClientsOnly(e.target.checked)}
                    />
                    <strong>{t(lang, "empRestrictClientsLabel")}</strong>
                  </label>
                  {specificClientsOnly && (
                    <div style={{ marginTop: 8, padding: 10, background: "var(--surface2)", borderRadius: 8 }}>
                      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6 }}>
                        <span style={{ fontSize: 12.5 }}>{t(lang, "empSelectClientsHint")}</span>
                        <input type="search"
                          value={clientFilter}
                          onChange={(e) => setClientFilter(e.target.value)}
                          placeholder={labelText(lang, "Search...", "খুঁজুন...")}
                          style={{ maxWidth: 220, marginLeft: "auto" }}
                        />
                      </div>
                      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", maxHeight: 150, overflowY: "auto" }}>
                        {filteredClients.map((cl) => (
                          <label key={cl.id} style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12 }}>
                            <input
                              type="checkbox"
                              style={{ width: 14, minHeight: 14 }}
                              checked={clientIds.includes(cl.id)}
                              onChange={() => toggleArr(clientIds, cl.id, setClientIds)}
                            />
                            <span>{cl.name} ({cl.pppoeUsername})</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </fieldset>

              {/* Group 4: Salary */}
              <fieldset style={{ border: "1px solid var(--line)", borderRadius: 10, padding: 14, marginBottom: 12 }}>
                <legend style={{ fontWeight: 700, padding: "0 8px" }}>4. {t(lang, "empSalaryGroup")}</legend>
                <div className="wiz-grid">
                  <label>
                    {t(lang, "empSalaryCol")} (৳) *
                    <input type="number" min={0} required value={salaryTaka} onChange={(e) => setSalaryTaka(e.target.value)} />
                  </label>
                </div>
              </fieldset>

              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" className="sc-btn" onClick={() => { setShowEmpForm(false); resetEmpForm(); }}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{editingEmp ? t(lang, "save") : t(lang, "createBtn")}</button>
              </div>
            </form>
          )}

          <TableBox>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "empIdCol")}</th>
                  <th>{t(lang, "nameCol")}</th>
                  <th>{t(lang, "phone")}</th>
                  <th>{t(lang, "roleLabel")}</th>
                  <th>{t(lang, "empHomeBranchCol")}</th>
                  <th>{t(lang, "empBranchAccessCol")}</th>
                  <th>{t(lang, "empSalaryCol")}</th>
                  <th>{t(lang, "statusCol")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {nonOwnerEmps.map((u) => {
                  const accessNames = (u.branchIds ?? [])
                    .map((id) => branches.find((b) => b.id === id)?.name)
                    .filter(Boolean)
                    .join(", ");
                  return (
                    <tr key={u.id}>
                      <td><code>{u.employeeCode ?? "—"}</code></td>
                      <td>
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <Avatar name={u.name} photoDataUrl={u.photoDataUrl} />
                          <div>
                            <Link href={`/employees/profile/?id=${u.id}`}><strong>{u.name}</strong></Link>
                            <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{u.username ?? u.email}</div>
                          </div>
                        </div>
                      </td>
                      <td>{u.phone ?? "—"}</td>
                      <td>{u.roleName ?? u.role}</td>
                      <td>
                        <div>{u.homeBranchName ?? "—"}</div>
                        {u.managedBranchName && (
                          <span className="pill green">{labelText(lang, "Manager", "ম্যানেজার")}: {u.managedBranchName}</span>
                        )}
                      </td>
                      <td>
                        <div>{accessNames || `${formatNum(u.branchIds?.length ?? 0, lang)}`}</div>
                        {u.specificClientsOnly && (
                          <span className="pill amber">
                            {labelText(lang, "Specific Clients", "নির্দিষ্ট ক্লায়েন্ট")}: {formatNum(u.clientIds?.length ?? 0, lang)}
                          </span>
                        )}
                      </td>
                      <td><strong>{formatMoney(u.salaryPaisa, lang)}</strong></td>
                      <td>
                        <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                          <span className={`pill ${u.active ? "green" : "gray"}`}>
                            {formatStatusLabel(u.active ? "active" : "inactive", lang)}
                          </span>
                          {(u.hardLocked || (u.lockedUntil && new Date(u.lockedUntil).getTime() > Date.now())) && (
                            <span className="pill red">{t(lang, "loginLockedBadge")}</span>
                          )}
                        </div>
                      </td>
                      <td>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                          <Link className="sc-btn" href={`/employees/profile/?id=${u.id}`}>{t(lang, "em_view")}</Link>
                          <button type="button" className="sc-btn" onClick={() => openEditEmp(u)}>{t(lang, "editBtn")}</button>
                          {me?.role === "merchant" && (u.hardLocked || (u.lockedUntil && new Date(u.lockedUntil).getTime() > Date.now())) && (
                            <button
                              type="button"
                              className="sc-btn primary"
                              onClick={async () => {
                                await api(`/v1/merchant/employees/${u.id}/unlock-login`, { method: "POST" });
                                load();
                              }}
                            >
                              {t(lang, "unlockLoginBtn")}
                            </button>
                          )}
                          {u.active ? (
                            <button
                              type="button"
                              className="sc-btn danger"
                              onClick={async () => {
                                if (!window.confirm(`${u.name}: ${t(lang, "empDeactivateWarn")}`)) return;
                                await api(`/v1/merchant/employees/${u.id}/deactivate`, { method: "POST" });
                                load();
                              }}
                            >
                              {t(lang, "deactivateBtn")}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="sc-btn primary"
                              onClick={async () => {
                                await api(`/v1/merchant/employees/${u.id}/reactivate`, { method: "POST" });
                                load();
                              }}
                            >
                              {t(lang, "empReactivateBtn")}
                            </button>
                          )}
                          {canManage && <button type="button" className="sc-btn danger" onClick={() => void toTrash(u)}>{t(lang, "deleteBtn")}</button>}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {nonOwnerEmps.length === 0 && (
                  <tr><td colSpan={9} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>
                )}
              </tbody>
            </table>
          </TableBox>
        </>
      )}

      {/* ───────── TAB 2: ROLES ───────── */}
      {tab === "roles" && (
        <>
          {showRoleForm && (
            <form className="card form" onSubmit={submitRole} style={{ marginBottom: 16 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <h3 style={{ margin: 0 }}>{editingRole ? `${t(lang, "empEditRoleBtn")}: ${editingRole.name}` : t(lang, "empAddRoleBtn")}</h3>
                <button type="button" className="sc-btn" onClick={() => setShowRoleForm(false)}>{t(lang, "cancel")}</button>
              </div>
              <div className="wiz-grid">
                <label>{t(lang, "empRoleNameLabel")} *<input required value={roleName} onChange={(e) => setRoleName(e.target.value)} /></label>
                <label>{t(lang, "empRoleDescLabel")}<input value={roleDesc} onChange={(e) => setRoleDesc(e.target.value)} /></label>
                {!editingRole && (
                  <label>
                    {t(lang, "empCopyPermsLabel")}
                    <select value={copyFromRoleId} onChange={(e) => handleCopyFromRole(e.target.value)}>
                      <option value="">{t(lang, "empNoneBlankOpt")}</option>
                      {roles.map((r) => (
                        <option key={r.id} value={r.id}>{r.name}</option>
                      ))}
                    </select>
                  </label>
                )}
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 10, marginTop: 10 }}>
                {PERMISSION_GROUPS.map((grp) => (
                  <div key={grp.key} style={{ border: "1px solid var(--line)", borderRadius: 8, padding: 10 }}>
                    <strong style={{ fontSize: 13 }}>{labelText(lang, grp.en, grp.bn)}</strong>
                    <div style={{ display: "grid", gap: 4, marginTop: 6 }}>
                      {grp.perms.filter((p) => !nonDelegable.has(p.code)).map((p) => (
                        <label key={p.code} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
                          <input
                            type="checkbox"
                            style={{ width: 14, minHeight: 14 }}
                            checked={rolePerms.has(p.code)}
                            onChange={(e) => {
                              const next = new Set(rolePerms);
                              if (e.target.checked) next.add(p.code);
                              else next.delete(p.code);
                              setRolePerms(next);
                            }}
                          />
                          <span>{labelText(lang, p.en, p.bn)}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                ))}
              </div>

              <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                <button type="button" className="sc-btn" onClick={() => setShowRoleForm(false)}>{t(lang, "cancel")}</button>
                <button type="submit" className="sc-btn primary">{t(lang, "save")}</button>
              </div>
            </form>
          )}

          <TableBox>
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "empRoleNameLabel")}</th>
                  <th>{t(lang, "empRoleDescLabel")}</th>
                  <th>{t(lang, "empStaffCountCol")}</th>
                  <th>{t(lang, "empPermCountCol")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {roles.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <strong>{r.name}</strong>{" "}
                      {r.isSystem && <span className="pill green">{t(lang, "empFixedRoleBadge")}</span>}
                    </td>
                    <td>{r.description || "—"}</td>
                    <td><strong>{formatNum(r.employeeCount, lang)}</strong></td>
                    <td>{formatNum(r.permissions.length, lang)}</td>
                    <td>
                      {r.isSystem ? (
                        <span style={{ color: "var(--muted)", fontSize: 12 }}>{t(lang, "empFixedRoleBadge")}</span>
                      ) : (
                        <div style={{ display: "flex", gap: 6 }}>
                          <button type="button" className="sc-btn" onClick={() => openEditRole(r)}>{t(lang, "editBtn")}</button>
                          <button type="button" className="sc-btn danger" onClick={() => deleteRole(r)}>{t(lang, "deleteBtn")}</button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableBox>
        </>
      )}

      {/* ───────── TAB 3: PERMISSIONS (PER EMPLOYEE) ───────── */}
      {tab === "permissions" && (
        <div className="card">
          <div className="toolbar" style={{ marginBottom: 12 }}>
            <label style={{ minWidth: 260 }}>
              {t(lang, "empSelectEmployeeLabel")}
              <select value={permEmpId} onChange={(e) => setPermEmpId(e.target.value)}>
                <option value="">{t(lang, "selectShort")}</option>
                {nonOwnerEmps.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.employeeCode ?? "—"} · {u.name} ({u.roleName ?? u.role})
                  </option>
                ))}
              </select>
            </label>
          </div>

          {selectedPermEmp && (
            <>
              <div style={{ display: "flex", alignItems: "center", gap: 12, padding: 12, background: "var(--surface2)", borderRadius: 10, marginBottom: 12, flexWrap: "wrap" }}>
                <Avatar name={selectedPermEmp.name} photoDataUrl={selectedPermEmp.photoDataUrl} />
                <div>
                  <div style={{ fontWeight: 700, fontSize: 15 }}>
                    {selectedPermEmp.name} <code style={{ fontSize: 12 }}>{selectedPermEmp.employeeCode ?? ""}</code>
                  </div>
                  <div style={{ fontSize: 13, color: "var(--muted)" }}>
                    {t(lang, "roleLabel")}: <strong>{selectedPermEmp.roleName ?? selectedPermEmp.role}</strong> ·{" "}
                    {t(lang, "empHomeBranchCol")}: <strong>{selectedPermEmp.homeBranchName ?? "—"}</strong>
                  </div>
                </div>
              </div>

              <div className="banner" style={{ marginBottom: 14 }}>
                {t(lang, "empPermOverrideNote")}
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 12 }}>
                {PERMISSION_GROUPS.map((grp) => (
                  <div key={grp.key} style={{ border: "1px solid var(--line)", borderRadius: 10, padding: 12 }}>
                    <h4 style={{ margin: "0 0 8px 0" }}>{labelText(lang, grp.en, grp.bn)}</h4>
                    <div style={{ display: "grid", gap: 6 }}>
                      {grp.perms.filter((p) => !nonDelegable.has(p.code)).map((p) => {
                        const isRoleDefault = (selectedPermEmp.rolePermissions ?? []).includes(p.code);
                        const checked = permDraft.has(p.code);
                        const isCustom = checked !== isRoleDefault;
                        return (
                          <label key={p.code} style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 13 }}>
                            <input
                              type="checkbox"
                              style={{ width: 15, minHeight: 15 }}
                              checked={checked}
                              onChange={(e) => {
                                const next = new Set(permDraft);
                                if (e.target.checked) next.add(p.code);
                                else next.delete(p.code);
                                setPermDraft(next);
                              }}
                            />
                            <span>{labelText(lang, p.en, p.bn)}</span>
                            {isCustom && <span className="pill amber" style={{ marginLeft: "auto", fontSize: 11 }}>{t(lang, "empCustomBadge")}</span>}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>

              <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
                <button
                  type="button"
                  className="sc-btn"
                  onClick={() => setPermDraft(new Set(selectedPermEmp.rolePermissions ?? []))}
                >
                  {t(lang, "empResetRolePermsBtn")}
                </button>
                <button type="button" className="sc-btn primary" onClick={saveEmployeePermissions}>
                  {t(lang, "empSavePermsBtn")}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* ───────── TAB 4: PAYROLL ───────── */}
      {tab === "payroll" && (
        <>
          <div className="toolbar" style={{ marginBottom: 12 }}>
            <label style={{ maxWidth: 200 }}>
              {t(lang, "empPayrollMonthLabel")}
              <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
            </label>
          </div>

          <div className="stats" style={{ marginBottom: 16 }}>
            <div className="stat">
              <div className="k">{t(lang, "empPayrollTotalSalary")}</div>
              <div className="v">{formatMoney(paySummary.totalSalaryPaisa, lang)}</div>
            </div>
            <div className="stat">
              <div className="k">{t(lang, "empPayrollAlreadyPaid")}</div>
              <div className="v" style={{ color: "var(--green-600)" }}>{formatMoney(paySummary.alreadyPaidPaisa, lang)}</div>
            </div>
            <div className="stat">
              <div className="k">{t(lang, "empPayrollTotalDue")}</div>
              <div className="v" style={{ color: "var(--red)" }}>{formatMoney(paySummary.totalDuePaisa, lang)}</div>
            </div>
          </div>

          <TableBox className="payroll-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t(lang, "empIdCol")}</th>
                  <th>{t(lang, "nameCol")}</th>
                  <th>{t(lang, "roleLabel")}</th>
                  <th>{t(lang, "empPayrollSalaryCol")}</th>
                  <th>{t(lang, "empPayrollAdvanceCol")}</th>
                  <th>{t(lang, "empPayrollPayableCol")}</th>
                  <th>{t(lang, "statusCol")}</th>
                  <th>{t(lang, "actionsCol")}</th>
                </tr>
              </thead>
              <tbody>
                {payroll.map((p) => {
                  const isPaid = p.status === "paid";
                  return (
                    <tr key={p.userId}>
                      <td data-label={t(lang, "empIdCol")}><code>{p.employeeCode}</code></td>
                      <td data-label={t(lang, "nameCol")}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <Avatar name={p.employeeName} photoDataUrl={p.photoDataUrl} />
                          <div>
                            <strong>{p.employeeName}</strong>
                            {p.paidAt && (
                              <div style={{ fontSize: 11, color: "var(--muted)" }}>
                                {formatDisplayDate(p.paidAt, lang)}
                                {p.paidByName ? ` · ${p.paidByName}` : ""}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>
                      <td data-label={t(lang, "roleLabel")}>{p.roleName}</td>
                      <td data-label={t(lang, "empPayrollSalaryCol")}>{formatMoney(p.salaryPaisa, lang)}</td>
                      <td data-label={t(lang, "empPayrollAdvanceCol")}>
                        {isPaid ? (
                          <span>{formatMoney(p.advancePaisa, lang)}</span>
                        ) : (
                          <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                            <input
                              type="number"
                              min={0}
                              style={{ width: 84 }}
                              value={advEdits[p.userId] ?? "0"}
                              onChange={(e) => setAdvEdits((prev) => ({ ...prev, [p.userId]: e.target.value }))}
                            />
                            <button type="button" className="sc-btn" onClick={() => saveRowAdvance(p)}>
                              {t(lang, "save")}
                            </button>
                          </div>
                        )}
                      </td>
                      <td data-label={t(lang, "empPayrollPayableCol")}><strong>{formatMoney(p.payablePaisa, lang)}</strong></td>
                      <td data-label={t(lang, "statusCol")}>
                        <span className={`pill ${isPaid ? "green" : "amber"}`}>
                          {isPaid ? t(lang, "empPaidBtn") : t(lang, "dueStatus")}
                        </span>
                      </td>
                      <td data-label={t(lang, "actionsCol")}>
                        {isPaid ? (
                          <button type="button" className="sc-btn" disabled>{t(lang, "empPaidBtn")}</button>
                        ) : (
                          <button
                            type="button"
                            className="sc-btn primary"
                            onClick={() => {
                              setErr(null);
                              setPayNote("");
                              setChosenAccountKey(payAccounts[0]?.id ?? "cash");
                              setPayModalRow(p);
                            }}
                          >
                            {t(lang, "empPayBtn")}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {payroll.length === 0 && (
                  <tr><td colSpan={8} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>
                )}
              </tbody>
              {payroll.length > 0 && (
                <tfoot>
                  <tr style={{ fontWeight: 700, background: "var(--surface2)" }}>
                    <td colSpan={3}>{t(lang, "empTotalsRowLabel")}</td>
                    <td>{formatMoney(paySummary.totalSalaryPaisa, lang)}</td>
                    <td>{formatMoney(paySummary.totalAdvancePaisa, lang)}</td>
                    <td>{formatMoney(paySummary.totalPayablePaisa, lang)}</td>
                    <td colSpan={2}>{t(lang, "empPayrollTotalDue")}: {formatMoney(paySummary.totalDuePaisa, lang)}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </TableBox>

          {payModalRow && (
            <div className="modal-backdrop">
              <div className="modal-card" style={{ width: "min(460px, 95vw)" }} onClick={(e) => e.stopPropagation()}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                  <h3 style={{ margin: 0 }}>{t(lang, "empPayModalTitle")}</h3>
                  <button type="button" className="sc-btn" onClick={() => setPayModalRow(null)} aria-label={t(lang, "cancel")}>×</button>
                </div>
                <form className="form" onSubmit={confirmPayrollPay}>
                  <div style={{ padding: 10, background: "var(--surface2)", borderRadius: 8, marginBottom: 8 }}>
                    <div><strong>{payModalRow.employeeName}</strong> (<code>{payModalRow.employeeCode}</code>)</div>
                    <div style={{ fontSize: 13, color: "var(--muted)" }}>
                      {t(lang, "empHomeBranchCol")}: {payModalRow.homeBranchName ?? "—"} · {t(lang, "empPayrollMonthLabel")}: {formatNum(month, lang)}
                    </div>
                    <div style={{ fontSize: 18, fontWeight: 800, color: "var(--green-600)", marginTop: 4 }}>
                      {t(lang, "empPayrollPayableCol")}: {formatMoney(payModalRow.payablePaisa, lang)}
                    </div>
                  </div>

                  <label>
                    {t(lang, "empPayFromAccountLabel")} *
                    <select required value={chosenAccountKey} onChange={(e) => setChosenAccountKey(e.target.value)}>
                      {payAccounts.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.label} — {formatMoney(a.balancePaisa, lang)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {t(lang, "noteLabel")}
                    <input value={payNote} onChange={(e) => setPayNote(e.target.value)} />
                  </label>

                  {err && <div className="error">{err}</div>}
                  <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 8 }}>
                    <button type="button" className="sc-btn" onClick={() => setPayModalRow(null)}>{t(lang, "cancel")}</button>
                    <button type="submit" className="sc-btn primary" disabled={payingBusy}>
                      {payingBusy ? t(lang, "saving") : t(lang, "empConfirmPayBtn")}
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}
        </>
      )}
    </Shell>
  );
}
