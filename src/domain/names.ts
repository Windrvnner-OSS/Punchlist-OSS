const displayOrder = new Intl.Collator('en-US', { sensitivity: 'base' });
const NON_ASCII = /[^\x00-\x7f]/;
const LETTER_RUN = /[\p{L}\p{M}]+/gu;
const ACCENTED_LETTER = /([\p{Script=Latin}\p{Script=Greek}])(?:(?=\p{M})\p{Diacritic})+/gu;

/** Only case and accents affect app name and typed text equality (#262, #1889). */
export function comparisonKey(text: string): string {
  if (!NON_ASCII.test(text)) return text.toLowerCase();
  // Canonical normalization applies only to letters and marks, not written punctuation such as Greek ;.
  return text.replace(LETTER_RUN, (run) =>
    run.normalize('NFD').replace(ACCENTED_LETTER, '$1').normalize('NFC')).toLowerCase();
}

export const namesMatch = (a: string, b: string): boolean => comparisonKey(a.trim()) === comparisonKey(b.trim());

export const samePerson = (a: string | undefined, b: string | undefined): boolean =>
  a !== undefined && b !== undefined && namesMatch(a, b);

const literalOrder = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;

/** Group by equality, then choose each group's first authored spelling in display order (#262, #1889). */
export function nameCanon(names: Iterable<string>): (name: string) => string {
  const representatives = new Map<string, string>();
  for (const name of names) {
    const spelling = name.trim();
    if (!spelling) continue;
    const key = comparisonKey(spelling);
    const first = representatives.get(key);
    if (first === undefined || (displayOrder.compare(spelling, first) || literalOrder(spelling, first)) < 0) {
      representatives.set(key, spelling);
    }
  }
  return (name) => representatives.get(comparisonKey(name.trim())) ?? name.trim();
}

/** Fields whose values match by name, not byte for byte (#262). */
export const isNameField = (field: string): boolean =>
  field === 'workstream' || field === 'askedBy' || field === 'respondedBy';

/** Derived question IDs use the same comparison key for the party name (#262, #1889). */
export const partyIdPart = (name: string): string => comparisonKey(name.trim());

const NAME_WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
export const nameWords = (text: string) => text.matchAll(NAME_WORD);
export const prepareNameWord = (word: string) => word.normalize('NFKC');
export const compareNameWords = displayOrder.compare;
