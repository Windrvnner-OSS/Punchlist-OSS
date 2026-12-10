import { readRetryPolicy, retryDue, type ReadAttempt } from './documentReadRetry';
import type { DocRecord } from './documents';
import { draftOf, families, type Family } from './families';
import type { LinkRead } from './familyLinks';

export type BlacklineDoc = Pick<DocRecord,
  'docId' | 'name' | 'folder' | 'rel' | 'relations' | 'stated' | 'times'
  | 'summary' | 'undescribed' | 'relationAttempt'>;
export type BlacklinePairs = ReadonlyMap<string, string | false>;
export type Against = 'own' | 'unknown';

export const isBlackline = (doc: Pick<DocRecord, 'relations'>) => doc.relations?.comparison !== undefined;

/** Keep known dependencies even if the revised draft is unavailable on this PC (#1430). */
export function cleanDrafts(docs: readonly BlacklineDoc[]): Map<string, string | false> {
  const clean = new Set(docs.filter((doc) => !isBlackline(doc)).map(({ docId }) => docId));
  const pairs = new Map<string, string | false>();
  for (const { docId, relations } of docs) {
    const comparison = relations?.comparison;
    if (!comparison) continue;
    const revised = comparison.revised;
    pairs.set(docId, revised && clean.has(revised) ? revised : false);
  }
  return pairs;
}

export function againstOf(
  docs: readonly BlacklineDoc[], pairs: BlacklinePairs, links: readonly LinkRead[] = [],
  gone: ReadonlySet<string> = new Set(),
): Map<string, Against> {
  const against = new Map<string, Against>();
  if (!pairs.size) return against;
  const clean = docs.filter((doc) => !pairs.has(doc.docId));
  const familyOf = new Map<string, Family>();
  for (const family of families(clean.map((doc) => draftOf(doc, undefined, gone.has(doc.docId))), links)) {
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
