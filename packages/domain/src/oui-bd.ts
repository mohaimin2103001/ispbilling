/**
 * §2.3 — Local Bangladesh-wise OUI / MAC Vendor Lookup Table.
 * Strictly offline (zero external HTTP calls). Unknown OUIs return null (never guess).
 * Covers all 27 Bangladesh-market router/ONU brands:
 * TP-Link, Mercusys, Tenda, Netis, Xiaomi, D-Link, Cudy, Totolink, Ruijie, Huawei, ZTE,
 * Fiberhome, V-SOL, C-Data, BDCOM, Richerlink, Raisecom, Syrotech, Genexis, Nokia, Ubiquiti,
 * MikroTik, Netgear, ASUS, Linksys, Realtek, Grandstream.
 */

export const BD_MAC_VENDOR_BRANDS = [
  "TP-Link", "Mercusys", "Tenda", "Netis", "Xiaomi", "D-Link", "Cudy", "Totolink",
  "Ruijie", "Huawei", "ZTE", "Fiberhome", "V-SOL", "C-Data", "BDCOM", "Richerlink",
  "Raisecom", "Syrotech", "Genexis", "Nokia", "Ubiquiti", "MikroTik", "Netgear",
  "ASUS", "Linksys", "Realtek", "Grandstream",
] as const;

const BD_OUI_MAP: Record<string, string> = {
  // TP-Link
  "00:1D:0F": "TP-Link", "00:23:CD": "TP-Link", "14:CC:20": "TP-Link", "18:A6:F7": "TP-Link",
  "30:B5:C2": "TP-Link", "50:C7:BF": "TP-Link", "54:AF:97": "TP-Link", "60:E3:27": "TP-Link",
  "64:70:02": "TP-Link", "74:DA:88": "TP-Link", "84:16:F9": "TP-Link", "90:F6:52": "TP-Link",
  "A4:2B:B0": "TP-Link", "AC:84:C6": "TP-Link", "B0:BE:76": "TP-Link", "C0:25:E9": "TP-Link",
  "C4:E9:84": "TP-Link", "D8:07:B6": "TP-Link", "E8:94:F6": "TP-Link", "F4:F2:6D": "TP-Link",
  // Mercusys
  "3C:6A:D2": "Mercusys", "4C:ED:FB": "Mercusys", "74:FE:CE": "Mercusys", "84:D8:1B": "Mercusys",
  "94:A6:7E": "Mercusys", "B4:B0:24": "Mercusys", "C8:3A:1B": "Mercusys", "D0:62:A0": "Mercusys",
  // Tenda
  "04:95:E6": "Tenda", "50:0F:F5": "Tenda", "58:D9:D5": "Tenda", "C8:3A:35": "Tenda",
  "CC:2D:21": "Tenda", "D8:32:14": "Tenda", "E8:65:D4": "Tenda",
  // Netis
  "00:17:16": "Netis", "04:8D:38": "Netis", "34:96:72": "Netis", "58:6D:8F": "Netis",
  "E4:BE:ED": "Netis",
  // Xiaomi
  "04:CF:8C": "Xiaomi", "28:6C:07": "Xiaomi", "34:CE:00": "Xiaomi", "50:64:2B": "Xiaomi",
  "64:09:80": "Xiaomi", "7C:1D:D9": "Xiaomi", "8C:BE:BE": "Xiaomi", "F8:A4:5F": "Xiaomi",
  // D-Link
  "00:1E:58": "D-Link", "00:22:B0": "D-Link", "1C:7E:E5": "D-Link", "28:10:7B": "D-Link",
  "78:54:2E": "D-Link", "B8:A3:86": "D-Link", "C8:BE:19": "D-Link",
  // Cudy
  "10:27:F5": "Cudy", "2C:C8:1B": "Cudy", "38:6B:1C": "Cudy", "88:C3:97": "Cudy",
  // Totolink
  "08:10:79": "Totolink", "78:44:76": "Totolink", "A4:56:CC": "Totolink", "F4:28:53": "Totolink",
  // Ruijie
  "00:74:9C": "Ruijie", "10:1B:54": "Ruijie", "30:0D:9E": "Ruijie", "58:69:6C": "Ruijie",
  "80:05:88": "Ruijie", "C8:50:E9": "Ruijie",
  // Huawei
  "00:E0:FC": "Huawei", "04:F9:38": "Huawei", "24:09:95": "Huawei", "48:46:FB": "Huawei",
  "70:7B:E8": "Huawei", "80:B6:86": "Huawei", "9C:28:EF": "Huawei", "D4:6A:A8": "Huawei",
  "E0:24:7F": "Huawei",
  // ZTE
  "00:19:C6": "ZTE", "20:89:86": "ZTE", "34:E0:CF": "ZTE", "74:A7:EA": "ZTE",
  "84:74:2A": "ZTE", "98:F5:37": "ZTE", "CC:7B:35": "ZTE", "F4:8C:50": "ZTE",
  // Fiberhome
  "00:0A:C2": "Fiberhome", "20:08:ED": "Fiberhome", "34:CD:6D": "Fiberhome", "6C:8B:2F": "Fiberhome",
  "A8:63:7D": "Fiberhome", "EC:8A:4C": "Fiberhome",
  // V-SOL
  "B4:4B:D6": "V-SOL", "C0:B1:01": "V-SOL", "E0:09:BF": "V-SOL",
  // C-Data
  "1C:18:4A": "C-Data", "80:14:A8": "C-Data", "E0:67:B3": "C-Data",
  // BDCOM
  "00:E0:0C": "BDCOM", "84:79:73": "BDCOM", "FC:FA:F7": "BDCOM",
  // Richerlink
  "00:1F:CE": "Richerlink", "00:40:24": "Richerlink", "90:09:17": "Richerlink",
  // Raisecom
  "00:0E:5E": "Raisecom", "00:1D:80": "Raisecom", "F8:3D:FF": "Raisecom",
  // Syrotech
  "44:94:FC": "Syrotech", "A0:B5:3C": "Syrotech",
  // Genexis
  "00:0B:6B": "Genexis", "58:00:32": "Genexis", "AC:9E:17": "Genexis",
  // Nokia
  "00:19:F2": "Nokia", "20:2B:20": "Nokia", "4C:9E:FF": "Nokia", "88:F0:31": "Nokia",
  // Ubiquiti
  "00:27:22": "Ubiquiti", "04:18:D6": "Ubiquiti", "24:A4:3C": "Ubiquiti", "44:D9:E7": "Ubiquiti",
  "78:45:58": "Ubiquiti", "B4:FB:E4": "Ubiquiti", "F0:9F:C2": "Ubiquiti",
  // MikroTik
  "00:0C:42": "MikroTik", "08:55:31": "MikroTik", "18:FD:74": "MikroTik", "2C:C8:1A": "MikroTik",
  "48:8F:5A": "MikroTik", "4C:5E:0C": "MikroTik", "64:D1:54": "MikroTik", "74:4D:28": "MikroTik",
  "B8:69:F4": "MikroTik", "CC:2D:E0": "MikroTik", "D4:CA:6D": "MikroTik", "DC:2C:6E": "MikroTik",
  "E4:8D:8C": "MikroTik",
  // Netgear
  "00:14:6C": "Netgear", "20:4E:7F": "Netgear", "28:C6:8E": "Netgear", "A4:2B:8C": "Netgear",
  "C4:04:15": "Netgear",
  // ASUS
  "00:11:D8": "ASUS", "10:BF:48": "ASUS", "2C:FD:A1": "ASUS", "38:D5:47": "ASUS",
  "AC:22:0B": "ASUS", "F8:32:E4": "ASUS",
  // Linksys
  "00:14:BF": "Linksys", "20:AA:4B": "Linksys", "58:6D:8E": "Linksys", "C8:D7:19": "Linksys",
  // Realtek
  "00:E0:4C": "Realtek", "52:54:00": "Realtek", "80:FA:5B": "Realtek",
  // Grandstream
  "00:0B:82": "Grandstream", "C0:74:AD": "Grandstream", "EC:74:D7": "Grandstream",
};

