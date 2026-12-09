/**
 * Part 2 — Client ID series & reseller prefix generator.
 * Pure, deterministic helpers shared across backend and UI preview.
 */

export function formatClientIdFromBase(base: string, serial: number): string {
  const clean = (base || "100").trim() || "100";
  const m = clean.match(/^(.*?)(\d+)$/);
  if (!m) {
    // Non-numeric ending (e.g. "ANQ" -> ANQ1, ANQ2; "890@" -> 890@1)
    return `${clean}${serial}`;
  }
  const prefix = m[1] ?? "";
  const digits = m[2]!;
  if (/^0+$/.test(digits)) {
    // All-zero suffix e.g. "FM00" -> pad width = digits.length + 1 (001..010..100, then 1000)
    const width = digits.length + 1;
    const padded = serial < 10 ** width ? String(serial).padStart(width, "0") : String(serial);
    return `${prefix}${padded}`;
  }
  // Numeric suffix e.g. "100" -> 1001..1010, or "H100" -> H1001..H1002
  const numericStart = Number(digits) * 10;
  return `${prefix}${numericStart + serial}`;
}

/**
 * Generates a unique alphabetic prefix for a Reseller / Sub-Reseller from their name
 * (or custom ASCII name when the display name uses non-Latin script such as Bangla).
 * Example: "Himel" -> "H"; next "Hasan" when "H" is taken -> "HS".
 */
export function generateResellerPrefix(name: string, takenPrefixes: Set<string>): string {
  const normalizedTaken = new Set(Array.from(takenPrefixes, (p) => p.toUpperCase()));
  const rawLetters = (name || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  const letters = rawLetters.replace(/[^A-Z]/g, "");
  const chars = letters.length > 0 ? letters : rawLetters;

  if (!chars) {
    for (let i = 1; i < 10_000; i++) {
      const candidate = `R${i}`;
      if (!normalizedTaken.has(candidate)) return candidate;
    }
    return `R${Date.now()}`;
  }

  const first = chars[0]!;
  if (!normalizedTaken.has(first)) return first;

  // Try first letter + subsequent consonants, then first letter + subsequent chars
  const consonants: string[] = [];
  const others: string[] = [];
  for (let i = 1; i < chars.length; i++) {
    const ch = chars[i]!;
    if ("AEIOU".includes(ch)) others.push(ch);
    else consonants.push(ch);
  }
  for (const ch of [...consonants, ...others]) {
    const candidate = `${first}${ch}`;
    if (!normalizedTaken.has(candidate)) return candidate;
  }

  // Try progressive prefixes from chars (2, 3, ... len)
  for (let len = 2; len <= chars.length; len++) {
    const candidate = chars.slice(0, len);
    if (!normalizedTaken.has(candidate)) return candidate;
  }

  // Fallback with numeric suffix
  for (let n = 2; n < 10_000; n++) {
    const candidate = `${chars.slice(0, Math.min(2, chars.length))}${n}`;
    if (!normalizedTaken.has(candidate)) return candidate;
  }
  return `${first}${Date.now()}`;
}

export function buildResellerBaseSeries(prefix: string, resellerStart?: string | null): string {
  const cleanPrefix = (prefix || "R").trim().toUpperCase();
  const cleanStart = (resellerStart || "").trim();
  if (!cleanStart) return `${cleanPrefix}100`;
  if (cleanStart.toUpperCase().startsWith(cleanPrefix)) return cleanStart;
  return `${cleanPrefix}${cleanStart}`;
}
