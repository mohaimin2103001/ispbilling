import type { RawOnuReading } from "./network.js";
import { formatMac, SnmpSession, valueInt, valueMac, valueText, type SnmpSessionOptions, type SnmpValue } from "./snmp-client.js";

/**
 * Read-only ONU drivers for the EPON OLTs common in Bangladesh:
 * VSOL (two firmware families), BDCOM, Corelink and C-DATA.
 *
 * Each driver walks whole table columns, so a sync costs a few dozen packets rather than
 * one round trip per ONU per value. Values the OLT does not give stay null ("—" on screen).
 */

export const OLT_DRIVERS = ["vsol_epon_type1", "vsol_epon_type2", "bdcom_epon", "corelink_epon", "cdata_epon"] as const;
export type OltDriverKey = (typeof OLT_DRIVERS)[number];

export const OLT_DRIVER_BRAND: Record<OltDriverKey, string> = {
  vsol_epon_type1: "VSOL EPON",
  vsol_epon_type2: "VSOL EPON",
  bdcom_epon: "BDCOM EPON",
  corelink_epon: "Corelink EPON",
  cdata_epon: "C-Data EPON",
};

export class OltReadError extends Error {
  constructor(readonly reasonKey: "onu_table_empty" | "onu_status_missing" | "unsupported_model", message: string) {
    super(message);
    this.name = "OltReadError";
  }
}

export interface OltReadResult {
  driver: OltDriverKey;
  brand: string;
  ponType: "epon";
  onus: RawOnuReading[];
  /** optional columns this OLT did not answer */
  missing: string[];
}

type Rows = Map<string, SnmpValue>;

const V = "1.3.6.1.4.1.37950.1.1.5.12";
const VSOL_COMMON = {
  vendor: `${V}.2.1.2.1.3`,
  temp: `${V}.2.1.8.1.3`,
  volt: `${V}.2.1.8.1.4`,
  tx: `${V}.2.1.8.1.6`,
  rx: `${V}.2.1.8.1.7`,
};
const VSOL1 = {
  ...VSOL_COMMON,
  mac: `${V}.2.1.2.1.5`,
  distance: `${V}.1.29.1.17`,
  reason: `${V}.1.25.1.15`,
  cpe: "1.3.6.1.4.1.37950.1.1.5.10.3.8.1.4",
};
const VSOL2 = {
  ...VSOL_COMMON,
  mac: `${V}.1.29.1.5`,
  distance: `${V}.1.29.1.12`,
  fdb: "1.3.6.1.2.1.17.4.3.1.2",
  ifName: "1.3.6.1.2.1.31.1.1.1.1",
};

const B = "1.3.6.1.4.1.3320.101";
const BDCOM = {
  ifDescr: "1.3.6.1.2.1.2.2.1.2",
  ifOper: "1.3.6.1.2.1.2.2.1.8",
  bridgeIf: "1.3.6.1.2.1.17.1.4.1.2",
  fdb: "1.3.6.1.2.1.17.7.1.2.2.1.2",
  vendor: `${B}.10.1.1.1`,
  mac: `${B}.10.1.1.3`,
  auth: `${B}.10.1.1.26`,
  distance: `${B}.10.1.1.27`,
  temp: `${B}.10.5.1.2`,
  volt: `${B}.10.5.1.3`,
  rx: `${B}.10.5.1.5`,
  tx: `${B}.10.5.1.6`,
  bindDistance: `${B}.11.1.1.7`,
  reason: `${B}.11.1.1.11`,
};
/** Wording comes from the OLT itself, so it is shown as is. */
const BDCOM_REASON: Record<number, string> = {
  2: "normal", 3: "mpcp-down", 4: "oam-down", 5: "firmware-download", 6: "illegal-mac", 7: "llid-admin-down",
};

const C = "1.3.6.1.4.1.25355.3.2.6";
const CORELINK = {
  cpe: `${C}.16.1.1.5`,
  mac: `${C}.3.2.1.11`,
  status: `${C}.3.2.1.39`,
  distance: `${C}.3.2.1.43`,
  reason: `${C}.3.2.1.46`,
  tx: `${C}.14.2.1.4`,
  volt: `${C}.14.2.1.5`,
  temp: `${C}.14.2.1.7`,
  rx: `${C}.14.2.1.8`,
};

