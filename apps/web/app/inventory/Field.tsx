"use client";
import { useState, type FormEvent } from "react";
import { INV } from "../../components/StockParts";
import { TableBox } from "../../components/TableBox";
import { Modal } from "../../components/ui";
import { api } from "../../lib/api";
import { formatNum } from "../../lib/format";
import { t, type DictKey, type Lang } from "../../lib/i18n";
import { useApi } from "../../lib/useApi";
import { FormEnd, useSave, type InvProps } from "./Stock";

interface Staff { id: string; name?: string; fullName?: string }
interface TjBox { id: string; boxCode: string; name: string; tjPorts: number; locationLabel: string | null; custodianName: string | null }
interface TjSplitter { id: string; tjBoxId: string; splitterRatio: string; label: string; usedPorts: number }
interface Device {
  id: string; deviceKind: string; serialNumber: string | null; macAddress: string | null; vendorModel: string | null;
  custodianName: string | null; clientName: string | null; locationLabel: string | null; condition: string; damagedReason: string | null;
}
const RATIOS = ["1:2", "1:4", "1:8", "1:16"];
const DEVICE_KINDS: Record<string, string> = { onu: "ONU", router: "Router", fiber_drum: "Fiber Drum", splitter: "Splitter", tj_box: "TJ Box", other: "Other" };

function Custodian({ lang }: { lang: Lang }) {
  const staff = useApi<{ items: Staff[] }>("/v1/merchant/employees");
  return (
    <label>{t(lang, "invCustodianLabel")}
      <select name="custodian"><option value="">—</option>{staff.data?.items.map((s) => <option key={s.id} value={s.id}>{s.fullName ?? s.name}</option>)}</select>
    </label>
  );
}
const read = (e: FormEvent<HTMLFormElement>) => {
  e.preventDefault();
  const f = new FormData(e.currentTarget);
  return (k: string) => String(f.get(k) ?? "").trim();
};

