import { lookupBangladeshMacVendor } from "./oui-bd.js";

/**
 * Module 5 / §4.3 — OLT / ONU Vendor Profiles, Optical Power Conversion, RX Colours, and Down-Cause Diagnosis.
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
    sysObjectIdPrefixes: ["1.3.6.1.4.1.3320.1.1", "1.3.6.1.4.1.3320"],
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
    sysObjectIdPrefixes: ["1.3.6.1.4.1.37950.1.1", "1.3.6.1.4.1.37950"],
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
    sysObjectIdPrefixes: ["1.3.6.1.4.1.17409.1.1", "1.3.6.1.4.1.34592.1.1", "1.3.6.1.4.1.17409", "1.3.6.1.4.1.34592"],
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
    key: "corelink_epon",
    brand: "Corelink EPON",
    ponType: "epon",
    sysObjectIdPrefixes: ["1.3.6.1.4.1.25355"],
    powerConversion: "raw_times_factor",
    factor: 0.01,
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
    let best: OltVendorProfile | null = null;
    let bestLen = 0;
    for (const p of OLT_VENDOR_PROFILES) {
      for (const prefix of p.sysObjectIdPrefixes) {
        if ((clean === prefix || clean.startsWith(`${prefix}.`)) && prefix.length > bestLen) {
          best = p;
          bestLen = prefix.length;
        }
      }
    }
    if (best) return best;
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

export type RxPowerGrade = "good" | "weak" | "bad" | "too_strong" | "unknown";

/**
 * §4.3 RX power colours:
 * - -12 to -24 dBm: good (green)
 * - -24 to -27 dBm: weak (yellow warning)
 * - Below -27 dBm: bad (red)
 * - Above -12 dBm (> -12): too_strong (yellow warning)
 * - 0, <= -45, >= 10, null: unknown ("—")
 */
export function classifyRxPower(status: string, rxPowerDbm: number | null): RxPowerGrade {
  if (rxPowerDbm === null || rxPowerDbm === 0 || rxPowerDbm <= -45 || rxPowerDbm >= 10) {
    return "unknown";
  }
  if (status === "offline" || status === "los" || status === "dying_gasp" || status === "unknown") {
    return "unknown";
  }
  if (rxPowerDbm > -12) return "too_strong";
  if (rxPowerDbm >= -24) return "good";
  if (rxPowerDbm >= -27) return "weak";
  return "bad";
}

export function isWeakOpticalSignal(status: string, rxPowerDbm: number | null): boolean {
  const grade = classifyRxPower(status, rxPowerDbm);
  return grade === "weak" || grade === "bad" || grade === "too_strong";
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

/** Identify ONU hardware vendor from MAC OUI prefix or serial prefix (BD table; returns "Unknown" when unmatched). */
export function detectOnuVendorFromMac(macOrSerial: string | null | undefined): string {
  return lookupBangladeshMacVendor(macOrSerial) ?? "Unknown";
}
