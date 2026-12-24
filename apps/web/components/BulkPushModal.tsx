"use client";
import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import { errText } from "../lib/errors";
import { formatNum } from "../lib/format";
import { t, tf, type DictKey } from "../lib/i18n";
import { useAppShell } from "./Shell";
import { TableBox, useTableRows } from "./TableBox";
import { Modal } from "./ui";

type Change = "password" | "profile" | "comment" | "turn_on" | "turn_off";
interface PushRow {
  id: string;
  code: string;
  name: string;
  login: string;
  packageName: string;
  profile: string;
  onThisRouter: boolean;
  action: "create" | "update" | "same";
  changes: Change[];
  blocked: string | null;
  comment: string;
  currentComment: string | null;
}

export interface BulkPushReport {
  routerName: string;
  created: number;
  updated: number;
  pushed: number;
  skipped: number;
  failed: number;
  blockedPackages: string[];
  skippedRows: { pppoeUsername: string; profile: string; reason: string }[];
  failedRows: { pppoeUsername: string; reason: string }[];
  errors?: { pppoeUsername: string; reasonKey: string }[];
}

const CHANGES: Change[] = ["password", "profile", "comment", "turn_on", "turn_off"];

/**
 * Asks which users to push, shows exactly what will change on the router, and pushes only after a clear yes.
 * `clientIds` starts with those users ticked (Unknown Client tab); without it nobody is ticked.
 */
