/**
 * Module 5 — OLT / ONU Vendor Profiles, Optical Power Conversion, and Down-Cause Diagnosis.
 */

export interface OltVendorProfile {
  key: string;
  brand: string;
  ponType: "epon" | "gpon" | "generic";
  sysObjectIdPrefixes: string[];
  powerConversion: "none" | "raw_times_factor" | "uw_to_dbm";
  factor?: number;
}

export const OLT_VENDOR_PROFILES: OltVendorProfile[] = [
  {
    key: "bdcom_epon",
    brand: "BDCOM EPON",
    ponType: "epon",
    sysObjectIdPrefixes: ["1.3.6.1.4.1.3320.1.1"],
    powerConversion: "raw_times_factor",
    factor: 0.1,
  },
  {
    key: "bdcom_gpon",
    brand: "BDCOM GPON",
    ponType: "gpon",
    sysObjectIdPrefixes: ["1.3.6.1.4.1.3320.1.2"],
    powerConversion: "raw_times_factor",
    factor: 0.01,
  },
  {
    key: "vsol_epon",
    brand: "VSOL EPON",
    ponType: "epon",
    sysObjectIdPrefixes: ["1.3.6.1.4.1.37950.1.1"],
    powerConversion: "uw_to_dbm",
  },
  {
    key: "vsol_gpon",
    brand: "VSOL GPON",
    ponType: "gpon",
    sysObjectIdPrefixes: ["1.3.6.1.4.1.37950.1.2"],
    powerConversion: "raw_times_factor",
    factor: 0.01,
  },
  {
    key: "cdata_epon",
    brand: "C-Data EPON",
    ponType: "epon",
    sysObjectIdPrefixes: ["1.3.6.1.4.1.17409.1.1", "1.3.6.1.4.1.34592.1.1"],
    powerConversion: "raw_times_factor",
    factor: 0.01,
  },
  {
    key: "cdata_gpon",
    brand: "C-Data GPON",
    ponType: "gpon",
    sysObjectIdPrefixes: ["1.3.6.1.4.1.17409.1.2", "1.3.6.1.4.1.34592.1.2"],
    powerConversion: "raw_times_factor",
    factor: 0.01,
  },
  {
    key: "cdata_ecom_epon",
    brand: "C-Data/ECOM EPON",
    ponType: "epon",
    sysObjectIdPrefixes: ["1.3.6.1.4.1.17409.2"],
    powerConversion: "uw_to_dbm",
  },
  {
    key: "hsgq",
    brand: "HSGQ",
    ponType: "epon",
    sysObjectIdPrefixes: ["1.3.6.1.4.1.50224"],
    powerConversion: "raw_times_factor",
    factor: 0.01,
  },
  {
    key: "air_media_richerlink",
    brand: "Air Media / Richerlink",
    ponType: "epon",
    sysObjectIdPrefixes: ["1.3.6.1.4.1.45997", "1.3.6.1.4.1.40248"],
    powerConversion: "uw_to_dbm",
  },
  {
    key: "generic_if_mib",
    brand: "Generic IF-MIB",
    ponType: "generic",
    sysObjectIdPrefixes: [],
    powerConversion: "none",
  },
];

export function detectOltVendorProfile(sysObjectId: string | null | undefined): OltVendorProfile {
  if (sysObjectId) {
    const clean = sysObjectId.trim().replace(/^\./, "");
    for (const p of OLT_VENDOR_PROFILES) {
      if (p.sysObjectIdPrefixes.some((prefix) => clean.startsWith(prefix))) {
        return p;
      }
    }
  }
  return OLT_VENDOR_PROFILES[OLT_VENDOR_PROFILES.length - 1]!;
}

/**
 * Profile-driven optical power conversion with validity filtering:
 * values <= -45 dBm, >= +10 dBm, or 0 are invalid -> null.
 */
export function convertOpticalPower(raw: number | null | undefined, profile: OltVendorProfile): number | null {
  if (raw === null || raw === undefined || !Number.isFinite(raw) || raw === 0) return null;
  if (profile.powerConversion === "none") return null;

  let dbm: number;
  if (profile.powerConversion === "uw_to_dbm") {
    if (raw <= 0) return null;
    dbm = 10 * Math.log10(raw / 1000);
  } else {
    dbm = raw * (profile.factor ?? 1);
  }

  const rounded = Math.round(dbm * 100) / 100;
  if (rounded <= -45 || rounded >= 10 || rounded === 0) return null;
  return rounded;
}

