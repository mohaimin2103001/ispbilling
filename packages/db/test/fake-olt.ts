import dgram from "node:dgram";
import { compareOid, decodeMessage, encodeInteger, encodeMessage, encodeOidValue, PDU, tlv } from "../src/snmp-client.js";

export type FakeValue = number | string | Buffer | { oid: string };

export interface FakeOlt {
  port: number;
  table: Map<string, FakeValue>;
  options: { noBulk: boolean; silent: boolean; dropEvery: number; maxBulk: number; write: "yes" | "refuse" | "ignore"; /** rows under this OID are listed backwards, as BDCOM does with its MAC table */ unsorted: string };
  requests: number;
  /** every write that arrived, accepted or not */
  writes: { oid: string; value: number | null }[];
  stop: () => Promise<void>;
}

const encode = (v: FakeValue): Buffer =>
  typeof v === "number" ? encodeInteger(v)
    : typeof v === "string" ? tlv(0x04, Buffer.from(v, "utf8"))
      : Buffer.isBuffer(v) ? tlv(0x04, v)
        : encodeOidValue(v.oid);

/** A real UDP SNMP v2c responder on this computer, serving whatever is in `table`. */
export async function startFakeOlt(rows: Record<string, FakeValue>, community = "public"): Promise<FakeOlt> {
  const sock = dgram.createSocket("udp4");
  const olt: FakeOlt = {
    port: 0,
    table: new Map(Object.entries(rows)),
    options: { noBulk: false, silent: false, dropEvery: 0, maxBulk: 100, write: "ignore", unsorted: "" },
    requests: 0,
    writes: [],
    stop: () => new Promise((r) => sock.close(() => r())),
  };
  const END = Buffer.from([0x82, 0x00]);
  const MISSING = Buffer.from([0x81, 0x00]);
  sock.on("message", (msg, from) => {
    const m = decodeMessage(msg);
    olt.requests++;
    if (olt.options.silent || m.community !== community) return;
    if (olt.options.dropEvery && olt.requests % olt.options.dropEvery === 0) return;
    if (m.pdu === PDU.bulk && olt.options.noBulk) return;
    const ask = m.binds[0]!.oid;
    if (m.pdu === PDU.set) {
      const value = m.binds[0]!.value.type === "int" ? m.binds[0]!.value.num : null;
      olt.writes.push({ oid: ask, value });
      if (olt.options.write === "ignore") return;
      const refused = olt.options.write === "refuse";
      if (!refused && value !== null) olt.table.set(ask, value);
      sock.send(encodeMessage({ community, pdu: PDU.response, requestId: m.requestId, a: refused ? 6 : 0, b: refused ? 1 : 0, binds: [{ oid: ask, value: encodeInteger(value ?? 0) }] }), from.port, from.address);
      return;
    }
    let binds: { oid: string; value: Buffer }[];
    if (m.pdu === PDU.get) {
      binds = m.binds.map((b) => ({ oid: b.oid, value: olt.table.has(b.oid) ? encode(olt.table.get(b.oid)!) : MISSING }));
    } else {
      const sorted = [...olt.table.keys()].sort(compareOid);
      if (olt.options.unsorted) {
        const inside = sorted.filter((o) => o.startsWith(olt.options.unsorted));
        sorted.splice(sorted.indexOf(inside[0]!), inside.length, ...inside.reverse());
      }
      const here = sorted.indexOf(ask);
      const start = here < 0 ? sorted.findIndex((o) => compareOid(o, ask) > 0) : here + 1 < sorted.length ? here + 1 : -1;
      const count = m.pdu === PDU.bulk ? Math.min(m.b, olt.options.maxBulk) : 1;
      const hits = start < 0 ? [] : sorted.slice(start, start + count);
      binds = hits.map((oid) => ({ oid, value: encode(olt.table.get(oid)!) }));
      if (hits.length < count) binds.push({ oid: hits[hits.length - 1] ?? ask, value: END });
    }
    sock.send(encodeMessage({ community, pdu: PDU.response, requestId: m.requestId, binds }), from.port, from.address);
  });
  await new Promise<void>((r) => sock.bind(0, "127.0.0.1", r));
  olt.port = sock.address().port;
  return olt;
}

