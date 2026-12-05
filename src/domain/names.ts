// Search collation keeps letter prefixes in order even for scripts with visual-order vowels (such as Thai).
const collator = new Intl.Collator('en-US', { sensitivity: 'base', usage: 'search' });
const NAME_WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;

export const nameWords = (text: string) => text.matchAll(NAME_WORD);

export const prepareNameWord = (word: string) => word.normalize('NFKC');
export const compareNameWords = collator.compare;

const compareNameText = (a: string, b: string): number =>
  compareNameWords(prepareNameWord(a), prepareNameWord(b));

const literalOrder = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;

function* nameParts(name: string) {
  let end = 0;
  for (const { 0: word, index } of nameWords(name)) {
    yield name.slice(end, index);
    yield word;
    end = index + word.length;
  }
  yield name.slice(end);
}

/** Compare letters under the name rule and each intervening separator as written (#1889). */
function compareNames(a: string, b: string) {
  const left = nameParts(a);
  const right = nameParts(b);
  let word = false;
  while (true) {
    const x = left.next();
    const y = right.next();
    if (x.done) return y.done ? 0 : -1;
    if (y.done) return 1;
    const compared = word ? compareNameText(x.value, y.value) : literalOrder(x.value, y.value);
    if (compared) return compared;
    word = !word;
  }
}

export const namesMatch = (a: string, b: string): boolean => compareNames(a.trim(), b.trim()) === 0;

export const samePerson = (a: string | undefined, b: string | undefined): boolean =>
  a !== undefined && b !== undefined && namesMatch(a, b);

/** Choose one existing spelling for each group of names in this operation (#262). */
export function nameCanon(names: Iterable<string>): (name: string) => string {
  const ordered = [...new Set(Array.from(names, (name) => name.trim()).filter(Boolean))];
  ordered.sort((a, b) => compareNames(a, b) || literalOrder(a, b));
  const representatives = new Map<string, string>();
  let first = '';
  for (const name of ordered) {
    if (!first || !namesMatch(first, name)) first = name;
    representatives.set(name, first);
  }
  return (name) => representatives.get(name.trim()) ?? name.trim();
}

/** The spreadsheet fields that hold party names or workstreams (#262). */
export const isNameField = (field: string): boolean =>
  field === 'askedBy' || field === 'respondedBy' || field === 'workstream';

/** An accent on a Latin or Greek letter: the combining marks the collator ignores there, and no other mark. */
const ACCENT = /([\p{Script=Latin}\p{Script=Greek}])[\u0300-\u0362]+/gu;

/**
 * The party's part of a derived ID (#262, #1889). Fold letters without altering separators or creating new ones.
 * A spelling the name rule joins by other means (ø and o, kana) may get its own ID.
 */
export const partyIdPart = (name: string): string => name.trim().replace(NAME_WORD, (word) => {
  const folded = word.normalize('NFKD').replace(ACCENT, '$1').toLowerCase().replaceAll('ß', 'ss');
  const stillOneWord = nameWords(folded).next().value?.[0] === folded;
  return stillOneWord && compareNameText(word, folded) === 0 ? folded : word;
});
