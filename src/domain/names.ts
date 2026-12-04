/**
 * The one rule for matching a party name (Submitted by, Responded by) or a workstream (#262): capitals, accents and
 * invisible format characters are ignored and inner spaces count. Only matching uses it: stored and shown text never
 * changes. The key stands for the same equality as the control file's `same` (src/control.ts): the collator treats
 * these letters as their base letter, and a collator cannot give the stable lookup key that import ids need.
 */
const baseLetters: Readonly<Record<string, string>> = {
  ß: 'ss',
  ø: 'o',
  ł: 'l',
  ħ: 'h',
  æ: 'ae',
  œ: 'oe',
  đ: 'd',
  ð: 'd',
  ς: 'σ',
  '’': "'",
  '‘': "'",
};
const BASE_LETTER = /[ßøłħæœđðς’‘]/g;
/** combining marks (accents, Hebrew and Arabic points) and invisible format characters such as a soft hyphen */
const IGNORED = /[\p{Mn}\p{Cf}]+/gu;

export const matchKey = (name: string): string =>
  name.trim().normalize('NFKC').normalize('NFD').replace(IGNORED, '').toLowerCase()
    .replace(BASE_LETTER, (letter) => baseLetters[letter]);

export const sameName = (a: string, b: string): boolean => matchKey(a) === matchKey(b);
