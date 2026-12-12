import { readRetryPolicy, retryDue, type ReadAttempt } from './documentReadRetry';
import type { DocRecord } from './documents';
import { draftOf, families, type ComparisonBacking, type Family, type FamilyDecision } from './families';
import type { LinkRead } from './familyLinks';

export type BlacklineDoc = Pick<DocRecord,
  'docId' | 'name' | 'folder' | 'rel' | 'relations' | 'stated' | 'times'
  | 'summary' | 'undescribed' | 'relationAttempt'>;
export type ComparisonPair = string | null | false | (ComparisonBacking & { kind: 'backing' });
export type ComparisonPairs = ReadonlyMap<string, ComparisonPair>;
export const cleanIdOf = (pair: ComparisonPair | undefined) => typeof pair === 'string' ? pair : undefined;
export type BlacklinePairs = ReadonlyMap<string, string | false>;
export type FamilyPairing =
  | { kind: 'backing'; versionId: string }
  | { kind: 'paired'; original: readonly string[]; clean: readonly string[] }
  | { kind: 'unresolved' | 'standalone' | 'alternate' };
export type ReportPairs = ReadonlyMap<string, string | false | FamilyPairing>;

export function familyCleanDraft(
  comparison: string, storedPairing: FamilyPairing, links: readonly LinkRead[],
): string | null {
  if (storedPairing.kind !== 'paired') return null;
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

export const isBlackline = (doc: Pick<DocRecord, 'relations'>) => doc.relations?.comparison !== undefined;

/** Keep known dependencies even if the revised draft is unavailable on this PC (#1430). */
export function cleanDrafts(docs: readonly BlacklineDoc[]): Map<string, string | false>;
export function cleanDrafts(docs: readonly BlacklineDoc[], decisions: readonly FamilyDecision[] | undefined):
  Map<string, Exclude<ComparisonPair, null>>;
export function cleanDrafts(docs: readonly BlacklineDoc[], decisions?: readonly FamilyDecision[]) {
  const clean = new Set(docs.filter((doc) => !isBlackline(doc)).map(({ docId }) => docId));
  const pairs = new Map<string, Exclude<ComparisonPair, null>>();
  for (const { docId, relations } of docs) {
    const comparison = relations?.comparison;
    if (!comparison) continue;
    const revised = comparison.revised;
    pairs.set(docId, revised && clean.has(revised) ? revised : false);
  }
  for (const { versions } of decisions ?? []) {
    for (const { renditions, backing } of versions) {
      if (backing) for (const id of renditions) pairs.set(id, { kind: 'backing', ...backing });
    }
  }
  return pairs;
}

export function againstOf(
  docs: readonly BlacklineDoc[], pairs: BlacklinePairs, links: readonly LinkRead[] = [],
  gone: ReadonlySet<string> = new Set(), decisions?: readonly FamilyDecision[],
): Map<string, Against> {
  const against = new Map<string, Against>();
  if (!pairs.size) return against;
  const clean = docs.filter((doc) => !pairs.has(doc.docId));
  const familyOf = new Map<string, Family>();
  for (const family of families(clean.map((doc) => draftOf(doc, undefined, gone.has(doc.docId))), links, decisions)) {
    for (const { docId } of family.drafts) familyOf.set(docId, family);
  }
  for (const { docId, relations } of docs) {
    if (!pairs.has(docId)) continue;
    const revised = pairs.get(docId);
    const original = relations?.comparison?.original;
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
