import dgram from "node:dgram";
import { checkDeviceHost, deviceLookup } from "./device-host.js";

/**
 * Small SNMP v2c client: GET, GETNEXT and GETBULK walks over one UDP socket.
 * The OLT drivers only read with it. The one write is `setInteger`, used to restart an ONU.
 */

export type SnmpValue =
  | { type: "int"; num: number }
  | { type: "str"; buf: Buffer }
  | { type: "oid"; oid: string }
  | { type: "none" };

export interface VarBind {
  oid: string;
  value: SnmpValue;
  /** noSuchObject / noSuchInstance / endOfMibView */
  missing: boolean;
}

export const PDU = { get: 0xa0, next: 0xa1, response: 0xa2, set: 0xa3, bulk: 0xa5 } as const;

/* ───────── BER ───────── */

function encodeLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  if (len < 0x100) return Buffer.from([0x81, len]);
  return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
}

export function tlv(tag: number, value: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeLen(value.length), value]);
}

export function encodeInteger(val: number): Buffer {
  let n = BigInt(Math.trunc(val));
  const bytes: number[] = [];
  for (;;) {
    const b = Number(n & 0xffn);
    bytes.unshift(b);
    n >>= 8n;
    if ((n === 0n && (b & 0x80) === 0) || (n === -1n && (b & 0x80) !== 0)) break;
  }
  return tlv(0x02, Buffer.from(bytes));
}

export function encodeOidValue(oid: string): Buffer {
  const parts = oid.replace(/^\./, "").split(".").map(Number);
  const out: number[] = [40 * (parts[0] ?? 1) + (parts[1] ?? 3)];
  for (const arc of parts.slice(2)) {
    // Division, not bit shifts: arcs (interface indexes) can use all 32 bits.
    const bytes = [arc % 128];
    let v = Math.floor(arc / 128);
    while (v > 0) {
      bytes.unshift((v % 128) | 0x80);
      v = Math.floor(v / 128);
    }
    out.push(...bytes);
  }
  return tlv(0x06, Buffer.from(out));
}

export function decodeOidValue(buf: Buffer): string {
  if (buf.length === 0) return "";
  const first = buf[0]!;
  const out = first < 80 ? [Math.floor(first / 40), first % 40] : [2, first - 80];
  let val = 0;
  for (let i = 1; i < buf.length; i++) {
    const b = buf[i]!;
    val = val * 128 + (b & 0x7f);
    if ((b & 0x80) === 0) {
      out.push(val);
      val = 0;
    }
  }
  return out.join(".");
}

function readTlv(buf: Buffer, off: number): { tag: number; body: Buffer; next: number } {
  if (off + 2 > buf.length) throw new Error("truncated SNMP packet");
  const tag = buf[off]!;
  let len = buf[off + 1]!;
  let start = off + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4) throw new Error("bad SNMP length");
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + (buf[start + i] ?? 0);
    start += n;
  }
  if (start + len > buf.length) throw new Error("truncated SNMP packet");
  return { tag, body: buf.subarray(start, start + len), next: start + len };
}

function decodeSigned(body: Buffer): number {
  if (body.length === 0) return 0;
  let n = 0n;
  for (const b of body) n = (n << 8n) | BigInt(b);
  return Number(BigInt.asIntN(body.length * 8, n));
}

function decodeUnsigned(body: Buffer): number {
  let n = 0n;
  for (const b of body) n = (n << 8n) | BigInt(b);
  return Number(n);
}

function decodeValue(tag: number, body: Buffer): SnmpValue {
  switch (tag) {
    case 0x02:
      return { type: "int", num: decodeSigned(body) };
    case 0x41: // Counter32
    case 0x42: // Gauge32
    case 0x43: // TimeTicks
    case 0x46: // Counter64
    case 0x47: // Unsigned32
      return { type: "int", num: decodeUnsigned(body) };
    case 0x04:
    case 0x44: // Opaque
      return { type: "str", buf: Buffer.from(body) };
    case 0x06:
      return { type: "oid", oid: decodeOidValue(body) };
    case 0x40:
      return { type: "str", buf: Buffer.from([...body].join(".")) };
    default:
      return { type: "none" };
  }
}

export interface SnmpMessage {
  community: string;
  pdu: number;
  requestId: number;
  /** error-status, or non-repeaters in GETBULK */
  a: number;
  /** error-index, or max-repetitions in GETBULK */
  b: number;
  binds: VarBind[];
}

