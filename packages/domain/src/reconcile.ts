/**
 * Desired-state reconciliation: billing is the truth, the router converges to it.
 * Pure function — the network daemon executes the plan.
 */
export interface DesiredUser {
  username: string;
  profile: string;
  disabled: boolean; // expired / locked in billing
  /** true once we have created it on this router at least once */
  everSynced: boolean;
  /** trashed clients are never part of desired state */
}

export interface ActualSecret {
  username: string;
  profile: string;
  disabled: boolean;
  comment: string; // managed secrets carry "isp:<clientCode>:<version>"
}

export type Op =
  | { type: "create"; username: string; autoHeal: boolean }
  | { type: "set_profile"; username: string; from: string; to: string }
  | { type: "disable"; username: string }
  | { type: "enable"; username: string };

export interface PlanOptions {
  autoHeal: boolean;
  maxDisableAbs?: number; // default 20
  maxDisablePct?: number; // default 0.05
}

export interface Plan {
  ops: Op[];
  /** managed users missing on router that were NOT recreated because auto-heal is off */
  missingNotHealed: string[];
  /** router secrets we do not manage — never touched, offered for import */
  unmanaged: string[];
  breaker: { tripped: boolean; reason?: string };
}

export const isManaged = (s: ActualSecret) => s.comment.startsWith("isp:");

export function planReconcile(desired: DesiredUser[], actual: ActualSecret[], opts: PlanOptions): Plan {
  const maxAbs = opts.maxDisableAbs ?? 20;
  const maxPct = opts.maxDisablePct ?? 0.05;
  const managed = new Map(actual.filter(isManaged).map((s) => [s.username, s]));
  const unmanaged = actual.filter((s) => !isManaged(s)).map((s) => s.username);

  const ops: Op[] = [];
  const missingNotHealed: string[] = [];

  for (const d of desired) {
    const a = managed.get(d.username);
    if (!a) {
      const isHeal = d.everSynced;
      if (isHeal && !opts.autoHeal) {
        missingNotHealed.push(d.username);
        continue;
      }
      ops.push({ type: "create", username: d.username, autoHeal: isHeal });
      continue;
    }
    if (a.profile !== d.profile) ops.push({ type: "set_profile", username: d.username, from: a.profile, to: d.profile });
    if (d.disabled && !a.disabled) ops.push({ type: "disable", username: d.username });
    if (!d.disabled && a.disabled) ops.push({ type: "enable", username: d.username });
  }

  const disables = ops.filter((o) => o.type === "disable").length;
  const limit = Math.max(maxAbs, Math.ceil(desired.length * maxPct));
  const tripped = disables > limit;
  return {
    ops,
    missingNotHealed,
    unmanaged,
    breaker: tripped
      ? { tripped, reason: `${disables} disables exceeds safety limit ${limit}; confirmation required` }
      : { tripped: false },
  };
}
