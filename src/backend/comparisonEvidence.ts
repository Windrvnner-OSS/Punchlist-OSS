import type { DocRecord } from './documents';
import { selectEvidence, type EvidenceDocuments } from './evidenceSelection';
import { cleanDrafts } from './blacklines';
import { splitBatch } from './agentBatches';
import { reassessmentBatches } from './reassessReads';
import type { LinkRead } from './familyLinks';

type Pairs = ReadonlyMap<string, string | null | false>;

/** #1430: The journal keeps the identity of a clean draft even when it cannot be read. */
export function retainedComparisonPairs(docs: EvidenceDocuments, dealId: string, links: readonly LinkRead[]) {
  const inventory = [...docs.all(dealId).values()].filter(({ name }) => name);
  return cleanDrafts(inventory, links);
}

export function comparisonDrafts(docs: EvidenceDocuments, dealId: string, pairs: Pairs) {
  const ids = [...pairs.values()].filter((id): id is string => typeof id === 'string');
  const { records } = selectEvidence(docs, dealId, { explicit: ids, candidates: [] }, 0);
  const byId = new Map(records.map((rec) => [rec.docId, rec]));
  const drafts = new Map<string, DocRecord>();
  for (const [comparison, id] of pairs) {
    const draft = id ? byId.get(id) : undefined;
    if (draft) drafts.set(comparison, draft);
  }
  return drafts;
}

export function selectComparisonEvidence(
  docs: EvidenceDocuments, dealId: string, explicit: string[], candidates: string[], pairs: Pairs, room: number,
) {
  const compared = new Map<string, string[]>();
  const all = docs.all(dealId);
  const base = selectEvidence(docs, dealId, { explicit, candidates: [] }, 0);
  for (const { docId: id } of base.records) {
    const clean = pairs.get(id);
    if (!clean) continue;
    const names = compared.get(clean) ?? [];
    names.push(all.get(id)?.name ?? id);
    compared.set(clean, names);
  }
  const required = new Set([...explicit, ...compared.keys()]);
  const selected = selectEvidence(docs, dealId, { explicit: [...required], candidates }, room);
  const described = (id: string, name: string) => {
    const dependents = compared.get(id);
    return dependents ? `Comparison ${dependents.join(', ')} and clean draft ${name}` : name;
  };
  const unresolved = selected.unresolved.map((source) => ({ ...source, name: described(source.docId, source.name) }));
  for (const { docId } of unresolved) required.delete(docId);
  return {
    ...selected, unresolved, required,
    describeMissing: (id: string, reason: string) => described(id, reason),
  };
}

/** #1430: A smaller request still reads a comparison and its clean draft together. */
export function firstEvidenceBatch(docs: DocRecord[], clean: Map<string, DocRecord>, width: number) {
  return reassessmentBatches(docs.map((rec) => ({ dealId: '', rec })), clean, width)[0];
}

export function leadingEvidenceHalf(docs: DocRecord[], clean: Map<string, DocRecord>): DocRecord[] {
  const batch = firstEvidenceBatch(docs, clean, Infinity);
  const [first] = batch ? splitBatch(batch) : [];
  return first?.recs.map(({ rec }) => rec) ?? [];
}