export function decodeMessage(pkt: Buffer): SnmpMessage {
  const root = readTlv(pkt, 0);
  if (root.tag !== 0x30) throw new Error("not an SNMP message");
  const version = readTlv(root.body, 0);
  const community = readTlv(root.body, version.next);
  const pdu = readTlv(root.body, community.next);
  const id = readTlv(pdu.body, 0);
  const a = readTlv(pdu.body, id.next);
  const b = readTlv(pdu.body, a.next);
  const list = readTlv(pdu.body, b.next);
  const binds: VarBind[] = [];
  for (let off = 0; off < list.body.length; ) {
    const vb = readTlv(list.body, off);
    off = vb.next;
    const name = readTlv(vb.body, 0);
    const val = readTlv(vb.body, name.next);
    binds.push({
      oid: decodeOidValue(name.body),
      value: decodeValue(val.tag, val.body),
      missing: val.tag >= 0x80 && val.tag <= 0x82,
    });
  }
  return {
    community: community.body.toString("utf8"),
    pdu: pdu.tag,
    requestId: decodeSigned(id.body),
    a: decodeSigned(a.body),
    b: decodeSigned(b.body),
    binds,
  };
}

/** `binds` values are ready-made TLVs; a request passes NULLs. */
export function encodeMessage(m: {
  community: string;
  pdu: number;
  requestId: number;
  a?: number;
  b?: number;
  binds: { oid: string; value?: Buffer }[];
}): Buffer {
  const nul = Buffer.from([0x05, 0x00]);
  const list = m.binds.map((v) => tlv(0x30, Buffer.concat([encodeOidValue(v.oid), v.value ?? nul])));
  const pdu = tlv(
    m.pdu,
    Buffer.concat([encodeInteger(m.requestId), encodeInteger(m.a ?? 0), encodeInteger(m.b ?? 0), tlv(0x30, Buffer.concat(list))]),
  );
  return tlv(0x30, Buffer.concat([encodeInteger(1), tlv(0x04, Buffer.from(m.community, "utf8")), pdu]));
}

/* ───────── Session ───────── */

export class SnmpTimeout extends Error {
  constructor(host: string, port: number) {
    super(`SNMP timed out (${host}:${port})`);
    this.name = "SnmpTimeout";
  }
}

export interface SnmpSessionOptions {
  host: string;
  port?: number;
  community?: string;
  /** per attempt */
  timeoutMs?: number;
  /** extra attempts after the first */
  retries?: number;
  /** the whole session must finish within this time */
  deadlineMs?: number;
  maxRepetitions?: number;
}

const MAX_WALK_ROWS = 20_000;

export class SnmpSession {
  readonly host: string;
  readonly port: number;
  private readonly community: string;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly deadline: number;
  private reps: number;
  private useNext = false;
  private bulkWorks = false;
  private nextId = 1 + Math.floor(Math.random() * 0x3fffffff);
  private readonly waiting = new Map<number, { ok: (m: SnmpMessage) => void; fail: (e: Error) => void }>();
  private readonly sock: dgram.Socket;
  private closed = false;