export function isWeakOpticalSignal(status: string, rxPowerDbm: number | null): boolean {
  return status === "online" && rxPowerDbm !== null && rxPowerDbm < -27;
}

export type OltDownDiagnosis =
  | { causeKey: "power_off"; confidence: "confirmed" }
  | { causeKey: "fiber_cut"; confidence: "confirmed"; cutLocationHintMeters: number | null }
  | { causeKey: "fiber_cut_or_onu_fault"; confidence: "probable" }
  | { causeKey: "olt_pop_down"; confidence: "probable" }
  | { causeKey: "unknown"; confidence: "unknown" };

export interface OnuDiagnosticInput {
  oltReachable: boolean;
  onuStatus: "online" | "offline" | "los" | "dying_gasp";
  totalOnusOnPon: number;
  offlineNoDyingGaspOnPon: number;
  nearestOfflineDistanceMeters: number | null;
}

/**
 * Module 5: Down-cause diagnosis (never guess).
 */
export function diagnoseOltDownCause(input: OnuDiagnosticInput): OltDownDiagnosis {
  if (!input.oltReachable) {
    return { causeKey: "olt_pop_down", confidence: "probable" };
  }
  if (input.onuStatus === "dying_gasp") {
    return { causeKey: "power_off", confidence: "confirmed" };
  }
  if (
    input.totalOnusOnPon > 0 &&
    input.offlineNoDyingGaspOnPon >= 3 &&
    input.offlineNoDyingGaspOnPon / input.totalOnusOnPon >= 0.5
  ) {
    return {
      causeKey: "fiber_cut",
      confidence: "confirmed",
      cutLocationHintMeters: input.nearestOfflineDistanceMeters,
    };
  }
  if (input.onuStatus === "los") {
    return { causeKey: "fiber_cut_or_onu_fault", confidence: "probable" };
  }
  return { causeKey: "unknown", confidence: "unknown" };
}

const ONU_OUI_VENDORS: Record<string, string> = {
  "00:0F:E2": "H3C",
  "00:1B:21": "Intel",
  "00:E0:FC": "Huawei",
  "48:46:FB": "Huawei",
  "70:7B:E8": "Huawei",
  "80:B6:86": "Huawei",
  "D4:6A:A8": "Huawei",
  "00:19:C6": "ZTE",
  "20:89:86": "ZTE",
  "74:A7:EA": "ZTE",
  "CC:7B:35": "ZTE",
  "00:E0:0C": "BDCOM",
  "FC:FA:F7": "BDCOM",
  "C0:B1:01": "VSOL",
  "B4:4B:D6": "VSOL",
  "E0:67:B3": "C-Data",
  "1C:18:4A": "C-Data",
  "00:0A:C2": "FiberHome",
  "34:CD:6D": "FiberHome",
  "50:C7:BF": "TP-Link",
  "B0:BE:76": "TP-Link",
  "C8:3A:35": "Tenda",
  "00:1E:58": "D-Link",
  "78:45:58": "Ubiquiti",
  "30:B5:C2": "TP-Link",
  "00:1D:0F": "TP-Link",
  "44:94:FC": "Netlink",
  "84:79:73": "Netlink",
  "00:0E:5E": "Raisecom",
};

/** Identify ONU hardware vendor from MAC OUI prefix or serial prefix (never guesses). */
export function detectOnuVendorFromMac(macOrSerial: string | null | undefined): string {
  if (!macOrSerial) return "Unknown";
  const upper = macOrSerial.trim().toUpperCase();
  if (upper.startsWith("HWTC")) return "Huawei";
  if (upper.startsWith("ZTEG")) return "ZTE";
  if (upper.startsWith("VSOL")) return "VSOL";
  if (upper.startsWith("BDCM")) return "BDCOM";
  if (upper.startsWith("CDAT") || upper.startsWith("CDTC")) return "C-Data";
  if (upper.startsWith("FHTT")) return "FiberHome";
  const hex = upper.replace(/[^0-9A-F]/g, "");
  if (hex.length >= 6) {
    const oui = `${hex.slice(0, 2)}:${hex.slice(2, 4)}:${hex.slice(4, 6)}`;
    if (ONU_OUI_VENDORS[oui]) return ONU_OUI_VENDORS[oui]!;
  }
  return "Unknown";
}