const D = "1.3.6.1.4.1.17409.2.3.4";
const CDATA = {
  ifDescr: "1.3.6.1.2.1.2.2.1.2",
  cpe: "1.3.6.1.4.1.34592.1.3.100.12.2.1.1.3",
  mac: `${D}.1.1.7`,
  status: `${D}.1.1.8`,
  distance: `${D}.1.1.15`,
  vendor: `${D}.1.1.25`,
  rx: `${D}.2.1.4`,
  tx: `${D}.2.1.5`,
  volt: `${D}.2.1.7`,
  reason: "1.3.6.1.4.1.34592.1.3.100.12.3.1.1.7",
};

/* ───────── Value rules ───────── */

const validDbm = (n: number | null): number | null =>
  n === null || !Number.isFinite(n) || n === 0 || n <= -45 || n >= 10 ? null : Math.round(n * 100) / 100;

/** First number in a text such as "-21.55", "0.01 mW (-21.55 dBm)" or "45.2 C". */
function firstNumber(text: string): number | null {
  const m = /-?\d+(?:\.\d+)?/.exec(text);
  return m ? Number(m[0]) : null;
}

/** Power given as text, or as a whole number in units of 1, 0.1 or 0.01 dBm. */
export function parseDbm(v: SnmpValue | undefined): number | null {
  const text = valueText(v);
  if (!text) return null;
  const tagged = /(-?\d+(?:\.\d+)?)\s*dbm/i.exec(text);
  if (tagged) return validDbm(Number(tagged[1]));
  const n = firstNumber(text);
  if (n === null) return null;
  if (!Number.isInteger(n) || /\d\.\d/.test(text)) return validDbm(n);
  for (const scale of [1, 10, 100]) {
    const got = validDbm(n / scale);
    if (got !== null) return got;
  }
  return null;
}

/** An ONU runs on 3.3 V, so only one power of ten can be the right scale. */
export function parseVoltage(v: SnmpValue | undefined): number | null {
  const n = firstNumber(valueText(v));
  if (n === null) return null;
  for (const scale of [1, 10, 100, 1000, 10_000, 100_000]) {
    const got = n / scale;
    if (got >= 2 && got <= 6) return Math.round(got * 100) / 100;
  }
  return null;
}

function parseTemperature(v: SnmpValue | undefined): number | null {
  let n = firstNumber(valueText(v));
  if (n === null || n === 0) return null;
  if (Math.abs(n) > 200) n /= 256; // raw optics register, 1/256 °C
  return n > -45 && n < 130 ? Math.round(n * 10) / 10 : null;
}

function parseDistance(v: SnmpValue | undefined): number | null {
  const n = firstNumber(valueText(v));
  return n !== null && n > 0 && n < 200_000 ? Math.round(n) : null;
}

function cleanVendor(v: SnmpValue | undefined): string | null {
  const text = valueText(v);
  if (!text || /^0x0+$/i.test(text) || !/^[\x20-\x7e]+$/.test(text)) return null;
  return text.slice(0, 40);
}

/** "EPON0/3:12", "PON 3 / ONU 12", "epon0/3:12.1" → where the ONU sits. */
export function parseOnuName(name: string): { ponPort: string; onuIndex: number } | null {
  const slot = /pon\s*(\d+)\/(\d+)\s*:\s*(\d+)/i.exec(name);
  if (slot) return { ponPort: `${slot[1]}/${slot[2]}`, onuIndex: Number(slot[3]) };
  const plain = /pon[\s\-_/]*(\d+)\s*\/?[\s\-_]*onu[\s\-_/]*(\d+)/i.exec(name);
  return plain ? { ponPort: `0/${plain[1]}`, onuIndex: Number(plain[2]) } : null;
}

