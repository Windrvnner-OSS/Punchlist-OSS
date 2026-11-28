/** Date expressions used in document paths and to order a core series. */
export const MONTH_NAME = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?'
  + '|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_WORD = new RegExp(`^${MONTH_NAME}$`, 'i');
export const monthNumber = (word: string) => MONTHS.indexOf(word.slice(0, 3).toLowerCase()) + 1;
const monthOf = (word: string) => MONTH_WORD.test(word) ? monthNumber(word) : 0;

const valid = (year: number, month: number, day: number) =>
  month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
const yearNumber = (year: string) => year.length === 2 ? 2000 + Number(year) : Number(year);
const pad = (value: number) => String(value).padStart(2, '0');
const iso = (year: number, month: number, day: number) => `${year}-${pad(month)}-${pad(day)}`;

/** A folder date as YYYY-MM-DD. A month alone counts as its first day. */
export function folderDate(name: string): string | null {
  let match = /(?:^|\D)(\d{4})[-_. ]?(\d{2})[-_. ]?(\d{2})(?!\d)/.exec(name);
  if (match && valid(+match[1], +match[2], +match[3])) return iso(+match[1], +match[2], +match[3]);
  match = /(?:^|\D)(\d{1,2})[-_. ](\d{1,2})[-_. ](\d{4}|\d{2})(?!\d)/.exec(name);
  if (match) {
    const year = yearNumber(match[3]);
    if (valid(year, +match[1], +match[2])) return iso(year, +match[1], +match[2]);
    if (valid(year, +match[2], +match[1])) return iso(year, +match[2], +match[1]);
  }
  match = /(?:^|[^\p{L}])(\p{L}{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})(?!\d)/iu.exec(name);
  if (match && valid(+match[3], monthOf(match[1]), +match[2])) {
    return iso(+match[3], monthOf(match[1]), +match[2]);
  }
  match = /(?:^|\D)(\d{1,2})(?:st|nd|rd|th)? (\p{L}{3,9})\.?,? (\d{4})(?!\d)/iu.exec(name);
  if (match && valid(+match[3], monthOf(match[2]), +match[1])) {
    return iso(+match[3], monthOf(match[2]), +match[1]);
  }
  match = /(?:^|[^\p{L}])(\p{L}{3,9})\.? (\d{4})(?!\d)/iu.exec(name);
  if (match && monthOf(match[1])) return iso(+match[2], monthOf(match[1]), 1);
  match = /(?:^|\D)(\d{4})[-_.](\d{2})(?!\d|[-_.]\d)/.exec(name);
  if (match && +match[2] >= 1 && +match[2] <= 12) return iso(+match[1], +match[2], 1);
  return null;
}

const MONTH_YY = new RegExp(`\\b(${MONTH_NAME})\\.?[\\s-](\\d{2})(?!\\d)(?![\\s,-]*(?:19|20)\\d{2})`);
const MM_YYYY = new RegExp(`(?<!\\b${MONTH_NAME}\\.?[\\s-])\\b(\\d{1,2})[-/]((?:19|20)\\d{2})\\b`);
const QUARTER = /\b(?:q([1-4])[\s-]*((?:19|20)\d{2})|((?:19|20)\d{2})[\s-]*q([1-4]))\b/;

/** A named period's date for ordering a series. */
export function periodDate(name: string, twoDigitYear = false): string {
  const date = folderDate(name);
  if (date) return date;
  const shortMonth = twoDigitYear ? MONTH_YY.exec(name) : null;
  if (shortMonth) return iso(yearNumber(shortMonth[2]), monthNumber(shortMonth[1]), 1);
  const quarter = QUARTER.exec(name);
  if (quarter) return iso(+(quarter[2] ?? quarter[3]), (+(quarter[1] ?? quarter[4]) - 1) * 3 + 1, 1);
  const half = /\bh([12])[\s-]*((?:19|20)\d{2})\b/.exec(name);
  if (half) return iso(+half[2], half[1] === '1' ? 1 : 7, 1);
  const month = MM_YYYY.exec(name);
  if (month && +month[1] >= 1 && +month[1] <= 12) return iso(+month[2], +month[1], 1);
  const annual = /\bfy\s?((?:19|20)?\d{2})\b/.exec(name) ?? /\b((?:19|20)\d{2})\b/.exec(name);
  return annual ? iso(yearNumber(annual[1]), 12, 31) : '';
}
