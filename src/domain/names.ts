const letterFolds: Readonly<Record<string, string>> = {
  ß: 'ss',
  ø: 'o',
  ł: 'l',
  æ: 'ae',
  œ: 'oe',
  đ: 'd',
  ð: 'd',
  ς: 'σ',
};

export const foldLetters = (text: string): string =>
  text.normalize('NFD').replace(/[̀-ͯ]+/g, '').toLowerCase();

/** A deterministic lookup and import ID key for party names and workstreams (#262). */
export const matchKey = (name: string): string =>
  foldLetters(name.trim().normalize('NFKC')).replace(/[ßøłæœđðς]/g, (letter) => letterFolds[letter]);

export const sameName = (a: string, b: string): boolean => matchKey(a) === matchKey(b);