/** The last six arcs of a table index are a MAC address. */
function macFromArcs(arcs: string[]): string | null {
  if (arcs.length < 6) return null;
  const n = arcs.slice(-6).map(Number);
  if (n.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return null;
  return formatMac(n.map((x) => x.toString(16).padStart(2, "0")).join(""));
}

/* ───────── Shared reading ───────── */

/** Walk several columns, three at a time: OLT management CPUs are slow. */
async function readColumns<K extends string>(
  s: SnmpSession,
  cols: Record<K, string>,
  required: NoInfer<K>[],
  missing: string[],
): Promise<Record<K, Rows>> {
  const keys = Object.keys(cols) as K[];
  const out = {} as Record<K, Rows>;
  let next = 0;
  const worker = async () => {
    while (next < keys.length) {
      const key = keys[next++]!;
      try {
        out[key] = await s.walk(cols[key]);
      } catch (e) {
        if (required.includes(key)) throw e;
        out[key] = new Map();
      }
      if (out[key].size === 0) missing.push(key);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return out;
}

class CpeMap {
  private readonly map = new Map<string, Set<string>>();
  add(key: string, mac: string | null) {
    if (!mac) return;
    const set = this.map.get(key) ?? new Set<string>();
    if (set.size < 64) set.add(mac);
    this.map.set(key, set);
  }
  has(key: string) {
    return this.map.has(key);
  }
  /** Customer devices behind the ONU, without the ONU's own address. */
  get(key: string, onuMac: string | null): string[] {
    return [...(this.map.get(key) ?? [])].filter((m) => m !== onuMac);
  }
  get size() {
    return this.map.size;
  }
}

function requireOnus(size: number, driver: OltDriverKey) {
  if (size === 0) {
    throw new OltReadError("onu_table_empty", `${OLT_DRIVER_BRAND[driver]}: the OLT answered, but it has no ONU table for the type "${driver}"`);
  }
}

/** With no status source at all, every ONU would look dead and raise false fibre-cut alarms. */
function requireStatusSource(ok: boolean, driver: OltDriverKey) {
  if (!ok) {
    throw new OltReadError("onu_status_missing", `${OLT_DRIVER_BRAND[driver]}: ONUs were listed, but the OLT gave no optical power or status for any of them`);
  }
}

const onuKey = (ponPort: string, onuIndex: number) => `${ponPort}|${onuIndex}`;

/* ───────── VSOL ───────── */

function vsolPlace(index: string) {
  const arcs = index.split(".");
  const onu = Number(arcs[arcs.length - 1]);
  const pon = Number(arcs[arcs.length - 2]);
  return Number.isInteger(onu) && Number.isInteger(pon) ? { ponPort: `0/${pon}`, onuIndex: onu } : null;
}

/** VSOL has no plain up/down column here: light received, or customer traffic, means the ONU is up. */
function vsolReadings(t: Record<string, Rows>, cpe: CpeMap): RawOnuReading[] {
  const onus: RawOnuReading[] = [];
  for (const [index, macValue] of t["mac"]!) {
    const at = vsolPlace(index);
    if (!at) continue;
    const key = onuKey(at.ponPort, at.onuIndex);
    const macAddress = valueMac(macValue);
    const rx = parseDbm(t["rx"]!.get(index));
    const online = rx !== null || cpe.has(key);
    const reason = /\b[01]\b/.exec(valueText(t["reason"]?.get(index)))?.[0];
    onus.push({
      ...at,
      macAddress,
      vendorName: cleanVendor(t["vendor"]!.get(index)),
      status: online ? "online" : reason === "0" ? "los" : reason === "1" ? "dying_gasp" : "offline",
      rxPowerDbm: rx,
      txPowerDbm: parseDbm(t["tx"]!.get(index)),
      distanceMeters: parseDistance(t["distance"]!.get(index)),
      temperatureC: parseTemperature(t["temp"]!.get(index)),
      voltageV: parseVoltage(t["volt"]!.get(index)),
      cpeMacs: cpe.get(key, macAddress),
    });
  }
  return onus;
}

async function readVsol1(s: SnmpSession, missing: string[]) {
  const t = await readColumns(s, VSOL1, ["mac", "rx"], missing);
  requireOnus(t.mac.size, "vsol_epon_type1");
  const cpe = new CpeMap();
  for (const [index, value] of t.cpe) {
    const at = parseOnuName(valueText(value));
    if (at) cpe.add(onuKey(at.ponPort, at.onuIndex), macFromArcs(index.split(".")));
  }
  requireStatusSource(t.rx.size > 0 || t.reason.size > 0 || cpe.size > 0, "vsol_epon_type1");
  return vsolReadings(t, cpe);
}

async function readVsol2(s: SnmpSession, missing: string[]) {
  const t = await readColumns(s, VSOL2, ["mac", "rx"], missing);
  requireOnus(t.mac.size, "vsol_epon_type2");
  const cpe = new CpeMap();
  for (const [index, port] of t.fdb) {
    const at = parseOnuName(valueText(t.ifName.get(valueText(port))));
    if (at) cpe.add(onuKey(at.ponPort, at.onuIndex), macFromArcs(index.split(".")));
  }
  requireStatusSource(t.rx.size > 0 || cpe.size > 0, "vsol_epon_type2");
  return vsolReadings(t, cpe);
}

/* ───────── BDCOM ───────── */

async function readBdcom(s: SnmpSession, missing: string[]) {
  const t = await readColumns(s, BDCOM, ["ifDescr", "ifOper"], missing);
  const places = new Map<string, { ponPort: string; onuIndex: number; ponName: string }>();
  const indexOfName = new Map<string, string>();
  for (const [ifIndex, value] of t.ifDescr) {
    const name = valueText(value);
    indexOfName.set(name.toLowerCase(), ifIndex);
    const at = parseOnuName(name);
    if (at) places.set(ifIndex, { ...at, ponName: name.split(":")[0]!.trim().toLowerCase() });
  }
  requireOnus(places.size, "bdcom_epon");
  requireStatusSource(t.ifOper.size > 0, "bdcom_epon");

  const cpe = new CpeMap();
  const vlans = new Map<string, Record<string, number>>();
  for (const [index, value] of t.fdb) {
    const arcs = index.split(".");
    const port = valueText(value);
    const ifIndex = valueText(t.bridgeIf.get(port)) || port;
    if (arcs.length < 7 || !places.has(ifIndex)) continue;
    const device = macFromArcs(arcs);
    if (!device) continue;
    cpe.add(ifIndex, device);
    vlans.set(ifIndex, { [device]: Number(arcs[arcs.length - 7]), ...vlans.get(ifIndex) });
  }

  const tenth = (v: SnmpValue | undefined) => {
    const n = valueInt(v);
    return n === null ? null : validDbm(n / 10);
  };
  const onus: RawOnuReading[] = [];
  for (const [ifIndex, at] of places) {
    const macAddress = valueMac(t.mac.get(ifIndex));
    const rx = tenth(t.rx.get(ifIndex));
    const oper = valueInt(t.ifOper.get(ifIndex));
    const online = oper === 1 || (oper !== 2 && rx !== null);
    const bindIndex = `${indexOfName.get(at.ponName) ?? "-"}.${at.onuIndex}`;
    const reason = valueInt(t.reason.get(bindIndex));
    const cpeMacs = cpe.get(ifIndex, macAddress);
    const cpeVlans = vlans.get(ifIndex) ?? {};
    const unauthorised = !online && valueInt(t.auth.get(ifIndex)) === 2;
    onus.push({
      ponPort: at.ponPort,
      onuIndex: at.onuIndex,
      macAddress,
      vendorName: cleanVendor(t.vendor.get(ifIndex)),
      vlan: cpeVlans[cpeMacs[0] ?? ""] ?? Object.values(cpeVlans)[0] ?? null,
      cpeVlans,
      status: online ? "online" : reason === 8 ? "los" : reason === 9 ? "dying_gasp" : "offline",
      offlineReason: online ? null : unauthorised ? "unauthorised" : (reason !== null && BDCOM_REASON[reason]) || null,
      rxPowerDbm: online ? rx : null,
      txPowerDbm: online ? tenth(t.tx.get(ifIndex)) : null,
      distanceMeters: parseDistance(t.distance.get(ifIndex)) ?? parseDistance(t.bindDistance.get(bindIndex)),
      temperatureC: (() => {
        const n = valueInt(t.temp.get(ifIndex));
        return n && n > 0 ? Math.round((n / 256) * 10) / 10 : null;
      })(),
      voltageV: parseVoltage(t.volt.get(ifIndex)),
      cpeMacs,
    });
  }
  return onus;
}

/* ───────── Corelink ───────── */

async function readCorelink(s: SnmpSession, missing: string[]) {
  const t = await readColumns(s, CORELINK, ["mac", "status"], missing);
  requireOnus(Math.max(t.mac.size, t.status.size), "corelink_epon");
  requireStatusSource(t.status.size > 0, "corelink_epon");

  const cpe = new CpeMap();
  for (const [index, value] of t.cpe) {
    // index: …pon.onu.entry (single-PON models leave the PON out)
    const arcs = index.split(".").map(Number);
    if (arcs.length < 2) continue;
    const pon = arcs.length >= 3 ? arcs[arcs.length - 3]! : 1;
    cpe.add(onuKey(`0/${pon}`, arcs[arcs.length - 2]!), valueMac(value));
  }

  const onus: RawOnuReading[] = [];
  for (const index of new Set([...t.status.keys(), ...t.mac.keys()])) {
    const at = vsolPlace(index); // both end in pon.onu
    if (!at) continue;
    const key = onuKey(at.ponPort, at.onuIndex);
    const macAddress = valueMac(t.mac.get(index));
    const state = valueInt(t.status.get(index));
    const online = state === 1;
    const reason = valueText(t.reason.get(index));
    onus.push({
      ...at,
      macAddress,
      status: online ? "online" : state === 3 ? "dying_gasp" : "offline",
      // A bare number means nothing to a reader, so only words are kept.
      offlineReason: !online && /[a-z]/i.test(reason) ? reason.slice(0, 80) : null,
      rxPowerDbm: online ? parseDbm(t.rx.get(index)) : null,
      txPowerDbm: online ? parseDbm(t.tx.get(index)) : null,
      distanceMeters: parseDistance(t.distance.get(index)),
      temperatureC: parseTemperature(t.temp.get(index)),
      voltageV: parseVoltage(t.volt.get(index)),
      cpeMacs: cpe.get(key, macAddress),
    });
  }
  return onus;
}

/* ───────── C-DATA ───────── */

/** Interface index = …, PON + 6, ONU (one byte each). */
export function cdataPlace(ifIndex: number): { ponPort: string; onuIndex: number } | null {
  const onu = ifIndex % 256;
  const pon = (Math.floor(ifIndex / 256) % 256) - 6;
  return pon >= 0 && onu > 0 ? { ponPort: `0/${pon}`, onuIndex: onu } : null;
}

async function readCdata(s: SnmpSession, missing: string[]) {
  const t = await readColumns(s, CDATA, ["mac", "status"], missing);
  // The optical and reason tables add ".0.0" after the interface index.
  const byIf = (rows: Rows) => {
    const out: Rows = new Map();
    for (const [index, v] of rows) {
      const first = index.split(".")[0]!;
      if (!out.has(first)) out.set(first, v);
    }
    return out;
  };
  const mac = byIf(t.mac);
  const status = byIf(t.status);
  const [rx, tx, volt, distance, vendor, reason] = [t.rx, t.tx, t.volt, t.distance, t.vendor, t.reason].map(byIf) as [Rows, Rows, Rows, Rows, Rows, Rows];
  requireOnus(Math.max(mac.size, status.size), "cdata_epon");
  requireStatusSource(status.size > 0, "cdata_epon");

  const cpe = new CpeMap();
  for (const [index, value] of t.cpe) {
    // index: six MAC bytes, then the logical link id
    const arcs = index.split(".");
    if (arcs.length === 7) cpe.add(valueText(value), macFromArcs(arcs.slice(0, 6)));
  }
  const hundredth = (v: SnmpValue | undefined) => {
    let n = valueInt(v);
    if (n === null) return null;
    if (n > 32_767) n -= 65_536; // signed 16-bit sent as unsigned
    return validDbm(n / 100);
  };

  const onus: RawOnuReading[] = [];
  for (const ifIndex of new Set([...status.keys(), ...mac.keys()])) {
    const at = parseOnuName(valueText(t.ifDescr.get(ifIndex))) ?? cdataPlace(Number(ifIndex));
    if (!at) continue;
    const macAddress = valueMac(mac.get(ifIndex));
    const online = valueInt(status.get(ifIndex)) === 1;
    const why = valueText(reason.get(ifIndex));
    onus.push({
      ...at,
      macAddress,
      vendorName: cleanVendor(vendor.get(ifIndex)),
      status: online ? "online" : /power|gasp/i.test(why) ? "dying_gasp" : /wire|los|fib/i.test(why) ? "los" : "offline",
      offlineReason: !online && /[a-z]/i.test(why) ? why.slice(0, 80) : null,
      rxPowerDbm: online ? hundredth(rx.get(ifIndex)) : null,
      txPowerDbm: online ? hundredth(tx.get(ifIndex)) : null,
      distanceMeters: parseDistance(distance.get(ifIndex)),
      voltageV: parseVoltage(volt.get(ifIndex)),
      cpeMacs: cpe.get(ifIndex, macAddress),
    });
  }
  return onus;
}

const READERS: Record<OltDriverKey, (s: SnmpSession, missing: string[]) => Promise<RawOnuReading[]>> = {
  vsol_epon_type1: readVsol1,
  vsol_epon_type2: readVsol2,
  bdcom_epon: readBdcom,
  corelink_epon: readCorelink,
  cdata_epon: readCdata,
};

/* ───────── Detection ───────── */

const MARKER: [OltDriverKey, string][] = [
  ["bdcom_epon", BDCOM.mac],
  ["corelink_epon", CORELINK.mac],
  ["cdata_epon", CDATA.mac],
];

async function hasRows(s: SnmpSession, oid: string) {
  return (await s.walk(oid, 1).catch(() => new Map())).size > 0;
}

async function detectVsolFamily(s: SnmpSession): Promise<OltDriverKey | null> {
  if ((await hasRows(s, VSOL1.cpe)) || (await hasRows(s, VSOL1.reason))) return "vsol_epon_type1";
  if (await hasRows(s, VSOL2.mac)) return "vsol_epon_type2";
  return (await hasRows(s, VSOL1.mac)) ? "vsol_epon_type1" : null;
}

/** Choose a driver from the vendor id, the description, or (for rebadged OLTs) from which tables answer. */
export async function detectOltDriver(
  s: SnmpSession,
  info: { sysObjectId?: string | null; sysDescr?: string | null },
): Promise<OltDriverKey | null> {
  const enterprise = /^\.?1\.3\.6\.1\.4\.1\.(\d+)/.exec(info.sysObjectId ?? "")?.[1];
  const descr = (info.sysDescr ?? "").toLowerCase();
  if (/\bgpon\b/.test(descr) && !/epon/.test(descr)) return null;
  if (enterprise === "3320" || descr.includes("bdcom")) return (await hasRows(s, BDCOM.mac)) ? "bdcom_epon" : null;
  if (enterprise === "25355" || descr.includes("corelink")) return "corelink_epon";
  if (enterprise === "37950" || /v-?sol/.test(descr)) return detectVsolFamily(s);
  if (enterprise === "17409" || enterprise === "34592" || /c-?data/.test(descr)) return (await hasRows(s, CDATA.mac)) ? "cdata_epon" : null;
  const vsol = await detectVsolFamily(s);
  if (vsol) return vsol;
  for (const [key, oid] of MARKER) if (await hasRows(s, oid)) return key;
  return null;
}

/** Read every ONU of one OLT. Throws when the OLT cannot be read; it never returns a half-empty list as a success. */
export async function readOltOnus(
  opts: SnmpSessionOptions & { driver?: OltDriverKey | null; sysObjectId?: string | null; sysDescr?: string | null },
): Promise<OltReadResult> {
  const s = new SnmpSession(opts);
  try {
    const driver = opts.driver ?? (await detectOltDriver(s, opts));
    if (!driver) {
      throw new OltReadError("unsupported_model", "This OLT answers, but its ONU table is not one of the supported types (VSOL, BDCOM, Corelink, C-DATA EPON)");
    }
    const missing: string[] = [];
    const onus = await READERS[driver](s, missing);
    const seen = new Set<string>();
    const unique = onus.filter((o) => {
      const key = onuKey(o.ponPort, o.onuIndex);
      return seen.has(key) ? false : (seen.add(key), true);
    });
    unique.sort((a, b) => a.ponPort.localeCompare(b.ponPort, "en", { numeric: true }) || a.onuIndex - b.onuIndex);
    return { driver, brand: OLT_DRIVER_BRAND[driver], ponType: "epon", onus: unique, missing };
  } finally {
    s.close();
  }
}