/** TJ boxes standing in the field, and the splitters inside them. */
export function Boxes({ lang, canManage, say }: InvProps) {
  const list = useApi<{ boxes: TjBox[]; splitters: TjSplitter[] }>(`${INV}/tj-boxes`);
  const [adding, setAdding] = useState(false);
  const [inBox, setInBox] = useState<TjBox | null>(null);
  const { busy, err, run } = useSave(lang);
  const close = () => (setAdding(false), setInBox(null));
  const save = (path: string, json: object) => run(async () => {
    await api(`${INV}/${path}`, { method: "POST", json });
    close();
    say(t(lang, "savedMsg"));
    list.reload();
  });
  return (
    <>
      {canManage && <div className="toolbar"><button type="button" className="sc-btn primary" onClick={() => setAdding(true)}>{t(lang, "invAddTjBoxBtn")}</button></div>}
      {list.error && <div className="error">{list.error}</div>}
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "invBoxCodeLabel")}</th><th>{t(lang, "nameCol")}</th><th>{t(lang, "invTjPortsLabel")}</th><th>{t(lang, "invIssueTargetLocation")}</th><th>{t(lang, "invCustodianLabel")}</th><th>{t(lang, "iv_k_splitter")}</th><th data-nosort>{t(lang, "actionsCol")}</th></tr></thead>
          <tbody>
            {list.data?.boxes.map((b) => {
              const inside = list.data!.splitters.filter((s) => s.tjBoxId === b.id);
              return (
                <tr key={b.id}>
                  <td><code>{b.boxCode}</code></td><td><strong>{b.name}</strong></td><td>{formatNum(b.tjPorts, lang)}</td><td>{b.locationLabel ?? "—"}</td><td>{b.custodianName ?? "—"}</td>
                  <td>{inside.map((s) => <div key={s.id}>{s.label}: {s.splitterRatio} <span className="hint">({t(lang, "invUsedPortsLabel")}: {formatNum(s.usedPorts, lang)})</span></div>)}{!inside.length && "—"}</td>
                  <td>{canManage ? <button type="button" className="sc-btn" onClick={() => setInBox(b)}>{t(lang, "invAddSplitterBtn")}</button> : "—"}</td>
                </tr>
              );
            })}
            {list.data && !list.data.boxes.length && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
      {adding && (
        <Modal title={t(lang, "invAddTjBoxBtn")} lang={lang} onClose={close}>
          <form className="form" onSubmit={(e) => {
            const g = read(e);
            void save("tj-boxes", { boxCode: g("code"), name: g("name"), tjPorts: Number(g("ports")), locationLabel: g("place") || undefined, custodianUserId: g("custodian") || null });
          }}>
            <div className="row">
              <label>{t(lang, "invBoxCodeLabel")}<input name="code" required placeholder="TJ-01" /></label>
              <label>{t(lang, "nameCol")}<input name="name" required /></label>
            </div>
            <div className="row">
              <label>{t(lang, "invTjPortsLabel")}<select name="ports" defaultValue="8">{[2, 4, 8, 10, 12].map((p) => <option key={p} value={p}>{formatNum(p, lang)}</option>)}</select></label>
              <label>{t(lang, "invIssueTargetLocation")}<input name="place" /></label>
            </div>
            <Custodian lang={lang} />
            <FormEnd lang={lang} busy={busy} err={err} onClose={close} />
          </form>
        </Modal>
      )}
      {inBox && (
        <Modal title={`${inBox.boxCode}: ${t(lang, "invAddSplitterBtn")}`} lang={lang} onClose={close}>
          <form className="form" onSubmit={(e) => {
            const g = read(e);
            void save(`tj-boxes/${inBox.id}/splitters`, { splitterRatio: g("ratio"), label: g("label"), usedPorts: Number(g("used") || 0) });
          }}>
            <label>{t(lang, "nameCol")}<input name="label" required defaultValue={`SP-${(list.data?.splitters.filter((s) => s.tjBoxId === inBox.id).length ?? 0) + 1}`} /></label>
            <div className="row">
              <label>{t(lang, "invSplitterRatioLabel")}<select name="ratio" defaultValue="1:8">{RATIOS.map((r) => <option key={r}>{r}</option>)}</select></label>
              <label>{t(lang, "invUsedPortsLabel")}<input name="used" type="number" min={0} max={16} defaultValue={0} /></label>
            </div>
            <FormEnd lang={lang} busy={busy} err={err} onClose={close} />
          </form>
        </Modal>
      )}
    </>
  );
}

