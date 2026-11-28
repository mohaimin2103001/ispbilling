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
