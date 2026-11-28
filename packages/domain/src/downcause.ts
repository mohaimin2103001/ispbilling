/** Why is a client offline? Pure classifier; thresholds are tenant-tunable. */
export type DownCause =
  | "onu_power_off"
  | "fiber_cut_los"
  | "drop_fiber_los"
  | "olt_port_down"
  | "cable_unplugged"
  | "unknown";

export interface DownSignals {
  onuState: "online" | "los" | "dying_gasp" | "offline" | "unknown";
  ponPortUp: boolean;
  pppoeUp: boolean;
  /** how many other ONUs on the same PON went LOS within the correlation window */
  ponLosCount: number;
}

export const DOWN_CAUSE_BN: Record<DownCause, string> = {
  onu_power_off: "ONU-তে বিদ্যুৎ নেই",
  fiber_cut_los: "ফাইবার কাটা · LOS",
  drop_fiber_los: "ড্রপ ফাইবারে সমস্যা · LOS",
  olt_port_down: "OLT পোর্ট ডাউন",
  cable_unplugged: "ক্যাবল খোলা / রাউটার বন্ধ",
  unknown: "কারণ অজানা",
};

export function classifyDownCause(s: DownSignals, fiberCutThreshold = 3): DownCause {
  if (!s.ponPortUp) return "olt_port_down";
  if (s.onuState === "dying_gasp") return "onu_power_off";
  if (s.onuState === "los") return s.ponLosCount >= fiberCutThreshold ? "fiber_cut_los" : "drop_fiber_los";
  if (s.onuState === "online" && !s.pppoeUp) return "cable_unplugged";
  return "unknown";
}
