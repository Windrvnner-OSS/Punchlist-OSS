import type { DocRecord } from './documents';
import { draftOf, families, type Family, type FamilyDecision } from './families';
import { comparisonEntries, type FamilyOutcome } from './familyJournal';
import type { LinkRead } from './familyLinks';

export type BlacklineDoc = Pick<DocRecord,
  'docId' | 'name' | 'folder' | 'rel' | 'stated' | 'times'>;
export type ComparisonBackedLatest = {
  kind: 'comparisonBackedLatest';
  versionId: string;
  scope: 'full' | 'partial';
  originalDocId: string | null;
};
export type ComparisonPair = string | null | false | ComparisonBackedLatest;
export type ComparisonPairs = ReadonlyMap<string, ComparisonPair>;
export const cleanIdOf = (pair: ComparisonPair | undefined) => typeof pair === 'string' ? pair : undefined;
type FamilyPairing = { kind: 'paired'; original: readonly string[]; clean: readonly string[] };

type Copies = {
  readable?: ReadonlySet<string>;
  loaded?: ReadonlySet<string>;
  alternatives?: Map<string, string[]>;
};

// #1430 Retain the known dependency for the missing-draft notice if no rendition is readable.
function rendition(ids: readonly string[], { loaded, readable }: Copies) {
  return ids.find((id) => loaded?.has(id)) ?? ids.find((id) => readable?.has(id)) ?? ids[0] ?? null;
}

export function familyCleanDraft(
  comparison: string, storedPairing: FamilyPairing, links: readonly LinkRead[],
  copies: Copies = {},
): string | null {
  const { original, clean } = storedPairing;
  const sides = new Set([...original, ...clean]);
  const relevant = links.filter(({ link, inConflict }) => !inConflict
    && (link.docId === comparison || sides.has(link.docId))).map(({ link }) => link);
  if (relevant.some(({ mode }) => mode === 'alone')) return null;
  const group = relevant.find(({ docId, mode }) => docId === comparison && mode === 'linked')?.family;
  const chosen = relevant.filter(({ docId, current }) => sides.has(docId) && current);
  if (chosen.length) return chosen.length === 1 ? chosen[0].docId : null;
  const choices = relevant.filter(({ docId, mode, family }) =>
    sides.has(docId) && mode === 'linked' && !!group && group === family);
  if (choices.length > 1) return null;
  if (choices.length === 1) return choices[0].docId;
  if (group) return null;
  if (clean.length > 1) copies.alternatives?.set(comparison, clean.filter((id) => copies.readable?.has(id)));
  return rendition(clean, copies);
}

export type Against = 'own' | 'unknown';

/** Keep known dependencies even if the revised draft is unavailable on this PC (#1430). */
export function cleanDrafts(...args: Parameters<typeof comparisonReads>) {
  return comparisonReads(...args).pairs;
}

export function comparisonReads(
  decisions: readonly FamilyDecision[] = [], outcomes: readonly FamilyOutcome[] = [], links: readonly LinkRead[] = [],
  { readable, loaded }: Copies = {},
) {
  const pairs = new Map<string, ComparisonPair>();
  const comparisons: ReturnType<typeof comparisonEntries> = [];
  const live = readable ?? new Set(outcomes.flatMap(({ input, gone }) => input.filter((id) => !gone.includes(id))));
  const alternatives = new Map<string, string[]>();
  const available = { loaded, readable: live, alternatives };
  for (const outcome of outcomes) {
    // A nomination another PC left unresolved never erases a pairing this or another PC verified.
    const nominate = (candidate: string) => { if (!pairs.has(candidate)) pairs.set(candidate, null); };
    for (const candidate of outcome.unresolvedComparisons ?? []) nominate(candidate);
    for (const [candidate] of outcome.comparisonCandidates) nominate(candidate);
    const copies = new Map(outcome.families.flatMap(({ versions }) =>
      versions.map(({ id, renditions }) => [id, renditions] as const)));
    const side = (id: string | null) => id ? copies.get(id) ?? [id] : [];
    for (const record of comparisonEntries([outcome])) {
      const { candidate, clean, original } = record;
      const pairing = { kind: 'paired' as const, original: side(original), clean: side(clean) };
      comparisons.push({ ...record, original: rendition(pairing.original, available) });
      pairs.set(candidate, clean ? familyCleanDraft(candidate, pairing, links, available) : false);
    }
  }
  addBackingPairs(pairs, decisions, comparisons, links, available);
  return { pairs, comparisons, alternatives };
}

function addBackingPairs(
  pairs: Map<string, ComparisonPair>, decisions: readonly FamilyDecision[],
  comparisons: ReturnType<typeof comparisonEntries>, links: readonly LinkRead[], available: Copies,
) {
  const explicit = new Set(links.filter(({ inConflict, link }) => !inConflict && link.mode !== 'auto')
    .map(({ link }) => link.docId));
  const scopes = new Map(comparisons.map(({ candidate, scope }) => [candidate, scope]));
  for (const { versions, latestVersionId, attachments } of decisions) {
    const version = versions.find(({ id }) => id === latestVersionId);
    if (!version?.backing) continue;
    const { scope, original } = version.backing;
    if (versions.some(({ renditions }) => renditions.some((id) => explicit.has(id)))) continue;
    const prior = versions.find(({ id }) => id === original);
    const originalDocId = prior ? rendition(prior.renditions, available) : original;
    for (const id of new Set([...version.renditions, ...attachments ?? version.attachments ?? []])) {
      if (explicit.has(id)) continue;
      if (prior && prior.renditions.length > 1) {
        available.alternatives?.set(id, prior.renditions.filter((copy) => available.readable?.has(copy)));
      }
      pairs.set(id, {
        kind: 'comparisonBackedLatest', versionId: version.id, scope: scopes.get(id) ?? scope, originalDocId,
      });
    }
  }
}

export function againstOf(
  docs: readonly BlacklineDoc[], pairs: ComparisonPairs, links: readonly LinkRead[] = [],
  gone: ReadonlySet<string> = new Set(), decisions?: readonly FamilyDecision[], outcomes?: readonly FamilyOutcome[],
): Map<string, Against> {
  const against = new Map<string, Against>();
  if (!pairs.size) return against;
  const clean = docs.filter((doc) => !pairs.has(doc.docId) || typeof pairs.get(doc.docId) === 'object'
    && pairs.get(doc.docId) !== null);
  const originals = new Map(comparisonEntries(outcomes).map(({ candidate, original }) => [candidate, original]));
  const familyOf = new Map<string, Family>();
  for (const family of families(clean.map((doc) => draftOf(doc, undefined, gone.has(doc.docId))), links, decisions)) {
    // #2098 A stored side names its version even when only the alternate rendition remains.
    for (const { id } of family.versions ?? []) familyOf.set(id, family);
    for (const { docId } of family.drafts) familyOf.set(docId, family);
  }
  for (const { docId } of docs) {
    if (!pairs.has(docId)) continue;
    const pair = pairs.get(docId);
    const backing = pair && typeof pair === 'object' ? pair : undefined;
    const revised = backing?.versionId ?? cleanIdOf(pair);
    const original = backing ? backing.originalDocId : originals.get(docId);
    const family = revised ? familyOf.get(revised) : undefined;
    const own = family && original && original !== revised && familyOf.get(original) === family;
    against.set(docId, own ? 'own' : 'unknown');
  }
  return against;
}
