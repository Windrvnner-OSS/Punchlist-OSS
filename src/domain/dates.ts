const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** Month spellings accepted in spreadsheet cells, without changing the source token. */
export function monthNumber(word: string): number | undefined {
  const token = word.toLowerCase();
  if (token === 'sept') return 9;
  const index = MONTHS.findIndex((month) => {
    const name = month.toLowerCase();
    return token === name || token === name.slice(0, 3);
  });
  return index < 0 ? undefined : index + 1;
}

/** Read the shape separately from round-trip validation for memo display. */
export function parseYmdParts(value: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return match ? { year: +match[1], month: +match[2], day: +match[3] } : null;
}

export function isRealDate(value: string): boolean {
  const parts = parseYmdParts(value);
  if (!parts) return false;
  const { year, month, day } = parts;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Format selected components, retaining the numeric year spelling used by local dates and cells. */
export function formatYmd(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** "November 15, 2026", or the original text if it has no date shape. */
export function longDate(ymd: string): string {
  const date = parseYmdParts(ymd);
  return date ? `${MONTHS[date.month - 1]} ${date.day}, ${date.year}` : ymd;
}

/** "Nov 15", or "Nov 15, 2025" when today has a different year. */
export function shortDate(ymd: string, today: string): string {
  const date = parseYmdParts(ymd);
  if (!date) return ymd;
  const current = parseYmdParts(today);
  const year = current && current.year !== date.year ? `, ${date.year}` : '';
  return `${MONTHS[date.month - 1].slice(0, 3)} ${date.day}${year}`;
}

/** Excel's cutoff for a two-digit year typed in a cell. Four-digit years are literal. */
export function excelCellYear(digits: string): number {
  const year = Number(digits);
  if (digits.length === 4) return year;
  return year < 30 ? 2000 + year : 1900 + year;
}
