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

const targetOf = (list: Party[]) => list.find((p) => namesMatch(p.role, TARGET_ROLE));

/** the rule both check stages are told; absent when no party is the target */
export function scopeRule(parties: string): string | undefined {
  const target = targetOf(partiesOf(parties));
  if (!target) return undefined;
  return `The target is ${target.name.trim()}. A checklist item that names no party is about the target. `
    + 'A document about another party does not satisfy an item about the target.';
}

/** the party an item is about: the one its words name (by role or name), else the target; none when it names several */
export function itemSubject(parties: string, itemText: string): string | undefined {
  const list = partiesOf(parties);
  const target = targetOf(list);
  if (!target) return undefined;
  const words = comparisonKey(itemText);
  const named = list.filter((p) => [p.role, p.name].some((x) => hasWord(words, comparisonKey(x.trim()))));
  const subjects = new Set(named.map((p) => comparisonKey(p.name.trim())));
  if (subjects.size > 1) return undefined;
  return (named[0] ?? target).name.trim();
}

/** the listed parties a place is about, from the model's label (a name or several); other labels drop out */
function labelled(list: Party[], about: unknown): string[] {
  const said = Array.isArray(about) ? about : [about];
  const names = said.flatMap((x) => (typeof x === 'string' ? [x] : []));
  return names.flatMap((n) => list.find((p) => namesMatch(p.name, n))?.name.trim() ?? []);
}

/**
 * The places of an "ok" when every one is about a recognised party other than the item's subject, else undefined.
 * A place about the subject, one about several parties including it, or one labelled with a name off the list stands.
 */
export function outOfScope(parties: string, itemText: string, places: Place[]): OtherParty[] | undefined {
  const subject = itemSubject(parties, itemText);
  if (!subject || !places.length) return undefined;
  const list = partiesOf(parties);
  const found: OtherParty[] = [];
  for (const place of places) {
    const parties = labelled(list, place.about);
    const other = parties.find((p) => !namesMatch(p, subject));
    if (!other || parties.some((p) => namesMatch(p, subject))) return undefined;
    found.push({ doc: place.doc, party: other });
  }
  return found;
}

/** the gap's "need": what would settle the item, and the documents read that were about other parties */
export function outOfScopeNeed(parties: string, itemText: string, others: OtherParty[]): string {
  const subject = itemSubject(parties, itemText) ?? '';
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
  const unlabelled = places.filter((place) => !names(place.about));
  if (!unlabelled.length) return undefined;
  return 'Each place in "where" needs "about": the parties from the Deal parties list that its document is about, '
    + `or [] when it is about none of them. Missing for: ${unlabelled.map((place) => place.doc).join(', ')}.`;
}
