import type { DocRecord } from './documents';
import { selectEvidence, type EvidenceDocuments } from './evidenceSelection';
import { cleanDrafts, cleanIdOf, type ComparisonPairs } from './blacklines';
import type { FamilyOutcome } from './familyJournal';
import type { LinkRead } from './familyLinks';
import type { FamilyDecision } from './families';
import { reassessmentBatches } from './reassessReads';

type Documents = EvidenceDocuments & {
  closedFamilyDrafts?(dealId: string, ids: string[]): ReadonlyMap<string, string>;
};

/** #1430: The journal keeps the identity of a clean draft even when it cannot be read. */
export function retainedComparisonPairs(
  docs: EvidenceDocuments, dealId: string, decisions?: readonly FamilyDecision[],
  outcomes?: readonly FamilyOutcome[], links?: readonly LinkRead[],
) {
  const inventory = [...docs.all(dealId).values()].filter(({ name }) => name);
  return cleanDrafts(inventory, decisions, outcomes, links);
}

export function comparisonDrafts(docs: EvidenceDocuments, dealId: string, pairs: ComparisonPairs) {
  const ids = [...pairs.values()].filter((id): id is string => typeof id === 'string');
  const { records } = selectEvidence(docs, dealId, { explicit: ids, candidates: [] }, 0);
  const byId = new Map(records.map((rec) => [rec.docId, rec]));
  const drafts = new Map<string, DocRecord>();
  for (const [comparison, id] of pairs) {
    const draft = byId.get(cleanIdOf(id) ?? '');
    if (draft) drafts.set(comparison, draft);
  }
  return drafts;
}

export function selectComparisonEvidence(
  docs: Documents, dealId: string, explicit: string[], candidates: string[], pairs: ComparisonPairs, room: number,
) {
  const compared = new Map<string, string[]>();
  const all = docs.all(dealId);
  const originals = new Set<string>();
  const base = selectEvidence(docs, dealId, { explicit, candidates }, room);
  for (const { docId: id } of base.records) {
    const pair = pairs.get(id);
    if (pair && typeof pair === 'object' && pair.originalDocId) originals.add(pair.originalDocId);
    const clean = explicit.includes(id) && cleanIdOf(pair);
    if (!clean) continue;
    const names = compared.get(clean) ?? [];
    names.push(all.get(id)?.name ?? id);
    compared.set(clean, names);
  }
  const closed = docs.closedFamilyDrafts?.(dealId, [...originals]);
  const openOriginals = [...originals].filter((id) => !closed?.has(id));
  const required = new Set([...explicit, ...compared.keys()]);
  const selected = selectEvidence(docs, dealId, { explicit: [...required], candidates }, room);
  const context = selectEvidence(docs, dealId, { explicit: openOriginals, candidates: [] }, 0).records;
  const ordered = new Map(context.map((rec) => [rec.docId, rec]));
  for (const rec of selected.records) ordered.set(rec.docId, rec);
  selected.records = [...ordered.values()];
  const described = (id: string, name: string) => {
    const dependents = compared.get(id);
    if (dependents) return `Comparison ${dependents.join(', ')} and clean draft ${name}`;
    return originals.has(id) ? `Comparison original ${name}` : name;
  };
  const unresolved = selected.unresolved.map((source) => ({ ...source, name: described(source.docId, source.name) }));
  for (const { docId } of unresolved) required.delete(docId);
  return {
    ...selected, unresolved, required,
    describeMissing: (id: string, reason: string) => described(id, reason),
  };
}

/** #1430: A smaller request still reads a comparison and its clean draft together. */
export function firstEvidenceBatch(docs: DocRecord[], clean: Map<string, DocRecord>, width: number, dealId = '') {
  return reassessmentBatches(docs.map((rec) => ({ dealId, rec })), clean, width)[0];
}
