import { parseOnuName, type OltDriverKey } from "./olt-drivers.js";
import { SnmpSession, SnmpTimeout, valueInt, valueMac, valueText } from "./snmp-client.js";

/** OLT types whose reboot command is known from the vendor's own MIB. Never guess one: the neighbouring columns unbind ONUs. */
const REBOOT_DRIVERS: readonly string[] = ["bdcom_epon"] satisfies OltDriverKey[];

export const canRebootOnu = (driver: string | null | undefined): boolean => REBOOT_DRIVERS.includes(driver ?? "");

export type OnuRebootFailure =
  | "olt_unreachable"
  | "onu_not_found"
  | "onu_offline"
  | "onu_reboot_unsupported"
  | "onu_write_refused"
  | "onu_reboot_unconfirmed";

const IF_DESCR = "1.3.6.1.2.1.2.2.1.2";
const IF_OPER = "1.3.6.1.2.1.2.2.1.8";
/** NMS-EPON-ONU, nmsEponOnuEntry: 3 = MAC address, 29 = onuReset (0 reset, 1 no-reset) */
const ONU_MAC = "1.3.6.1.4.1.3320.101.10.1.1.3";
const ONU_RESET = "1.3.6.1.4.1.3320.101.10.1.1.29";

/** Restart one ONU over SNMP. Returns null when the OLT accepted it, otherwise why not. */
export async function rebootOnu(
  olt: { host: string; port: number; community: string },
  driver: string | null,
  onu: { ponPort: string; onuIndex: number; macAddress: string | null },
): Promise<OnuRebootFailure | null> {
  if (!canRebootOnu(driver)) return "onu_reboot_unsupported";
  const s = new SnmpSession({ ...olt, timeoutMs: 4000, deadlineMs: 30_000 });
  try {
    // Look the ONU up again now: its place may have been given to another customer since the last sync.
    let ifIndex: string | undefined;
    for (const [index, name] of await s.walk(IF_DESCR)) {
      const at = parseOnuName(valueText(name));
      if (at?.ponPort === onu.ponPort && at.onuIndex === onu.onuIndex) ifIndex = index;
    }
    if (!ifIndex) return "onu_not_found";
    const now = await s.get([`${IF_OPER}.${ifIndex}`, `${ONU_MAC}.${ifIndex}`, `${ONU_RESET}.${ifIndex}`]);
    const mac = valueMac(now.get(`${ONU_MAC}.${ifIndex}`));
    if (!mac || mac !== onu.macAddress) return "onu_not_found";
    if (valueInt(now.get(`${IF_OPER}.${ifIndex}`)) !== 1) return "onu_offline";
    if (!now.has(`${ONU_RESET}.${ifIndex}`)) return "onu_reboot_unsupported";
    try {
      return (await s.setInteger(`${ONU_RESET}.${ifIndex}`, 0)) === 0 ? null : "onu_write_refused";
    } catch (e) {
      // Reading worked a moment ago, so the OLT most likely ignored a read-only community.
      if (e instanceof SnmpTimeout) return "onu_reboot_unconfirmed";
      throw e;
    }
  } catch {
    return "olt_unreachable";
  } finally {
    s.close();
  }
}
