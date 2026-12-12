import type { DocRecord } from '../../src/backend/documents';
import type { FamilyDecision } from '../../src/backend/families';
import type { FamilyOutcome, StoredComparison } from '../../src/backend/familyJournal';
import { cleanFamilyDecision } from '../../src/backend/familySettlement';

export function revisions(...ids: string[]) {
  return cleanFamilyDecision(ids.map((id) => [id]));
}

export function markedAgainst(clean?: DocRecord, original?: DocRecord) {
  return {
    attachment: { scope: 'full' as const, clean: clean?.docId ?? null, original: original?.docId ?? null },
  };
}

type Fixture = {
  docId: string;
  attachment?: Omit<StoredComparison, 'candidate'>;
  decision?: FamilyDecision;
};

export function storedOutcome(docs: Fixture[]): FamilyOutcome {
  return {
    kind: 'family', input: docs.map(({ docId }) => docId), fingerprint: 'fixture',
    families: docs.flatMap(({ decision }) => decision ?? []),
    comparisons: docs.flatMap(({ docId, attachment }) => attachment ? [{ candidate: docId, ...attachment }] : []),
    scores: [], checkedPairs: [], checkedMeaning: [], comparisonCandidates: [], gone: [],
  };
}
