export const MONTH_NAME = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?'
  + '|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const namedDates = (separator: string) => ({
  monthYear: new RegExp(`(?<!\\p{L})(${MONTH_NAME})\\.?${separator}(\\d{4})(?!\\d)`, 'iu'),
  monthDayYear: new RegExp(
    `(?<!\\p{L})(${MONTH_NAME})\\.?${separator}(\\d{1,2})(?:st|nd|rd|th)?,?${separator}(\\d{4})(?!\\d)`, 'iu',
  ),
  dayMonthYear: new RegExp(
    `(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?${separator}(${MONTH_NAME})\\.?,?${separator}(\\d{4})(?!\\d)`, 'iu',
  ),
});
const filingDates = namedDates(' ');
const reportingDates = namedDates('[-_. ]+');
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_WORD = new RegExp(`^${MONTH_NAME}$`, 'i');
const monthOf = (word: string) => MONTH_WORD.test(word) ? MONTHS.indexOf(word.slice(0, 3).toLowerCase()) + 1 : 0;
const valid = (y: number, m: number, d: number) =>
  m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
const year = (y: string) => (y.length === 2 ? 2000 + +y : +y);
const iso = (y: number, m: number, d: number) =>
  `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

const foundDate = (match: RegExpExecArray, y: number, m: number, d: number) => ({
  date: iso(y, m, d), start: match.index, end: match.index + match[0].length,
});

/** The date in a folder name, along with the position of the date within its name. */
export function dateIn(name: string, named = filingDates) {
  let m = /(?<!\d)(\d{4})[-_. ]?(\d{2})[-_. ]?(\d{2})(?!\d)/.exec(name);
  if (m && valid(+m[1], +m[2], +m[3])) return foundDate(m, +m[1], +m[2], +m[3]);
  m = /(?<!\d)(\d{1,2})[-_. ](\d{1,2})[-_. ](\d{4}|\d{2})(?!\d)/.exec(name);
  if (m) {
    const y = year(m[3]);
    if (valid(y, +m[1], +m[2])) return foundDate(m, y, +m[1], +m[2]);
    if (valid(y, +m[2], +m[1])) return foundDate(m, y, +m[2], +m[1]);
  }
  m = named.monthDayYear.exec(name);
  if (m && valid(+m[3], monthOf(m[1]), +m[2])) return foundDate(m, +m[3], monthOf(m[1]), +m[2]);
  m = named.dayMonthYear.exec(name);
  if (m && valid(+m[3], monthOf(m[2]), +m[1])) return foundDate(m, +m[3], monthOf(m[2]), +m[1]);
  m = named.monthYear.exec(name);
  if (m && monthOf(m[1])) return foundDate(m, +m[2], monthOf(m[1]), 1);
  m = /(?<!\d)(\d{4})[-_.](\d{2})(?!\d|[-_.]\d)/.exec(name);
  if (m && +m[2] >= 1 && +m[2] <= 12) return foundDate(m, +m[1], +m[2], 1);
  return null;
}

/** The date in a folder name, as YYYY-MM-DD (a month alone counts as its first day), or null. */
export const folderDate = (name: string): string | null => dateIn(name)?.date ?? null;

const MONTH_YY = new RegExp(
  `\\b(${MONTH_NAME})\\.?([\\s-]*['’]|[\\s-]+)(\\d{2})(?!\\d)(?![\\s,-]*(?:19|20)\\d{2})`,
);
const MM_YYYY = new RegExp(`(?<!\\b${MONTH_NAME}\\.?[\\s-])\\b(\\d{1,2})[-/]((?:19|20)\\d{2})\\b`);
const YYYY = '((?:19|20)\\d{2})';
const QUARTER = new RegExp(`\\b(?:q([1-4])[\\s-]*(?:fy\\s*)?${YYYY}|(?:fy\\s*)?${YYYY}[\\s-]*q([1-4]))\\b`);
/** The calendar period explicitly named in a record or folder, shared with core-series ordering. */
export function periodDate(
  name: string, options: { twoDigitYear?: boolean; markedShortYear?: boolean; yearMayBePeriod?: boolean } = {},
): string {
  const { twoDigitYear, markedShortYear, yearMayBePeriod = true } = options;
  const date = dateIn(name, reportingDates)?.date;
  if (date) return date;
  const lower = name.toLowerCase().replaceAll('_', ' ');
  const shortMonth = twoDigitYear || markedShortYear ? MONTH_YY.exec(lower) : null;
  if (shortMonth && (twoDigitYear || /[-'’]/.test(shortMonth[2]))) {
    return iso(year(shortMonth[3]), monthOf(shortMonth[1]), 1);
  }
  const quarter = QUARTER.exec(lower.replace(/\bfy[\s-]*(\d{2})\b/g, 'fy20$1'));
  if (quarter) return iso(Number(quarter[2] ?? quarter[3]), (Number(quarter[1] ?? quarter[4]) - 1) * 3 + 1, 1);
  const half = /\bh([12])[\s-]*((?:19|20)\d{2})\b/.exec(lower);
  if (half) return iso(Number(half[2]), half[1] === '1' ? 1 : 7, 1);
  const month = MM_YYYY.exec(lower);
  if (month && +month[1] >= 1 && +month[1] <= 12) return iso(+month[2], +month[1], 1);
  if (!yearMayBePeriod) return '';
  const annual = /\bfy\s?((?:19|20)?\d{2})\b/.exec(lower) ?? /\b((?:19|20)\d{2})\b/.exec(lower);
  return annual ? iso(year(annual[1]), 12, 31) : '';
}