/** Single devices known by serial number or MAC. */
export function Devices({ lang, canManage, say, damaged }: InvProps & { damaged: boolean }) {
  const list = useApi<{ items: Device[] }>(`${INV}/devices`);
  const [adding, setAdding] = useState(false);
  const [broken, setBroken] = useState<Device | null>(null);
  const { busy, err, run } = useSave(lang);
  const close = () => (setAdding(false), setBroken(null));
  const save = (path: string, method: "POST" | "PATCH", json: object) => run(async () => {
    await api(`${INV}/${path}`, { method, json });
    close();
    say(t(lang, "savedMsg"));
    list.reload();
  });
  const bad = (d: Device) => d.condition === "damaged" || d.condition === "scrapped";
  const shown = (list.data?.items ?? []).filter((d) => !damaged || bad(d));
  return (
    <>
      {canManage && !damaged && <div className="toolbar"><button type="button" className="sc-btn primary" onClick={() => setAdding(true)}>{t(lang, "invRegisterDeviceBtn")}</button></div>}
      {list.error && <div className="error">{list.error}</div>}
      {err && !adding && !broken && <div className="error" style={{ marginBottom: 12 }}>{err}</div>}
      <TableBox>
        <table>
          <thead><tr><th>{t(lang, "typeCol")}</th><th>{t(lang, "invSerialLabel")}</th><th>MAC</th><th>{t(lang, "invVendorModelLabel")}</th><th>{t(lang, "invCustodianLabel")}</th><th>{t(lang, "invConditionLabel")}</th><th data-nosort>{t(lang, "actionsCol")}</th></tr></thead>
          <tbody>
            {shown.map((d) => (
              <tr key={d.id}>
                <td>{DEVICE_KINDS[d.deviceKind] ?? d.deviceKind}</td>
                <td><code>{d.serialNumber ?? "—"}</code></td>
                <td><code>{d.macAddress ?? "—"}</code></td>
                <td>{d.vendorModel ?? "—"}</td>
                <td>{d.custodianName ?? d.clientName ?? d.locationLabel ?? "—"}</td>
                <td>
                  <span className={`pill ${bad(d) ? "red" : d.condition === "issued" ? "amber" : "green"}`}>{t(lang, `as_${d.condition}` as DictKey)}</span>
                  {d.damagedReason && <div className="hint">{d.damagedReason}</div>}
                </td>
                <td>
                  {canManage ? (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {!bad(d) && <button type="button" className="sc-btn danger" onClick={() => setBroken(d)}>{t(lang, "invMarkDamagedBtn")}</button>}
                      {bad(d) && <button type="button" className="sc-btn" disabled={busy} onClick={() => void save(`devices/${d.id}`, "PATCH", { condition: "good" })}>{t(lang, "invRestoreGoodBtn")}</button>}
                      {d.condition === "damaged" && <button type="button" className="sc-btn danger" disabled={busy} onClick={() => void save(`devices/${d.id}`, "PATCH", { condition: "scrapped" })}>{t(lang, "invScrapBtn")}</button>}
                    </div>
                  ) : "—"}
                </td>
              </tr>
            ))}
            {list.data && !shown.length && <tr><td colSpan={7} style={{ color: "var(--muted)" }}>{t(lang, "noData")}</td></tr>}
          </tbody>
        </table>
      </TableBox>
      {adding && (
        <Modal title={t(lang, "invRegisterDeviceBtn")} lang={lang} onClose={close}>
          <form className="form" onSubmit={(e) => {
            const g = read(e);
            void save("devices", "POST", {
              deviceKind: g("kind"), serialNumber: g("serial") || undefined, macAddress: g("mac") || undefined, vendorModel: g("model") || undefined,
              custodianUserId: g("custodian") || null, locationLabel: g("place") || undefined, condition: g("condition"),
            });
          }}>
            <div className="row">
              <label>{t(lang, "typeCol")}<select name="kind">{Object.entries(DEVICE_KINDS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
              <label>{t(lang, "invVendorModelLabel")}<input name="model" /></label>
            </div>
            <div className="row">
              <label>{t(lang, "invSerialLabel")}<input name="serial" /></label>
              <label>MAC<input name="mac" placeholder="AA:BB:CC:11:22:33" /></label>
            </div>
            <div className="row">
              <Custodian lang={lang} />
              <label>{t(lang, "invConditionLabel")}<select name="condition" defaultValue="good">{["new", "good", "issued", "damaged"].map((k) => <option key={k} value={k}>{t(lang, `as_${k}` as DictKey)}</option>)}</select></label>
            </div>
            <label>{t(lang, "invIssueTargetLocation")}<input name="place" /></label>
            <FormEnd lang={lang} busy={busy} err={err} onClose={close} />
          </form>
        </Modal>
      )}
      {broken && (
        <Modal title={t(lang, "invMarkDamagedBtn")} lang={lang} onClose={close}>
          <form className="form" onSubmit={(e) => {
            const g = read(e);
            void save(`devices/${broken.id}`, "PATCH", { condition: "damaged", damagedReason: g("reason") });
          }}>
            <label>{t(lang, "iv_damageAsk")}<input name="reason" required maxLength={200} /></label>
            <FormEnd lang={lang} busy={busy} err={err} onClose={close} />
          </form>
        </Modal>
      )}
    </>
  );
}
