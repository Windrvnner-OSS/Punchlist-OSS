import { formatYmd, isRealDate, monthNumber } from '../domain/dates';

export type RoomDateOrder = 'mdy' | 'dmy';
export type RoomDates = { order: RoomDateOrder; lastCompactYear: number | null };
interface DateSpan {
  start: number;
  end: number;
  precision: 'day' | 'month';
}
interface DateReadings extends DateSpan {
  neutral?: string;
  mdy?: string;
  dmy?: string;
}

// Task 8 measures false dates at the provisional compact-year boundaries.
const PROVISIONAL_FIRST_COMPACT_YEAR = 1990;
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?'
  + '|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const MONTH_DAY = new RegExp(
  `(?<!\\p{L})${MONTH}\\.? +(\\d{1,2})(?:st|nd|rd|th)?,? +(\\d{4})(?!\\d)`, 'giu',
);
const DAY_MONTH = new RegExp(
  `(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)? +${MONTH}\\.?,? +(\\d{4})(?!\\d)`, 'giu',
);
const MONTH_YEAR = new RegExp(`(?<!\\p{L})${MONTH}\\.? +(\\d{4})(?!\\d)`, 'giu');

function validDate(year: number, month: number, day: number): string | undefined {
  const date = formatYmd(year, month, day);
  return isRealDate(date) ? date : undefined;
}

function neutral(year: number, month: number, day: number): Pick<DateReadings, 'neutral'> {
  return { neutral: validDate(year, month, day) };
}

function ordered(first: number, second: number, year: number): Pick<DateReadings, 'mdy' | 'dmy'> {
  return { mdy: validDate(year, first, second), dmy: validDate(year, second, first) };
}

function compact(run: string, lastYear: number) {
  const inRange = (year: number) => year >= PROVISIONAL_FIRST_COMPACT_YEAR && year <= lastYear;
  const leading = +run.slice(0, 4);
  const trailing = +run.slice(4);
  const ymd = inRange(leading) ? validDate(leading, +run.slice(4, 6), +run.slice(6)) : undefined;
  if (ymd) return { neutral: ymd };
  return inRange(trailing) ? ordered(+run.slice(0, 2), +run.slice(2, 4), trailing) : {};
}

/** Read complete dates first so a numbered prefix cannot take a two-digit year from one. */
export function writtenDates(text: string, lastCompactYear: number | null): DateReadings[] {
  const dates: DateReadings[] = [];
  function add(
    pattern: RegExp, read: (match: RegExpMatchArray) => Omit<DateReadings, keyof DateSpan>,
    precision: DateSpan['precision'] = 'day',
  ) {
    for (const match of text.matchAll(pattern)) {
      const start = match.index!;
      const end = start + match[0].length;
      if (dates.some((date) => date.start < end && start < date.end)) continue;
      const readings = read(match);
      if (readings.neutral || readings.mdy || readings.dmy) dates.push({ ...readings, start, end, precision });
    }
  }
  add(/(?<!\d)(\d{4})([-_./ ])(\d{1,2})\2(\d{1,2})(?!\d)/g, (m) => neutral(+m[1], +m[3], +m[4]));
  if (lastCompactYear !== null) add(/(?<!\d)(\d{8})(?!\d)/g, (m) => compact(m[1], lastCompactYear));
  add(/(?<!\d)(\d{1,2})([-_./ ])(\d{1,2})\2(\d{4})(?!\d)/g, (m) => ordered(+m[1], +m[3], +m[4]));
  add(MONTH_DAY, (m) => neutral(+m[3], monthNumber(m[1]) ?? 0, +m[2]));
  add(DAY_MONTH, (m) => neutral(+m[3], monthNumber(m[2]) ?? 0, +m[1]));
  add(MONTH_YEAR, (m) => neutral(+m[2], monthNumber(m[1]) ?? 0, 1), 'month');
  add(/(?<!\d)(\d{4})[-_.](\d{2})(?!\d|[-_.]\d)/g, (m) => neutral(+m[1], +m[2], 1), 'month');
  add(/(?<!\d)(\d{1,2})([-_./ ])(\d{1,2})\2(\d{2})(?!\d)/g, (m) => ordered(+m[1], +m[3], 2000 + +m[4]));
  return dates;
}

export function resolvedDate(readings: DateReadings, order: RoomDateOrder): string {
  return (readings.neutral ?? readings[order] ?? readings.mdy ?? readings.dmy)!;
}

/** The preferred date and its exact span in a single path component or written source. */
export function dateIn(name: string, { order, lastCompactYear }: RoomDates) {
  const readings = writtenDates(name, lastCompactYear);
  const first = readings[0];
  if (!first) return null;
  const { start, end, precision } = first;
  return { date: resolvedDate(first, order), start, end, precision, withoutDate: removeDates(name, readings) };
}

export function withoutDates(text: string, lastCompactYear: number | null): string {
  return removeDates(text, writtenDates(text, lastCompactYear)).trim();
}

function removeDates(text: string, dates: DateSpan[]): string {
  dates.sort((left, right) => right.start - left.start);
  for (const { start, end } of dates) text = text.slice(0, start) + text.slice(end);
  return text;
}