/** Normalize a MAC string into uppercase AA:BB:CC:DD:EE:FF if valid 6 octets. */
export function normalizeMac(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const hex = raw.trim().toUpperCase().replace(/[^0-9A-F]/g, "");
  if (hex.length !== 12) return null;
  return `${hex.slice(0, 2)}:${hex.slice(2, 4)}:${hex.slice(4, 6)}:${hex.slice(6, 8)}:${hex.slice(8, 10)}:${hex.slice(10, 12)}`;
}

/**
 * Look up a Bangladesh-market router/ONU brand from MAC OUI or PON serial prefix.
 * Returns null if unknown (never guesses).
 */
export function lookupBangladeshMacVendor(macOrSerial: string | null | undefined): string | null {
  if (!macOrSerial) return null;
  const upper = macOrSerial.trim().toUpperCase();
  if (upper.startsWith("HWTC")) return "Huawei";
  if (upper.startsWith("ZTEG")) return "ZTE";
  if (upper.startsWith("VSOL")) return "V-SOL";
  if (upper.startsWith("BDCM")) return "BDCOM";
  if (upper.startsWith("CDAT") || upper.startsWith("CDTC")) return "C-Data";
  if (upper.startsWith("FHTT")) return "Fiberhome";
  const hex = upper.replace(/[^0-9A-F]/g, "");
  if (hex.length >= 6) {
    const oui = `${hex.slice(0, 2)}:${hex.slice(2, 4)}:${hex.slice(4, 6)}`;
    return BD_OUI_MAP[oui] ?? null;
  }
  return null;
}
