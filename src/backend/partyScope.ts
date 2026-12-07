import { comparisonKey, namesMatch } from '../domain/names';
import { memoryLines, parseParty } from '../domain/dealMemory';

/**
 * Whose evidence satisfies a checklist item (party scoping): a document about another party never settles an item about
 * the target. The model labels the party each cited place is about; this module decides, from the deal's parties file.
 */
type Party = { role: string; name: string };
export type Place = { doc: string; about: unknown };
export type OtherParty = { doc: string; party: string };

const TARGET_ROLE = 'target';

/** the parties file's bullets as written: its roles and names */
function partiesOf(parties: string): Party[] {
  return memoryLines(parties).flatMap((line) => parseParty(line) ?? []);
}

/** whether `text` has `phrase` as whole words: "buyers" does not hold "buyer" */
function hasWord(text: string, phrase: string): boolean {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escaped}(?![\\p{L}\\p{M}\\p{N}])`, 'u').test(text);
}

const targetsOf = (list: Party[]) => list.filter((p) => namesMatch(p.role, TARGET_ROLE));
const joinNames = (list: Party[]) => list.map((p) => p.name.trim()).join(' and ');

/** the rule both check stages are told; absent when no party is the target */
export function scopeRule(parties: string): string | undefined {
  const targets = targetsOf(partiesOf(parties));
  if (!targets.length) return undefined;
  return `The target is ${joinNames(targets)}. A checklist item that names no party is about the target. `
    + 'A document about another party does not satisfy an item about the target.';
}

/**
 * The parties whose documents count for an item: every target, unless the item names any other party (by role or
 * name), when it is not enforced (undefined) because a mention does not say whose evidence it needs.
 */
export function itemSubjects(parties: string, itemText: string): string[] | undefined {
  const list = partiesOf(parties);
  const targets = targetsOf(list);
  if (!targets.length) return undefined;
  const words = comparisonKey(itemText);
  const names = (p: Party) => [p.role, p.name].some((x) => hasWord(words, comparisonKey(x.trim())));
  if (list.some((p) => !targets.includes(p) && names(p))) return undefined;
  return targets.map((p) => p.name.trim());
}

/** the listed parties a place is about, from the model's label; none when any name is off the list (it stands) */
function labeled(list: Party[], about: unknown): string[] {
  const said = Array.isArray(about) ? about : [about];
  const names = said.flatMap((x) => (typeof x === 'string' ? [x] : []));
  const found = names.map((n) => list.find((p) => namesMatch(p.name, n))?.name.trim());
  return found.every((name) => name !== undefined) ? (found as string[]) : [];
}

/**
 * The places of an "ok" when every one is about a recognised party other than the item's subject, else undefined.
 * A place about the subject, one about several parties including it, or one labeled with a name off the list stands.
 */
export function outOfScope(parties: string, itemText: string, places: Place[]): OtherParty[] | undefined {
  const subjects = itemSubjects(parties, itemText);
  if (!subjects || !places.length) return undefined;
  const list = partiesOf(parties);
  const found: OtherParty[] = [];
  for (const place of places) {
    const parties = labeled(list, place.about);
    const other = parties.find((p) => !subjects.some((s) => namesMatch(p, s)));
    if (!other || parties.some((p) => subjects.some((s) => namesMatch(p, s)))) return undefined;
    found.push({ doc: place.doc, party: other });
  }
  return found;
}

/** the gap's "need": what would settle the item, and the documents read that were about other parties */
export function outOfScopeNeed(parties: string, itemText: string, others: OtherParty[]): string {
  const subject = (itemSubjects(parties, itemText) ?? []).join(' or ');
  const read = others.map((o) => `${o.doc} (${o.party})`).join(', ');
  return `a document of this deal about ${subject} that shows it: ${itemText}. `
    + `The documents read were about other parties: ${read}`;
}

/**
 * Why an "ok" cannot be used yet: a cited place whose "about" is missing or not names. An empty list, or a name
 * off the parties list, says the document is about none of the parties (a market study), and stands.
 */
export function labelProblem(places: Place[]): string | undefined {
  const names = (about: unknown) => typeof about === 'string'
    || (Array.isArray(about) && about.every((x) => typeof x === 'string'));
  const unlabeled = places.filter((place) => !names(place.about));
  if (!unlabeled.length) return undefined;
  return 'Each place in "where" needs "about": names from the Deal parties list that its document is about, '
    + `or [] when it is about none of them. Missing for: ${unlabeled.map((place) => place.doc).join(', ')}.`;
}

/** why a look was not used: its places carry no party label, or the quick look named no document */
export const UNLABELED_REASONS = [
  'Its places were not labeled with the party their document is about.',
  'Its look named no document it rests on.',
];
