const displayOrder = new Intl.Collator('en-US', { sensitivity: 'base' });
const NON_ASCII = /[^\x00-\x7f]/;
const OUTSIDE_LATIN_1 = /[^\x00-\xff]/;
const LATIN_1_ACCENTS = /[\u0300-\u036f]/g;
const LETTER_RUN = /[\p{L}\p{M}]+/gu;
const ACCENTED_LETTER = /([\p{Script=Latin}\p{Script=Greek}])(?:(?=\p{M})\p{Diacritic})+/gu;
const CYRILLIC_CLUSTER = /\p{Script=Cyrillic}\p{M}*/gu;

function foldLetterRun(run: string): string {
  return run.normalize('NFD')
    .replace(ACCENTED_LETTER, '$1')
    .normalize('NFC')
    // Recompose distinct letters such as Ѓ before removing standalone Cyrillic stress marks (#1889).
    .replace(CYRILLIC_CLUSTER, (cluster) => cluster.replaceAll('\u0301', ''));
}

/** Only case and accents affect app name and typed text equality (#262, #1889). */
export function comparisonKey(text: string): string {
  if (!NON_ASCII.test(text)) return text.toLowerCase();
  // Latin-1 only decomposes accented letters, so it needs no per-letter script checks (#1889).
  if (!OUTSIDE_LATIN_1.test(text)) return text.normalize('NFD').replace(LATIN_1_ACCENTS, '').toLowerCase();
  // Canonical normalization applies only to letters and marks, not written punctuation such as Greek ;.
  // The same sigma gets the same key at the end of a query and inside a matched word (#1889).
  return text.replace(LETTER_RUN, foldLetterRun).toLowerCase().replaceAll('ς', 'σ');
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