const mac = (s: string) => Buffer.from(s.replace(/:/g, ""), "hex");
const macArcs = (s: string) => [...mac(s)].join(".");
const sys = (descr: string, objectId: string) => ({ "1.3.6.1.2.1.1.1.0": descr, "1.3.6.1.2.1.1.2.0": { oid: objectId } });

/**
 * The same small network on every brand:
 *   PON 1 / ONU 1 online, -21.5 dBm, customer device 10:20:30:40:50:01
 *   PON 1 / ONU 2 lost power
 *   PON 2 / ONU 1 fibre down (where the brand can say so)
 */
export const ONU1 = "E0:E8:E6:00:00:01";
export const ONU2 = "E0:E8:E6:00:00:02";
export const ONU3 = "E0:E8:E6:00:00:03";
export const CPE1 = "10:20:30:40:50:01";

const V = "1.3.6.1.4.1.37950.1.1.5.12";
export const vsolType1 = (): Record<string, FakeValue> => ({
  ...sys("VSOL V1600D4", "1.3.6.1.4.1.37950.1.1.5"),
  [`${V}.2.1.2.1.5.1.1`]: ONU1.toLowerCase(),
  [`${V}.2.1.2.1.5.1.2`]: ONU2.toLowerCase(),
  [`${V}.2.1.2.1.5.2.1`]: ONU3.toLowerCase(),
  [`${V}.2.1.2.1.3.1.1`]: "VSOL",
  [`${V}.1.29.1.17.1.1`]: 1450,
  [`${V}.2.1.8.1.3.1.1`]: "45.2",
  [`${V}.2.1.8.1.4.1.1`]: "3.28",
  [`${V}.2.1.8.1.6.1.1`]: "2.10",
  [`${V}.2.1.8.1.7.1.1`]: "0.01 mW (-21.50 dBm)",
  [`${V}.2.1.8.1.7.1.2`]: "0.00",
  [`${V}.1.25.1.15.1.1`]: 0,
  [`${V}.1.25.1.15.1.2`]: 1,
  [`${V}.1.25.1.15.2.1`]: 0,
  [`1.3.6.1.4.1.37950.1.1.5.10.3.8.1.4.${macArcs(CPE1)}`]: "EPON0/1:1",
});

export const vsolType2 = (): Record<string, FakeValue> => ({
  ...sys("V1600D8", "1.3.6.1.4.1.37950.1.1.5"),
  [`${V}.1.29.1.5.1.1`]: mac(ONU1),
  [`${V}.1.29.1.5.1.2`]: mac(ONU2),
  [`${V}.1.29.1.5.2.1`]: mac(ONU3),
  [`${V}.1.29.1.12.1.1`]: 1450,
  [`${V}.2.1.8.1.6.1.1`]: "2.10",
  [`${V}.2.1.8.1.7.1.1`]: "-21.50",
  [`1.3.6.1.2.1.17.4.3.1.2.${macArcs(CPE1)}`]: 33,
  "1.3.6.1.2.1.31.1.1.1.1.33": "PON1/ONU1",
});

