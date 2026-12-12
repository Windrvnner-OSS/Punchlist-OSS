import { readRetryPolicy, retryDue, type ReadAttempt } from './documentReadRetry';
import type { DocRecord } from './documents';
import { draftOf, families, type Family, type FamilyDecision } from './families';
import { comparisonEntries, type FamilyOutcome } from './familyJournal';
import type { LinkRead } from './familyLinks';

export type BlacklineDoc = Pick<DocRecord,
  'docId' | 'name' | 'folder' | 'rel' | 'relations' | 'stated' | 'times'
  | 'summary' | 'undescribed' | 'relationAttempt'>;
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

export function familyCleanDraft(
  comparison: string, storedPairing: FamilyPairing, links: readonly LinkRead[],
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
  return group ? null : clean[0] ?? null;
}

export type Against = 'own' | 'unknown';

/** Keep known dependencies even if the revised draft is unavailable on this PC (#1430). */
export function cleanDrafts(docs: readonly BlacklineDoc[]): Map<string, string | false>;
export function cleanDrafts(
  docs: readonly BlacklineDoc[], decisions: readonly FamilyDecision[] | undefined,
  outcomes?: readonly FamilyOutcome[], links?: readonly LinkRead[],
): Map<string, ComparisonPair>;
export function cleanDrafts(
  docs: readonly BlacklineDoc[], decisions?: readonly FamilyDecision[],
  outcomes?: readonly FamilyOutcome[], links: readonly LinkRead[] = [],
) {
  const pairs = retainedRelations(docs, outcomes);
  for (const outcome of outcomes ?? []) {
    for (const candidate of outcome.unresolvedComparisons ?? []) pairs.set(candidate, null);
    for (const [candidate] of outcome.comparisonCandidates) pairs.set(candidate, null);
    for (const { candidate, clean, original } of comparisonEntries([outcome])) {
      const side = (sideId: string | null) => outcome.families.flatMap(({ versions }) => versions)
        .find(({ id }) => id === sideId)?.renditions ?? (sideId ? [sideId] : []);
      pairs.set(candidate, clean
        ? familyCleanDraft(candidate, { kind: 'paired', original: side(original), clean: side(clean) }, links)
        : false);
    }
  }
  addBackingPairs(pairs, decisions ?? [], outcomes ?? [], links);
  return pairs;
}

function retainedRelations(docs: readonly BlacklineDoc[], outcomes?: readonly FamilyOutcome[]) {
  const checked = new Set(outcomes?.flatMap(({ input }) => input));
  const clean = new Set(docs.filter(({ relations }) => !relations?.comparison).map(({ docId }) => docId));
  const pairs = new Map<string, ComparisonPair>();
  for (const { docId, relations } of docs) {
    const comparison = relations?.comparison;
    if (!comparison || checked.has(docId)) continue;
    const revised = comparison.revised;
    pairs.set(docId, revised && clean.has(revised) ? revised : false);
  }
  return pairs;
}

function addBackingPairs(
  pairs: Map<string, ComparisonPair>, decisions: readonly FamilyDecision[],
  outcomes: readonly FamilyOutcome[], links: readonly LinkRead[],
) {
  const explicit = new Set(links.filter(({ inConflict, link }) => !inConflict && link.mode !== 'auto')
    .map(({ link }) => link.docId));
  const scopes = new Map(comparisonEntries(outcomes).map(({ candidate, scope }) => [candidate, scope]));
  for (const { versions, latestVersionId, attachments } of decisions) {
    const version = versions.find(({ id }) => id === latestVersionId);
    if (!version?.backing) continue;
    const { scope, original } = version.backing;
    if (versions.some(({ renditions }) => renditions.some((id) => explicit.has(id)))) continue;
    for (const id of new Set([...version.renditions, ...attachments ?? version.attachments ?? []])) {
      if (explicit.has(id)) continue;
      pairs.set(id, {
        kind: 'comparisonBackedLatest', versionId: version.id, scope: scopes.get(id) ?? scope, originalDocId: original,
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
    for (const { docId } of family.drafts) familyOf.set(docId, family);
  }
  for (const { docId, relations } of docs) {
    if (!pairs.has(docId)) continue;
    const pair = pairs.get(docId);
    const backing = pair && typeof pair === 'object' ? pair : undefined;
    const revised = backing?.versionId ?? cleanIdOf(pair);
    const original = backing ? backing.originalDocId
      : originals.has(docId) ? originals.get(docId) : relations?.comparison?.original;
    const family = revised ? familyOf.get(revised) : undefined;
    const own = family && original && original !== revised && familyOf.get(original) === family;
    against.set(docId, own ? 'own' : 'unknown');
  }
  return against;
}

/** PDFs are secondary until the relation succeeds or the active description/relation stage is exhausted. */
export function relationPending(doc: BlacklineDoc, descriptionAttempt: ReadAttempt | undefined, now: number): boolean {
  if (doc.relations || !/\.pdf$/i.test(doc.name)) return false;
  const attempt = doc.summary === undefined ? descriptionAttempt : doc.relationAttempt;
  return retryDue(attempt, readRetryPolicy, now, now).state !== 'exhausted';
}

export function pendingRelations<T extends BlacklineDoc>(
  docs: readonly T[], configured: boolean, now = Date.now(),
  descriptionAttempt: (doc: T) => ReadAttempt | undefined = (doc) => doc.undescribed,
): Set<string> {
  const pending = new Set<string>();
  if (configured) {
    for (const doc of docs) if (relationPending(doc, descriptionAttempt(doc), now)) pending.add(doc.docId);
  }
  return pending;
}
