const collator = new Intl.Collator('en-US', { sensitivity: 'base' });
const compare = (a: string, b: string) => collator.compare(a.normalize('NFKC'), b.normalize('NFKC'));

export const namesMatch = (a: string, b: string): boolean => compare(a.trim(), b.trim()) === 0;

/** Choose one existing spelling for each group of names in this operation (#262). */
export function nameCanon(names: Iterable<string>): (name: string) => string {
  const ordered = [...new Set(Array.from(names, (name) => name.trim()).filter(Boolean))];
  ordered.sort((a, b) => compare(a, b) || (a < b ? -1 : 1));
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

/**
 * The party's part of a derived question id (#262): edge spaces off, accents removed, lowercase. It is finer than
 * `namesMatch`, so two PCs importing one list always make one id for capitals and accents, and two parties that do
 * not match never share one.
 */
export const partyIdPart = (name: string): string =>
  name.trim().normalize('NFD').replace(/\p{Mn}+/gu, '').toLowerCase();
