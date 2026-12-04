/**
 * Module 8.5: Fake-SMS defence via Balance Chain.
 * Sender ID is only a filter, never proof.
 * Genuine only if: previous_balance + amount == new_balance (for cash-in/payment)
 * or previous_balance - amount == new_balance (for cash-out/send).
 */
export interface BalanceChainInput {
  expectedSenderId: string;
  actualSenderId: string;
  direction: "in" | "out";
  previousBalancePaisa: number;
  amountPaisa: number;
  statedNewBalancePaisa: number | null | undefined;
}

export function verifyBalanceChain(input: BalanceChainInput): { valid: true } | { valid: false; reasonKey: string } {
  if (input.actualSenderId.trim().toLowerCase() !== input.expectedSenderId.trim().toLowerCase()) {
    return { valid: false, reasonKey: "sender_id_mismatch" };
  }
  if (input.statedNewBalancePaisa === null || input.statedNewBalancePaisa === undefined) {
    return { valid: false, reasonKey: "missing_balance_in_sms" };
  }
  const expectedNew =
    input.direction === "in"
      ? input.previousBalancePaisa + input.amountPaisa
      : input.previousBalancePaisa - input.amountPaisa;
  if (expectedNew !== input.statedNewBalancePaisa) {
    return { valid: false, reasonKey: "balance_chain_mismatch" };
  }
  return { valid: true };
}
