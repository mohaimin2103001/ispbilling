import { afterEach, describe, expect, it } from "vitest";
import { OLT_DRIVERS, parseDbm, parseOnuName, parseVoltage, readOltOnus, type OltDriverKey } from "../src/olt-drivers.js";
import { decodeOidValue, encodeInteger, encodeOidValue, SnmpSession } from "../src/snmp-client.js";
import { probeOltStaged } from "../src/snmp.js";
import { bdcom, CPE1, FAKE_OLTS, ONU1, ONU2, ONU3, startFakeOlt, vsolType1, type FakeOlt, type FakeValue } from "./fake-olt.js";

let olt: FakeOlt | null = null;
afterEach(async () => {
  await olt?.stop();
  olt = null;
});

const start = async (rows: Record<string, FakeValue>, community?: string) => (olt = await startFakeOlt(rows, community));
const read = async (o: FakeOlt, driver?: OltDriverKey) => {
  const at = { host: "127.0.0.1", port: o.port, community: "public" };
  const probe = await probeOltStaged({ ...at, method: "snmp" });
  return readOltOnus({ ...at, driver, sysObjectId: probe.sysObjectId, sysDescr: probe.sysDescr, timeoutMs: 400, retries: 2 });
};

describe("OLT drivers over real SNMP packets", () => {
  it.each(OLT_DRIVERS)("%s: recognises the OLT and reads ONUs, light levels and customer devices", async (key) => {
    const res = await read(await start(FAKE_OLTS[key]()));
    expect(res.driver).toBe(key);
    expect(res.onus.map((o) => [o.ponPort, o.onuIndex, o.macAddress])).toEqual([["0/1", 1, ONU1], ["0/1", 2, ONU2], ["0/2", 1, ONU3]]);
    const [up, off, cut] = res.onus;
    expect(up).toMatchObject({ status: "online", rxPowerDbm: -21.5, txPowerDbm: 2.1, distanceMeters: 1450, cpeMacs: [CPE1] });
    expect(off!.rxPowerDbm).toBeNull();
    expect(off!.cpeMacs).toEqual([]);
    // VSOL type 2 has no "why did it go down" column and Corelink only knows "down", so they must not guess.
    expect(off!.status).toBe(key === "vsol_epon_type2" ? "offline" : "dying_gasp");
    expect(cut!.status).toBe(key === "vsol_epon_type2" || key === "corelink_epon" ? "offline" : "los");
    if (key !== "vsol_epon_type2") expect(up!.voltageV).toBe(3.28);
  });

  it("BDCOM: keeps the customer VLAN and shows an unauthorised ONU as such", async () => {
    const rows = bdcom();
    rows["1.3.6.1.4.1.3320.101.10.1.1.26.22"] = 2;
    const res = await read(await start(rows));
    expect(res.onus[0]!.vlan).toBe(120);
    expect(res.onus[1]!.offlineReason).toBe("unauthorised");
  });

  it("BDCOM: reads the whole MAC table although the OLT lists it out of order", async () => {
    const rows = bdcom();
    const fdb = "1.3.6.1.2.1.17.7.1.2.2.1.2.";
    for (let i = 1; i <= 90; i++) rows[`${fdb}405.8.64.243.34.177.${i}`] = i <= 3 ? 5 : 99; // most are on other ports
    const o = await start(rows);
    o.options.unsorted = fdb;
    const up = (await read(o)).onus[0]!;
    expect([...up.cpeMacs!].sort()).toEqual(["08:40:F3:22:B1:01", "08:40:F3:22:B1:02", "08:40:F3:22:B1:03", CPE1]);
    expect(up.cpeVlans).toMatchObject({ [CPE1]: 120, "08:40:F3:22:B1:02": 405 });
  });

  it("a rebadged OLT with a foreign vendor id is found by its tables", async () => {
    const rows = FAKE_OLTS.cdata_epon();
    rows["1.3.6.1.2.1.1.1.0"] = "EPON OLT";
    rows["1.3.6.1.2.1.1.2.0"] = { oid: "1.3.6.1.4.1.8072.3.2.10" };
    expect((await read(await start(rows))).driver).toBe("cdata_epon");
  });

  it("works with old OLTs that ignore GETBULK, small replies and lost packets", async () => {
    const o = await start(vsolType1());
    o.options.noBulk = true;
    expect((await read(o)).onus).toHaveLength(3);
    o.options.noBulk = false;
    o.options.maxBulk = 2;
    o.options.dropEvery = 7;
    expect((await read(o)).onus).toHaveLength(3);
  });

  it("reads a full 8 x 64 OLT in few requests", async () => {
    const rows = vsolType1();
    const V = "1.3.6.1.4.1.37950.1.1.5.12";
    for (let pon = 1; pon <= 8; pon++) {
      for (let onu = 1; onu <= 64; onu++) {
        rows[`${V}.2.1.2.1.5.${pon}.${onu}`] = `e0:e8:e6:00:${pon.toString(16).padStart(2, "0")}:${onu.toString(16).padStart(2, "0")}`;
        rows[`${V}.2.1.8.1.7.${pon}.${onu}`] = "-20.10";
      }
    }
    const o = await start(rows);
    const res = await read(o);
    expect(res.onus).toHaveLength(512);
    expect(res.onus.every((x) => x.status === "online")).toBe(true);
    expect(o.requests).toBeLessThan(120);
  });

  it("refuses to report instead of guessing", async () => {
    // wrong type picked by hand
    const o = await start(vsolType1());
    await expect(read(o, "corelink_epon")).rejects.toMatchObject({ reasonKey: "onu_table_empty" });
    // ONU list but no status source: nothing may be called offline
    for (const key of [...o.table.keys()]) if (!key.includes(".2.1.2.1.5.") && !key.startsWith("1.3.6.1.2.1.1.")) o.table.delete(key);
    await expect(read(o)).rejects.toMatchObject({ reasonKey: "onu_status_missing" });
    // unknown device
    for (const key of [...o.table.keys()]) if (!key.startsWith("1.3.6.1.2.1.1.")) o.table.delete(key);
    await expect(read(o)).rejects.toMatchObject({ reasonKey: "unsupported_model" });
  });

  it("times out on a wrong community or a silent OLT", async () => {
    const o = await start(vsolType1(), "secret");
    const s = new SnmpSession({ host: "127.0.0.1", port: o.port, community: "public", timeoutMs: 100, retries: 1 });
    await expect(s.walk("1.3.6.1.2.1.1")).rejects.toThrow(/timed out/);
    s.close();
  });
});

