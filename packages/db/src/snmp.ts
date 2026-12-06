import dgram from "node:dgram";
import { detectOltVendorProfile } from "@isp/domain";

function encodeLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  if (len < 0x100) return Buffer.from([0x81, len]);
  return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
}

function tlv(tag: number, value: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeLen(value.length), value]);
}

function encodeOid(oid: string): Buffer {
  const parts = oid.split(".").map((n) => Number.parseInt(n, 10));
  const out: number[] = [40 * (parts[0] ?? 1) + (parts[1] ?? 3)];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i] ?? 0;
    if (v < 0x80) {
      out.push(v);
    } else {
      const bytes: number[] = [];
      bytes.unshift(v & 0x7f);
      v >>= 7;
      while (v > 0) {
        bytes.unshift((v & 0x7f) | 0x80);
        v >>= 7;
      }
      out.push(...bytes);
    }
  }
  return tlv(0x06, Buffer.from(out));
}

function encodeInt(val: number): Buffer {
  const bytes: number[] = [];
  let v = val;
  do {
    bytes.unshift(v & 0xff);
    v >>= 8;
  } while (v > 0);
  if (bytes[0]! & 0x80) bytes.unshift(0);
  return tlv(0x02, Buffer.from(bytes));
}

function buildSnmpV2Get(community: string, requestId: number, oids: string[]): Buffer {
  const varbinds = oids.map((oid) => tlv(0x30, Buffer.concat([encodeOid(oid), Buffer.from([0x05, 0x00])])));
  const pdu = tlv(
    0xa0,
    Buffer.concat([encodeInt(requestId), encodeInt(0), encodeInt(0), tlv(0x30, Buffer.concat(varbinds))]),
  );
  return tlv(0x30, Buffer.concat([encodeInt(1), tlv(0x04, Buffer.from(community, "utf8")), pdu]));
}

function readLen(buf: Buffer, off: number): { len: number; next: number } {
  const b = buf[off]!;
  if (b < 0x80) return { len: b, next: off + 1 };
  const numBytes = b & 0x7f;
  let len = 0;
  for (let i = 0; i < numBytes; i++) {
    len = (len << 8) | (buf[off + 1 + i] ?? 0);
  }
  return { len, next: off + 1 + numBytes };
}

function decodeOid(buf: Buffer): string {
  if (buf.length === 0) return "";
  const first = buf[0]!;
  const out = [Math.floor(first / 40), first % 40];
  let i = 1;
  while (i < buf.length) {
    let val = 0;
    while (i < buf.length) {
      const b = buf[i++]!;
      val = (val << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    out.push(val);
  }
  return out.join(".");
}

function parseSnmpVarbinds(pkt: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  try {
    let off = 0;
    if (pkt[off++] !== 0x30) return result;
    off = readLen(pkt, off).next;
    // version + community
    for (let k = 0; k < 2; k++) {
      off++;
      const l = readLen(pkt, off);
      off = l.next + l.len;
    }
    // GetResponse PDU (0xa2)
    if (pkt[off++] !== 0xa2) return result;
    off = readLen(pkt, off).next;
    // reqId, errStatus, errIndex
    for (let k = 0; k < 3; k++) {
      off++;
      const l = readLen(pkt, off);
      off = l.next + l.len;
    }
    if (pkt[off++] !== 0x30) return result;
    const vbListLen = readLen(pkt, off);
    off = vbListLen.next;
    const end = off + vbListLen.len;
    while (off < end) {
      if (pkt[off++] !== 0x30) break;
      const vbLen = readLen(pkt, off);
      off = vbLen.next;
      if (pkt[off++] !== 0x06) break;
      const oidLen = readLen(pkt, off);
      const oid = decodeOid(pkt.subarray(oidLen.next, oidLen.next + oidLen.len));
      off = oidLen.next + oidLen.len;
      const valTag = pkt[off++]!;
      const valLen = readLen(pkt, off);
      const valBuf = pkt.subarray(valLen.next, valLen.next + valLen.len);
      off = valLen.next + valLen.len;
      if (valTag === 0x04) result[oid] = valBuf.toString("utf8");
      else if (valTag === 0x06) result[oid] = decodeOid(valBuf);
    }
  } catch {
    // malformed packet
  }
  return result;
}

export async function snmpGetSystemInfo(opts: {
  host: string;
  port?: number;
  community?: string;
  timeoutMs?: number;
}): Promise<
  | { ok: true; status: "online"; sysDescr: string | null; sysObjectId: string | null; brand: string; ponType: string; verified: boolean }
  | { ok: false; status: "failed"; reasonKey: string; detail: string }
> {
  const port = opts.port ?? 161;
  const community = opts.community || "public";
  const timeoutMs = opts.timeoutMs ?? 2500;
  const OID_DESCR = "1.3.6.1.2.1.1.1.0";
  const OID_OBJ_ID = "1.3.6.1.2.1.1.2.0";

  return new Promise((resolve) => {
    const sock = dgram.createSocket("udp4");
    let settled = false;
    const finish = (res: Awaited<ReturnType<typeof snmpGetSystemInfo>>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.close();
      } catch {
        // ignore
      }
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, status: "failed", reasonKey: "unreachable", detail: `SNMP timed out (${opts.host}:${port})` });
    }, timeoutMs);

    sock.on("error", (err) => {
      finish({ ok: false, status: "failed", reasonKey: "unreachable", detail: err.message });
    });

    sock.on("message", (msg) => {
      const vars = parseSnmpVarbinds(msg);
      const sysDescr = vars[OID_DESCR] ?? null;
      const sysObjectId = vars[OID_OBJ_ID] ?? null;
      const profile = detectOltVendorProfile(sysObjectId ?? undefined);
      finish({
        ok: true,
        status: "online",
        sysDescr,
        sysObjectId,
        brand: profile.brand,
        ponType: profile.ponType,
        verified: profile.brand !== "generic",
      });
    });

    const req = buildSnmpV2Get(community, Math.floor(Math.random() * 100000) + 1, [OID_DESCR, OID_OBJ_ID]);
    sock.send(req, port, opts.host, (err) => {
      if (err) finish({ ok: false, status: "failed", reasonKey: "unreachable", detail: err.message });
    });
  });
}
