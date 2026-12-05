const collator = new Intl.Collator('en-US', { sensitivity: 'base' });
/** Compare the supplied span under the name rule without discarding any of it. */
export const compareNameText = (a: string, b: string): number =>
  collator.compare(a.normalize('NFKC'), b.normalize('NFKC'));

export const namesMatch = (a: string, b: string): boolean => compareNameText(a.trim(), b.trim()) === 0;

export const samePerson = (a: string | undefined, b: string | undefined): boolean =>
  a !== undefined && b !== undefined && namesMatch(a, b);

/** Choose one existing spelling for each group of names in this operation (#262). */
export function nameCanon(names: Iterable<string>): (name: string) => string {
  const ordered = [...new Set(Array.from(names, (name) => name.trim()).filter(Boolean))];
  ordered.sort((a, b) => compareNameText(a, b) || (a < b ? -1 : 1));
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
 * The party's part of a derived question id (#262): trim edge spaces, then use NFKD to unfold compatibility
 * forms such as ligatures, as NFKC does in `namesMatch`. Strip Latin and Greek accents, lowercase, and write ß as ss.
 * It joins no two names that `namesMatch` keeps apart (a Cyrillic "Й" from "И", a dotless "ı" from "i").
 * A spelling the rule joins by other means (ø and o, kana) gets its own id.
 */
export const partyIdPart = (name: string): string =>
  name.trim().normalize('NFKD').replace(ACCENT, '$1').toLowerCase().replaceAll('ß', 'ss');