describe("OLT value rules", () => {
  const str = (t: string) => ({ type: "str" as const, buf: Buffer.from(t) });
  const int = (num: number) => ({ type: "int" as const, num });

  it("reads optical power in every unit the brands use and drops impossible values", () => {
    expect(parseDbm(str("-21.55"))).toBe(-21.55);
    expect(parseDbm(str("0.01 mW (-20.00 dBm)"))).toBe(-20);
    expect(parseDbm(int(-215))).toBe(-21.5);
    expect(parseDbm(int(-2155))).toBe(-21.55);
    expect(parseDbm(int(-950))).toBe(-9.5);
    for (const bad of [str(""), str("N/A"), str("0.00"), int(0), str("-60.0")]) expect(parseDbm(bad)).toBeNull();
  });

  it("finds the voltage scale", () => {
    for (const v of [str("3.28 V"), int(33), int(3280), int(32_800), int(328_000)]) expect(parseVoltage(v)).toBeCloseTo(3.28, 1);
    expect(parseVoltage(int(0))).toBeNull();
  });

  it("understands ONU names", () => {
    expect(parseOnuName("EPON0/3:12")).toEqual({ ponPort: "0/3", onuIndex: 12 });
    expect(parseOnuName("epon 0/3 : 12")).toEqual({ ponPort: "0/3", onuIndex: 12 });
    expect(parseOnuName("PON 4 / ONU 7")).toEqual({ ponPort: "0/4", onuIndex: 7 });
    expect(parseOnuName("PON-4/ONU-7")).toEqual({ ponPort: "0/4", onuIndex: 7 });
    for (const other of ["EPON0/3", "GE1", "", "VLAN100"]) expect(parseOnuName(other)).toBeNull();
  });

  it("encodes 32-bit interface indexes and negative numbers", () => {
    const oid = "1.3.6.1.4.1.17409.4294967295.0.128";
    expect(decodeOidValue(encodeOidValue(oid).subarray(2))).toBe(oid);
    expect([...encodeInteger(-215)]).toEqual([2, 2, 0xff, 0x29]);
    expect([...encodeInteger(128)]).toEqual([2, 2, 0, 128]);
  });
});
