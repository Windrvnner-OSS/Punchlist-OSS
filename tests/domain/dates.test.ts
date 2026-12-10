import { expect, it } from 'vitest';
import {
  excelCellYear, formatYmd, isRealDate, longDate, monthNumber, parseYmdParts, shortDate,
} from '../../src/domain/dates';

const months = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

it('looks up only the existing ASCII month spellings, without trimming', () => {
  const casings = [
    (word: string) => word,
    (word: string) => word.toLowerCase(),
    (word: string) => word.toUpperCase(),
    (word: string) => word[0].toLowerCase() + word.slice(1).toUpperCase(),
  ];
  const spellings = months.flatMap((month, index) => [
    { word: month, number: index + 1 }, { word: month.slice(0, 3), number: index + 1 },
  ]).concat({ word: 'Sept', number: 9 });
  for (const { word, number } of spellings) {
    for (const casing of casings) {
      const token = casing(word);
      expect(monthNumber(token)).toBe(number);
      expect(monthNumber(` ${token}`)).toBeUndefined();
      expect(monthNumber(`${token} `)).toBeUndefined();
    }
  }
  for (const token of ['Janu', 'Sep t', 'SÉPT', 'Se\u0301pt', '']) {
    expect(monthNumber(token)).toBeUndefined();
  }
});

it('checks calendar boundaries across a full Gregorian cycle without changing the early-year gate', () => {
  for (let year = 1801; year <= 2200; year++) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    expect(isRealDate(`${year}-02-28`)).toBe(true);
    expect(isRealDate(`${year}-02-29`)).toBe(leap);
    expect(isRealDate(`${year}-02-30`)).toBe(false);
    expect(isRealDate(`${year}-04-31`)).toBe(false);
    expect(isRealDate(`${year}-00-01`)).toBe(false);
    expect(isRealDate(`${year}-01-00`)).toBe(false);
    expect(isRealDate(`${year}-13-01`)).toBe(false);
    expect(formatYmd(year, 2, 9)).toBe(`${year}-02-09`);
  }
  expect(isRealDate('0000-01-01')).toBe(false);
  expect(isRealDate('0099-12-31')).toBe(false);
  expect(isRealDate('0100-01-01')).toBe(true);
  expect(isRealDate('0996-02-29')).toBe(true);
  expect(formatYmd(100, 2, 9)).toBe('100-02-09');
  expect(isRealDate('2026-2-09')).toBe(false);
  expect(parseYmdParts('2026-02-30')).toEqual({ year: 2026, month: 2, day: 30 });
});

it('renders memo dates with the existing shape-only rules', () => {
  for (const [index, month] of months.entries()) {
    for (let day = 1; day <= 20; day++) {
      const date = `2026-${String(index + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const short = `${month.slice(0, 3)} ${day}`;
      expect(longDate(date)).toBe(`${month} ${day}, 2026`);
      expect(shortDate(date, '2026-12-01')).toBe(short);
      expect(shortDate(date, '2027-01-01')).toBe(`${short}, 2026`);
      expect(shortDate(date, 'not a date')).toBe(short);
    }
  }
  for (const text of ['', 'September 2', ' 2026-09-02']) {
    expect(longDate(text)).toBe(text);
    expect(shortDate(text, '2026-12-01')).toBe(text);
  }
  expect(longDate('2026-02-30')).toBe('February 30, 2026');
  expect(shortDate('2026-02-30', '')).toBe('Feb 30');
  expect(longDate('2026-13-01')).toBe('undefined 1, 2026');
  expect(() => shortDate('2026-13-01', '')).toThrow(TypeError);
});

it('uses the fixed spreadsheet year cutoff and takes four-digit tokens literally', () => {
  for (let year = 2000; year <= 2029; year++) {
    expect(excelCellYear(String(year).slice(2))).toBe(year);
  }
  for (let year = 1930; year <= 1999; year++) {
    expect(excelCellYear(String(year).slice(2))).toBe(year);
  }
  for (let year = 1900; year <= 2099; year++) {
    expect(excelCellYear(String(year))).toBe(year);
  }
  expect(excelCellYear('0095')).toBe(95);
});
