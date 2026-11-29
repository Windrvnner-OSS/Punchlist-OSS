export const MONTH_NAME = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?'
  + '|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const namedDates = (month: string, separator: string) => ({
  monthYear: new RegExp(`(?<!\\p{L})(${month})\\.?${separator}(\\d{4})(?!\\d)`, 'iu'),
  monthDayYear: new RegExp(
    `(?<!\\p{L})(${month})\\.?${separator}(\\d{1,2})(?:st|nd|rd|th)?,?${separator}(\\d{4})(?!\\d)`, 'iu',
  ),
  dayMonthYear: new RegExp(
    `(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?${separator}(${month})\\.?,?${separator}(\\d{4})(?!\\d)`, 'iu',
  ),
});
const filingDates = namedDates('\\p{L}{3,9}', ' ');
const reportingDates = namedDates(MONTH_NAME, '[-_. ]+');
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_WORD = new RegExp(`^${MONTH_NAME}$`, 'i');
export const monthOf = (word: string) => MONTH_WORD.test(word) ? MONTHS.indexOf(word.slice(0, 3).toLowerCase()) + 1 : 0;
const valid = (y: number, m: number, d: number) =>
  m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
const year = (y: string) => (y.length === 2 ? 2000 + +y : +y);
const iso = (y: number, m: number, d: number) =>
  `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

const foundDate = (match: RegExpExecArray, y: number, m: number, d: number, precision: 'day' | 'month' = 'day') => ({
  date: iso(y, m, d), start: match.index, end: match.index + match[0].length, precision,
});

function* calendarDates(name: string, named: ReturnType<typeof namedDates>) {
  let m = /(?<!\d)(\d{4})[-_. ]?(\d{2})[-_. ]?(\d{2})(?!\d)/.exec(name);
  if (m && valid(+m[1], +m[2], +m[3])) yield foundDate(m, +m[1], +m[2], +m[3]);
  m = /(?<!\d)(\d{1,2})[-_. ](\d{1,2})[-_. ](\d{4}|\d{2})(?!\d)/.exec(name);
  if (m) {
    const y = year(m[3]);
    if (valid(y, +m[1], +m[2])) yield foundDate(m, y, +m[1], +m[2]);
    else if (valid(y, +m[2], +m[1])) yield foundDate(m, y, +m[2], +m[1]);
  }
  m = named.monthDayYear.exec(name);
  if (m && valid(+m[3], monthOf(m[1]), +m[2])) yield foundDate(m, +m[3], monthOf(m[1]), +m[2]);
  m = named.dayMonthYear.exec(name);
  if (m && valid(+m[3], monthOf(m[2]), +m[1])) yield foundDate(m, +m[3], monthOf(m[2]), +m[1]);
  m = named.monthYear.exec(name);
  if (m && monthOf(m[1])) yield foundDate(m, +m[2], monthOf(m[1]), 1, 'month');
  m = /(?<!\d)(\d{4})[-_.](\d{2})(?!\d|[-_.]\d)/.exec(name);
  if (m && +m[2] >= 1 && +m[2] <= 12) yield foundDate(m, +m[1], +m[2], 1, 'month');
}

/** The date in a folder name, along with the position of the date within its name. */
export function dateIn(name: string) {
  const first = calendarDates(name, filingDates).next();
  return first.done ? null : first.value;
}

/** The date in a folder name, as YYYY-MM-DD (a month alone counts as its first day), or null. */
export const folderDate = (name: string): string | null => dateIn(name)?.date ?? null;

/** A label in a report title names the first date that follows it, in any accepted format. */
export function dateInReportTitle(name: string) {
  const dates = [...calendarDates(name, reportingDates)];
  return dates.sort((a, b) => a.start - b.start || b.end - a.end)[0] ?? null;
}

const SHORT_YEAR = '(\\d{2})(?!\\d)(?![\\s,-]*(?:19|20)\\d{2})';
const MONTH_YY = new RegExp(`\\b(${MONTH_NAME})\\.?[\\s-]${SHORT_YEAR}`);
const MARKED_MONTH_YY = new RegExp(`\\b(${MONTH_NAME})\\.?\\s*(?:['’]|-\\s*)${SHORT_YEAR}`);
const MM_YYYY = new RegExp(`(?<!\\b${MONTH_NAME}\\.?[\\s-])\\b(\\d{1,2})[-/]((?:19|20)\\d{2})\\b`);
const YYYY = '((?:19|20)\\d{2})';
const QUARTER = new RegExp(`\\b(?:q([1-4])[\\s-]*${YYYY}|${YYYY}[\\s-]*q([1-4]))\\b`);
const ORDINALS = ['first', 'second', 'third', 'fourth'];
const NAMED_QUARTER = /\b(?:quarter[ -]+([1-4])|(first|second|third|fourth)[ -]+quarter)\b/g;

/** Give explicit report-title quarter spellings the same form as Q1 2025. */
function quarterTitle(title: string): string {
  return title.replaceAll('.', ' ')
    .replace(/\bfy[\s-]*(\d{2}|\d{4})\b/g, (_, fiscal: string) => String(year(fiscal)))
    .replace(/\b([1-4])(?:st|nd|rd|th)[ -]+quarter\b/g, 'q$1')
    .replace(NAMED_QUARTER, (_, number: string | undefined, ordinal: string) =>
      `q${number ?? ORDINALS.indexOf(ordinal) + 1}`);
}

/** Read the period for core ordering. A known report cadence also permits report-title date formats (#432). */
export function periodDate(
  name: string, { twoDigitYear, cadence }: { twoDigitYear?: boolean; cadence?: string } = {},
): string {
  if (cadence === 'weekly') name = name.replace(/^week (?:of|ending)[\s:-]+/i, '');
  if (cadence === 'annual' || cadence === 'yearly') name = name.replace(/^(?:fiscal|calendar) year[\s:-]+/i, '');
  const found = cadence ? dateInReportTitle(name) : dateIn(name);
  const date = cadence && (found?.start !== 0 || found.end !== name.length) ? null : found;
  if (date?.precision === 'day' || (date && (!cadence || cadence === 'monthly'))) return date.date;
  if (cadence === 'daily' || cadence === 'weekly') return '';
  return namedPeriod(name, twoDigitYear, cadence);
}

/** Month, quarter, half-year and year expressions. */
function namedPeriod(name: string, twoDigitYear?: boolean, cadence?: string): string {
  let lower = name.toLowerCase();
  if (cadence) lower = lower.replaceAll('_', ' ');
  const matchPeriod = (pattern: RegExp, text = lower) => {
    const match = pattern.exec(text);
    return !cadence || match?.[0] === text ? match : null;
  };
  const shortMonth = twoDigitYear ? matchPeriod(MONTH_YY) : cadence === 'monthly' ? matchPeriod(MARKED_MONTH_YY) : null;
  const permitsMonth = !cadence || cadence === 'monthly';
  if (shortMonth && permitsMonth) return iso(year(shortMonth[2]), monthOf(shortMonth[1]), 1);
  const quarter = matchPeriod(QUARTER, cadence === 'quarterly' ? quarterTitle(lower) : lower);
  if (quarter && (!cadence || cadence === 'quarterly')) {
    return iso(Number(quarter[2] ?? quarter[3]), (Number(quarter[1] ?? quarter[4]) - 1) * 3 + 1, 1);
  }
  const half = matchPeriod(/\bh([12])[\s-]*((?:19|20)\d{2})\b/);
  if (half && !cadence) {
    return iso(Number(half[2]), half[1] === '1' ? 1 : 7, 1);
  }
  const month = matchPeriod(MM_YYYY);
  if (permitsMonth && month && +month[1] >= 1 && +month[1] <= 12) return iso(+month[2], +month[1], 1);
  if (cadence && cadence !== 'annual' && cadence !== 'yearly') return '';
  const annual = matchPeriod(/\bfy\s?((?:19|20)?\d{2})\b/) ?? matchPeriod(/\b((?:19|20)\d{2})\b/);
  return annual ? iso(year(annual[1]), 12, 31) : '';
}