const B = "1.3.6.1.4.1.3320.101";
export const bdcom = (): Record<string, FakeValue> => {
  const out: Record<string, FakeValue> = { ...sys("BDCOM(tm) P3608-2TE", "1.3.6.1.4.1.3320.1.216") };
  const ifs: [number, string, number][] = [[7, "EPON0/1", 1], [8, "EPON0/2", 1], [21, "EPON0/1:1", 1], [22, "EPON0/1:2", 2], [23, "EPON0/2:1", 2]];
  for (const [i, name, oper] of ifs) {
    out[`1.3.6.1.2.1.2.2.1.2.${i}`] = name;
    out[`1.3.6.1.2.1.2.2.1.8.${i}`] = oper;
    if (i > 20) out[`${B}.10.1.1.29.${i}`] = 1;
  }
  out["1.3.6.1.2.1.17.1.4.1.2.5"] = 21;
  out[`1.3.6.1.2.1.17.7.1.2.2.1.2.120.${macArcs(CPE1)}`] = 5;
  out[`${B}.10.1.1.3.21`] = mac(ONU1);
  out[`${B}.10.1.1.3.22`] = mac(ONU2);
  out[`${B}.10.1.1.3.23`] = mac(ONU3);
  out[`${B}.10.1.1.1.21`] = "XPON";
  out[`${B}.10.1.1.27.21`] = 0; // falls back to the binding table
  out[`${B}.11.1.1.7.7.1`] = 1450;
  out[`${B}.10.5.1.2.21`] = 11520; // 45 °C
  out[`${B}.10.5.1.3.21`] = 32800;
  out[`${B}.10.5.1.5.21`] = -215;
  out[`${B}.10.5.1.6.21`] = 21;
  out[`${B}.11.1.1.11.7.2`] = 9;
  out[`${B}.11.1.1.11.8.1`] = 8;
  return out;
};

const C = "1.3.6.1.4.1.25355.3.2.6";
export const corelink = (): Record<string, FakeValue> => ({
  ...sys("Corelink EPON OLT", "1.3.6.1.4.1.25355.1.1"),
  [`${C}.3.2.1.11.1.1.1`]: mac(ONU1),
  [`${C}.3.2.1.11.1.1.2`]: mac(ONU2),
  [`${C}.3.2.1.11.1.2.1`]: mac(ONU3),
  [`${C}.3.2.1.39.1.1.1`]: 1,
  [`${C}.3.2.1.39.1.1.2`]: 3,
  [`${C}.3.2.1.39.1.2.1`]: 2,
  [`${C}.3.2.1.43.1.1.1`]: 1450,
  [`${C}.14.2.1.8.1.1.1`]: -2150,
  [`${C}.14.2.1.4.1.1.1`]: 210,
  [`${C}.14.2.1.5.1.1.1`]: 3280,
  [`${C}.14.2.1.7.1.1.1`]: 45,
  [`${C}.16.1.1.5.1.1.1.1`]: mac(CPE1),
});

const D = "1.3.6.1.4.1.17409.2.3.4";
export const cdata = (): Record<string, FakeValue> => {
  const idx = (pon: number, onu: number) => 0x01000000 + (pon + 6) * 256 + onu;
  const [a, b, c] = [idx(1, 1), idx(1, 2), idx(2, 1)];
  return {
    ...sys("C-Data FD1104S", "1.3.6.1.4.1.34592.1.3"),
    [`${D}.1.1.7.${a}`]: mac(ONU1),
    [`${D}.1.1.7.${b}`]: mac(ONU2),
    [`${D}.1.1.7.${c}`]: mac(ONU3),
    [`${D}.1.1.8.${a}`]: 1,
    [`${D}.1.1.8.${b}`]: 2,
    [`${D}.1.1.8.${c}`]: 2,
    [`${D}.1.1.15.${a}`]: 1450,
    [`${D}.1.1.25.${a}`]: "0x00000000",
    [`${D}.2.1.4.${a}.0.0`]: 65536 - 2150,
    [`${D}.2.1.5.${a}.0.0`]: 210,
    [`${D}.2.1.7.${a}.0.0`]: 328_000,
    [`1.3.6.1.4.1.34592.1.3.100.12.3.1.1.7.${b}.0.0`]: "power off",
    [`1.3.6.1.4.1.34592.1.3.100.12.3.1.1.7.${c}.0.0`]: "wire down",
    [`1.3.6.1.4.1.34592.1.3.100.12.2.1.1.3.${macArcs(CPE1)}.1`]: a,
  };
};

export const FAKE_OLTS = {
  vsol_epon_type1: vsolType1,
  vsol_epon_type2: vsolType2,
  bdcom_epon: bdcom,
  corelink_epon: corelink,
  cdata_epon: cdata,
} as const;