  constructor(o: SnmpSessionOptions) {
    checkDeviceHost(o.host);
    this.host = o.host;
    this.port = o.port ?? 161;
    this.community = o.community || "public";
    this.timeoutMs = o.timeoutMs ?? 2500;
    this.retries = o.retries ?? 1;
    this.deadline = Date.now() + (o.deadlineMs ?? 90_000);
    this.reps = o.maxRepetitions ?? 20;
    this.sock = dgram.createSocket({ type: "udp4", lookup: deviceLookup as never });
    this.sock.on("message", (msg) => {
      try {
        const m = decodeMessage(msg);
        if (m.pdu === PDU.response) this.waiting.get(m.requestId)?.ok(m);
      } catch {
        // not a readable reply: keep waiting until the timeout
      }
    });
    this.sock.on("error", (e) => {
      for (const w of [...this.waiting.values()]) w.fail(e);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const w of [...this.waiting.values()]) w.fail(new Error("SNMP session closed"));
    this.sock.close();
  }

  private attempt(pdu: number, oids: string[], a: number, b: number, timeoutMs: number, value?: Buffer): Promise<SnmpMessage> {
    const requestId = this.nextId;
    this.nextId = this.nextId >= 0x7ffffff0 ? 1 : this.nextId + 1;
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(requestId);
      };
      const timer = setTimeout(() => {
        done();
        reject(new SnmpTimeout(this.host, this.port));
      }, timeoutMs);
      this.waiting.set(requestId, {
        ok: (m) => { done(); resolve(m); },
        fail: (e) => { done(); reject(e); },
      });
      const pkt = encodeMessage({ community: this.community, pdu, requestId, a, b, binds: oids.map((oid) => ({ oid, value })) });
      this.sock.send(pkt, this.port, this.host, (err) => {
        if (err) this.waiting.get(requestId)?.fail(err);
      });
    });
  }

  private async request(pdu: number, oids: string[], a = 0, b = 0): Promise<SnmpMessage> {
    let last: Error = new SnmpTimeout(this.host, this.port);
    for (let i = 0; i <= this.retries; i++) {
      if (this.closed) throw new Error("SNMP session closed");
      const left = this.deadline - Date.now();
      if (left <= 0) throw new Error(`OLT is too slow: reading ${this.host} took longer than allowed`);
      try {
        return await this.attempt(pdu, oids, a, b, Math.min(this.timeoutMs, left));
      } catch (e) {
        last = e as Error;
        if (!(e instanceof SnmpTimeout)) throw e;
      }
    }
    throw last;
  }

  /** Values of single OIDs. Ones the device does not have are left out. */
  async get(oids: string[]): Promise<Map<string, SnmpValue>> {
    const m = await this.request(PDU.get, oids);
    const out = new Map<string, SnmpValue>();
    if (m.a !== 0) return out;
    for (const v of m.binds) if (!v.missing && v.value.type !== "none") out.set(v.oid, v.value);
    return out;
  }

  /** Write one number and return the device's error-status (0 = accepted). Sent once only: a repeat could act twice. */
  async setInteger(oid: string, value: number): Promise<number> {
    return (await this.attempt(PDU.set, [oid], 0, 0, this.timeoutMs, encodeInteger(value))).a;
  }

  private async step(from: string): Promise<VarBind[]> {
    if (!this.useNext) {
      try {
        const m = await this.request(PDU.bulk, [from], 0, this.reps);
        if (m.a === 0) {
          this.bulkWorks = true;
          return m.binds;
        }
        if (m.a === 1 && this.reps > 1) { // tooBig
          this.reps = Math.max(1, Math.floor(this.reps / 2));
          return this.step(from);
        }
        this.useNext = true;
      } catch (e) {
        // Some older OLTs ignore GETBULK completely. Try the plain way once before giving up.
        if (!(e instanceof SnmpTimeout) || this.bulkWorks) throw e;
        this.useNext = true;
      }
    }
    const m = await this.request(PDU.next, [from]);
    return m.a === 0 ? m.binds : [];
  }

  /** Every row under `base`; the key is the index after the base ("1.5"). */
  async walk(base: string, maxRows = MAX_WALK_ROWS): Promise<Map<string, SnmpValue>> {
    const root = base.replace(/^\./, "");
    const prefix = `${root}.`;
    const rows = new Map<string, SnmpValue>();
    let cursor = root;
    for (;;) {
      const binds = await this.step(cursor);
      // BDCOM lists learned MAC addresses in its own hash order, so rows may go backwards.
      // Only a reply with nothing new in it means the agent is going round in circles.
      let fresh = false;
      for (const v of binds) {
        if (v.missing || !v.oid.startsWith(prefix)) return rows;
        cursor = v.oid;
        const index = v.oid.slice(prefix.length);
        if (rows.has(index)) continue;
        fresh = true;
        rows.set(index, v.value);
        if (rows.size >= maxRows) return rows;
      }
      if (!fresh) return rows;
    }
  }
}

export function compareOid(a: string, b: string): number {
  const x = a.split(".");
  const y = b.split(".");
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/* ───────── Value helpers ───────── */

export function valueText(v: SnmpValue | undefined): string {
  if (!v) return "";
  if (v.type === "int") return String(v.num);
  if (v.type === "oid") return v.oid;
  if (v.type === "str") return v.buf.toString("utf8").replace(/\0/g, "").trim();
  return "";
}

export function valueInt(v: SnmpValue | undefined): number | null {
  if (!v) return null;
  if (v.type === "int") return v.num;
  const t = valueText(v);
  return /^-?\d+$/.test(t) ? Number(t) : null;
}

export function formatMac(hex: string): string | null {
  const h = hex.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
  if (h.length !== 12 || h === "000000000000" || h === "FFFFFFFFFFFF") return null;
  return h.match(/../g)!.join(":");
}

/** MAC address sent either as 6 raw bytes or as text. */
export function valueMac(v: SnmpValue | undefined): string | null {
  if (!v || v.type !== "str") return null;
  return v.buf.length === 6 ? formatMac(v.buf.toString("hex")) : formatMac(valueText(v));
}
