/**
 * Send-Money webhook matching. Order (spec §5): reference username → mobile → amount.
 * Ambiguity is never guessed: anything not uniquely matched goes to Unmatched Payments.
 */
export interface IncomingTransfer {
  reference?: string | null;
  senderMsisdn?: string | null;
  amountPaisa: number;
}

export interface MatchCandidate {
  clientId: string;
  pppoeUsername: string;
  phone: string; // E.164
  duePaisa: number;
}

export type MatchResult =
  | { kind: "matched"; clientId: string; by: "username" | "mobile" | "amount" }
  | { kind: "unmatched"; reason: "no_candidate" | "ambiguous"; step: "username" | "mobile" | "amount" | "none" };

/** 01712345678 / 8801712345678 / +8801712345678 → +8801712345678 */
export function normalizeBdPhone(raw: string): string | null {
  const digits = raw.replace(/[^\d]/g, "");
  let local: string;
  if (digits.startsWith("880") && digits.length === 13) local = digits.slice(2);
  else if (digits.startsWith("01") && digits.length === 11) local = digits;
  else return null;
  return `+88${local}`;
}

export function matchTransfer(t: IncomingTransfer, candidates: MatchCandidate[]): MatchResult {
  const ref = t.reference?.trim().toLowerCase();
  if (ref) {
    const hits = candidates.filter((c) => c.pppoeUsername.toLowerCase() === ref);
    if (hits.length === 1) return { kind: "matched", clientId: hits[0]!.clientId, by: "username" };
    if (hits.length > 1) return { kind: "unmatched", reason: "ambiguous", step: "username" };
  }
  const phone = t.senderMsisdn ? normalizeBdPhone(t.senderMsisdn) : null;
  if (phone) {
    const hits = candidates.filter((c) => c.phone === phone);
    if (hits.length === 1) return { kind: "matched", clientId: hits[0]!.clientId, by: "mobile" };
    if (hits.length > 1) return { kind: "unmatched", reason: "ambiguous", step: "mobile" };
  }
  const hits = candidates.filter((c) => c.duePaisa === t.amountPaisa && c.duePaisa > 0);
  if (hits.length === 1) return { kind: "matched", clientId: hits[0]!.clientId, by: "amount" };
  if (hits.length > 1) return { kind: "unmatched", reason: "ambiguous", step: "amount" };
  return { kind: "unmatched", reason: "no_candidate", step: "none" };
}

export type ReferenceMatch =
  | { kind: "matched"; clientId: string; by: "username" }
  | { kind: "unmatched"; reason: "no_reference" | "no_candidate" | "ambiguous"; step: "username" };

/**
 * Send Money rule: only the reference (PPPoE username or Client ID) identifies the client.
 * A missing or wrong reference is never guessed from the phone number or the amount.
 */
export function matchByReference(
  reference: string | null | undefined,
  candidates: { clientId: string; pppoeUsername: string | null; code: string | null }[],
): ReferenceMatch {
  const ref = reference?.trim().toLowerCase();
  if (!ref) return { kind: "unmatched", reason: "no_reference", step: "username" };
  const hits = new Set(
    candidates.filter((c) => c.pppoeUsername?.toLowerCase() === ref || c.code?.toLowerCase() === ref).map((c) => c.clientId),
  );
  if (hits.size === 1) return { kind: "matched", clientId: [...hits][0]!, by: "username" };
  return { kind: "unmatched", reason: hits.size > 1 ? "ambiguous" : "no_candidate", step: "username" };
}

/** Send Money above this many monthly bills is never credited without a staff member. */
export const AUTO_CREDIT_MAX_BILLS = 3;

/** `recentPaisa` = already credited automatically in the last 24 hours, so splitting a transfer does not help. */
export function exceedsAutoCreditLimit(amountPaisa: number, monthlyBillPaisa: number, recentPaisa = 0): boolean {
  return amountPaisa + recentPaisa > monthlyBillPaisa * AUTO_CREDIT_MAX_BILLS;
}
