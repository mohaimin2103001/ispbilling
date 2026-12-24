type Cell = string | number | null | undefined;

/** A cell that starts with = + - @ would run as a formula in Excel, so it is kept as text. Phone numbers and amounts stay as they are. */
const cell = (v: Cell) => {
  const s = String(v ?? "");
  return `"${(/^[=+\-@\t\r]/.test(s) && !/^[+-]?[\d.]+$/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
};

export const csvText = (rows: Cell[][]) => rows.map((r) => r.map(cell).join(",")).join("\r\n");

/** Saves rows as a CSV that Excel opens with Bangla letters intact. */
export function downloadCsv(name: string, rows: Cell[][]) {
  const url = URL.createObjectURL(new Blob(["\uFEFF", csvText(rows)], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `${name}-${new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}