export function BulkPushModal({ routers, routerId, clientIds, onClose, onDone }: {
  routers: { id: string; name: string; host: string }[];
  routerId: string;
  clientIds?: string[];
  onClose: () => void;
  onDone: (report: BulkPushReport) => void;
}) {
  const { lang } = useAppShell();
  const [rid, setRid] = useState(routerId);
  const [rows, setRows] = useState<PushRow[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [q, setQ] = useState("");
  const [onlyDiff, setOnlyDiff] = useState(false);
  const [checking, setChecking] = useState(false);
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [tries, setTries] = useState(0);
  const n = (v: number) => formatNum(v, lang);
  const routerName = routers.find((r) => r.id === rid)?.name ?? "MikroTik";

  useEffect(() => {
    if (!rid) return;
    let live = true;
    setRows(null);
    setErr(null);
    api<{ items: PushRow[] }>(`/v1/merchant/routers/${rid}/push-preview`, { method: "POST", json: clientIds ? { clientIds } : {} })
      .then((r) => {
        if (!live) return;
        setRows(r.items);
        setPicked(new Set(clientIds ? r.items.filter((x) => !x.blocked).map((x) => x.id) : []));
      })
      .catch((e: unknown) => live && setErr(e));
    return () => {
      live = false;
    };
  }, [rid, clientIds, tries]);

  const found = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (rows ?? []).filter((r) =>
      (!onlyDiff || r.action !== "same") &&
      (!needle || [r.code, r.name, r.login, r.packageName].some((x) => x.toLowerCase().includes(needle))));
  }, [rows, q, onlyDiff]);
  const chosen = useMemo(() => (rows ?? []).filter((r) => picked.has(r.id)), [rows, picked]);
  const canPick = found.filter((r) => !r.blocked);

  const table = useTableRows(checking ? chosen : found, {
    code: (r) => r.code, name: (r) => r.name, login: (r) => r.login, package: (r) => r.packageName,
    change: (r) => (r.blocked ? "3" : r.action === "create" ? "0" : r.action === "update" ? "1" : "2"), comment: (r) => r.comment,
  });

  const tick = (ids: string[], on: boolean) => setPicked((prev) => {
    const next = new Set(prev);
    for (const id of ids) on ? next.add(id) : next.delete(id);
    return next;
  });
  const step = (toCheck: boolean) => {
    setChecking(toCheck);
    setSure(false);
    table.setPage(1);
  };

  const push = async () => {
    setBusy(true);
    setErr(null);
    try {
      const res = await api<Omit<BulkPushReport, "routerName">>(`/v1/merchant/routers/${rid}/bulk-push`, {
        method: "POST",
        json: { clientIds: chosen.map((r) => r.id) },
      });
      onDone({ routerName, ...res });
    } catch (e) {
      setErr(e);
      setBusy(false);
    }
  };

  const what = (r: PushRow) =>
    r.blocked ? <span className="pill red">{t(lang, `bp_${r.blocked}` as DictKey)}</span>
      : r.action === "create" ? <span className="pill green">{t(lang, "bp_create")}</span>
      : r.action === "same" ? <span className="pill gray">{t(lang, "bp_same")}</span>
      : (
        <span style={{ display: "inline-flex", gap: 4, flexWrap: "wrap" }}>
          {r.changes.map((c) => <span key={c} className={`pill ${c === "turn_off" ? "red" : "amber"}`}>{t(lang, `bp_ch_${c}` as DictKey)}</span>)}
        </span>
      );
  const count = (f: (r: PushRow) => boolean) => chosen.filter(f).length;
  const facts: [DictKey, number, boolean?][] = [
    ["bp_create", count((r) => r.action === "create")],
    ["bp_update", count((r) => r.action === "update")],
    ["bp_same", count((r) => r.action === "same")],
    ...CHANGES.map((c): [DictKey, number, boolean?] => [`bp_n_${c}` as DictKey, count((r) => r.changes.includes(c)), c === "turn_off"]),
  ];

  return (
    <Modal wide lang={lang} title={`${t(lang, "bulkPushBtn")} — ${checking ? t(lang, "bp_step2") : t(lang, "bp_step1")}`} onClose={busy ? () => {} : onClose}>
      {!checking && (
        <>
          <p className="hint" style={{ marginTop: 0 }}>{t(lang, "bp_sub")}</p>
          <div className="toolbar">
            {clientIds ? (
              <select value={rid} onChange={(e) => setRid(e.target.value)} aria-label={t(lang, "selectRouterOpt")}>
                <option value="">{t(lang, "selectRouterOpt")}</option>
                {routers.map((r) => <option key={r.id} value={r.id}>{r.name} ({r.host})</option>)}
              </select>
            ) : <span className="pill blue">{routerName}</span>}
            <input type="search" value={q} onChange={(e) => (setQ(e.target.value), table.setPage(1))} placeholder={t(lang, "searchShortPlaceholder")} aria-label={t(lang, "searchShortPlaceholder")} />
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13 }}>
              <input type="checkbox" checked={onlyDiff} onChange={(e) => (setOnlyDiff(e.target.checked), table.setPage(1))} style={{ flex: "none", minWidth: 0 }} />
              {t(lang, "bp_onlyDiff")}
            </label>
          </div>
        </>
      )}
      {err !== null && (
        <div className="error" style={{ marginBottom: 12 }}>
          {errText(lang, err)}{" "}
          {!rows && <button type="button" className="sc-btn" onClick={() => setTries((x) => x + 1)}>{t(lang, "sc_retry")}</button>}
        </div>
      )}
      {rid && !rows && err === null && <p style={{ color: "var(--muted)" }} role="status">{t(lang, "bp_reading")}</p>}

      {checking && (
        <>
          <p style={{ marginTop: 0 }}><strong>{tf(lang, "bp_ask", { n: n(chosen.length), router: routerName })}</strong></p>
          <dl className="fact-grid" style={{ marginBottom: 14 }}>
            {facts.filter(([, v]) => v > 0).map(([key, v, bad]) => (
              <div key={key}><dt>{t(lang, key)}</dt><dd style={bad ? { color: "var(--red)" } : undefined}>{n(v)}</dd></div>
            ))}
          </dl>
        </>
      )}

      {rows && (
        <TableBox
          pager={table.pager}
          sort={table.sort}
          className="scroll-table"
          style={{ maxHeight: "44vh", overflow: "auto" }}
          left={checking ? undefined : (
            <>
              <span className={`pill ${picked.size ? "green" : "gray"}`}>{tf(lang, "sc_ticked", { n: n(picked.size) })}</span>
              <button type="button" className="sc-btn" disabled={canPick.length === 0} onClick={() => tick(canPick.map((r) => r.id), true)}>{tf(lang, "bp_all", { n: n(canPick.length) })}</button>
              {picked.size > 0 && <button type="button" className="sc-btn" onClick={() => setPicked(new Set())}>{t(lang, "clearBtn")}</button>}
            </>
          )}
        >
          <table>
            <thead>
              <tr>
                {!checking && (
                  <th>
                    <input
                      type="checkbox"
                      aria-label={t(lang, "sc_tickPage")}
                      disabled={!table.shown.some((r) => !r.blocked)}
                      checked={table.shown.some((r) => !r.blocked) && table.shown.every((r) => r.blocked || picked.has(r.id))}
                      onChange={(e) => tick(table.shown.filter((r) => !r.blocked).map((r) => r.id), e.target.checked)}
                    />
                  </th>
                )}
                <th data-key="code">{t(lang, "clientIdCol")}</th>
                <th data-key="name">{t(lang, "nameCol")}</th>
                <th data-key="login">{t(lang, "pppoeUsername")}</th>
                <th data-key="package">{t(lang, "packageCol")}</th>
                <th data-key="change">{t(lang, "bp_changeCol")}</th>
                <th data-key="comment">{t(lang, "bp_commentCol")}</th>
              </tr>
            </thead>
            <tbody>
              {table.shown.map((r) => (
                <tr key={r.id}>
                  {!checking && (
                    <td><input type="checkbox" aria-label={r.login} disabled={r.blocked !== null} checked={picked.has(r.id)} onChange={(e) => tick([r.id], e.target.checked)} /></td>
                  )}
                  <td><code>{r.code}</code></td>
                  <td><strong>{r.name}</strong></td>
                  <td>
                    <code>{r.login}</code>
                    {!r.onThisRouter && <div><span className="pill amber">{t(lang, "noMikrotikBadge")}</span></div>}
                  </td>
                  <td>{r.packageName}<div className="hint">{r.profile}</div></td>
                  <td>{what(r)}</td>
                  <td>
                    {r.comment}
                    {r.currentComment !== null && r.currentComment !== r.comment && (
                      <div className="hint">{t(lang, "bp_now")}: {r.currentComment || "—"}</div>
                    )}
                  </td>
                </tr>
              ))}
              {table.shown.length === 0 && <tr><td colSpan={checking ? 6 : 7} className="empty">{t(lang, "noData")}</td></tr>}
            </tbody>
          </table>
        </TableBox>
      )}

      {checking && (
        <label style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 14 }}>
          <input type="checkbox" checked={sure} disabled={busy} onChange={(e) => setSure(e.target.checked)} />
          {t(lang, "bp_sure")}
        </label>
      )}
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14, flexWrap: "wrap" }}>
        {checking ? (
          <>
            <button type="button" className="sc-btn" disabled={busy} onClick={() => step(false)}>{t(lang, "bp_back")}</button>
            <button type="button" className="sc-btn primary" disabled={!sure || busy || chosen.length === 0} onClick={() => void push()}>
              {busy ? t(lang, "pushingProgressMsg") : tf(lang, "bp_push", { n: n(chosen.length) })}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="sc-btn" onClick={onClose}>{t(lang, "cancel")}</button>
            <button type="button" className="sc-btn primary" disabled={chosen.length === 0} onClick={() => step(true)}>{tf(lang, "bp_check", { n: n(chosen.length) })}</button>
          </>
        )}
      </div>
    </Modal>
  );
}
