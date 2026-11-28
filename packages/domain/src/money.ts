/** Money is always integer paisa (৳1 = 100 paisa). Never floats. */
export type Paisa = number;

export function takaToPaisa(taka: number): Paisa {
  return Math.round(taka * 100);
}

/** Bangladeshi lakh/crore grouping: 12,34,567 */
function groupLakh(intPart: string): string {
  if (intPart.length <= 3) return intPart;
  const last3 = intPart.slice(-3);
  const rest = intPart.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",");
  return `${rest},${last3}`;
}

export function formatBDT(paisa: Paisa, opts: { decimals?: boolean } = {}): string {
  const neg = paisa < 0;
  const abs = Math.abs(paisa);
  const taka = Math.floor(abs / 100);
  const frac = abs % 100;
  const base = groupLakh(String(taka));
  const out = opts.decimals ? `${base}.${String(frac).padStart(2, "0")}` : base;
  return `${neg ? "-" : ""}৳${out}`;
}

const BN_DIGITS = ["০", "১", "২", "৩", "৪", "৫", "৬", "৭", "৮", "৯"];
export function toBanglaDigits(s: string): string {
  return s.replace(/\d/g, (d) => BN_DIGITS[Number(d)] ?? d);
}
