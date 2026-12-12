import { sha256 } from '../domain/sha256';
import type { Journal } from './documentJournal';
import { missingComparisonPages } from './familyComparisons';
import type { Evidence } from './familyEvidence';
import type { FamilyObservation } from './familyJournal';
import { groupRenditions, readablePairs, readFamilyDocument, readFamilyPairs } from './familySettlement';
import type { MeaningCandidatePair as Pair } from './meaningSearch';

export type ReadPort = {
  read(): Journal;
  append(line: FamilyObservation): void;
  available(ids: string[]): Promise<ReadonlySet<string>>;
  sources: Parameters<typeof readFamilyPairs>[2];
  stopped(): boolean;
};

export type Checked = Awaited<ReturnType<typeof readFamilyPairs>>;
export type Component = {
  key: string; input: string[]; evidence: Evidence[]; pairs: Pair[]; comparisons: Pair[];
};

export function evidenceFingerprint(doc: Evidence) {
  const { times: _times, firstSeen: _firstSeen, copies, properties, ...shared } = doc;
  const places = copies?.map(({ folder, rel, name }) => [folder, rel, name]);
  return [shared, places, properties && Object.entries(properties).sort(([a], [b]) => a < b ? -1 : 1)] as const;
}

/**
 * #2098 The time observations that order drafts, reduced to their rank among the group's drafts for each PC and kind
 * of time. A saved latest version is stale exactly when one of these ranks changes, as git re-checks an entry whose
 * stat data changed, so a clock that moves every draft equally leaves a saved outcome valid.
 */
export function orderRanks(evidence: readonly Evidence[]) {
  const observed = new Map<string, [string, string | number][]>();
  const observe = (kind: string, docId: string, pc: string, value: string | number | undefined) => {
    if (value === undefined) return;
    const key = `${kind}:${pc}`;
    observed.set(key, [...observed.get(key) ?? [], [docId, value]]);
  };
  for (const { docId, firstSeen, times, copies } of evidence) {
    for (const [pc, at] of firstSeen) observe('seen', docId, pc, at);
    for (const place of [{ times }, ...copies ?? []]) {
      for (const [pc, moments] of Object.entries(place.times ?? {})) {
        observe('created', docId, pc, moments.created);
        observe('modified', docId, pc, moments.modified);
      }
    }
  }
  // One draft's time orders nothing, so a first sighting by another PC does not touch a saved outcome (#2098).
  const orders = [...observed].filter(([, entries]) => new Set(entries.map(([docId]) => docId)).size > 1);
  return orders.sort(([left], [right]) => left < right ? -1 : 1).map(([key, entries]) => {
    const values = [...new Set(entries.map(([, value]) => value))].sort((a, b) => a < b ? -1 : 1);
    return [key, entries.map(([docId, value]) => [docId, values.indexOf(value)]).sort()] as const;
  });
}

export const memberMark = (doc: Evidence) => sha256(JSON.stringify(evidenceFingerprint(doc)));

export function restrictComponent(component: Component, ids: ReadonlySet<string>): Component {
  const kept = (id: string) => ids.has(id);
  return {
    ...component, input: component.input.filter(kept), evidence: component.evidence.filter(({ docId }) => kept(docId)),
    pairs: component.pairs.filter((pair) => pair.every(kept)),
    comparisons: component.comparisons.filter((pair) => pair.every(kept)),
  };
}

export async function readComponent(port: ReadPort, component: Component) {
  const pages = new Map(component.evidence.map(({ docId, pages }) => [docId, pages]));
  const pageEvidence = new Set(component.comparisons.filter(([candidate, side]) => {
    const count = pages.get(candidate);
    const full = pages.get(side);
    return !!count && !!full && count < full;
  }).flat());
  const checked = readablePairs(await readFamilyPairs(component.evidence, component.pairs, port.sources, pageEvidence));
  const renditions = groupRenditions(component.evidence, checked);
  const nominated = new Set([...component.comparisons, ...renditions.comparisonPairs].map(([id]) => id));
  const missing = missingComparisonPages(checked, nominated);
  const reread = new Map<string, Checked[number][number]>();
  const byId = new Map(component.evidence.map((doc) => [doc.docId, doc]));
  for (const id of new Set([...missing.values()].flatMap((sides) => [...sides]))) {
    if (pageEvidence.has(id)) continue;
    const read = await readFamilyDocument(byId.get(id)!, port.sources, true);
    if (read.phrases.size && read.text?.pages) reread.set(id, read);
  }
  const covered = checked.map(([left, right]) =>
    [reread.get(left.doc.docId) ?? left, reread.get(right.doc.docId) ?? right] as const);
  return { checked: covered, pending: new Set(missingComparisonPages(covered, nominated).keys()) };
}
