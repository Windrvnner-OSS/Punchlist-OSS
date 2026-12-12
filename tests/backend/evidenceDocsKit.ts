import { storedOutcome } from './comparisonFixture';
import type { AiDocs } from '../../src/backend/ai';

type Inventory = 'all' | 'onDeal' | 'goneRecords' | 'familyView';

/** Stand-in documents belong to their deal unless the test supplies a retained inventory. */
export function withEvidenceDocs<T extends Omit<AiDocs, Inventory> & Partial<Pick<AiDocs, Inventory>>>(
  docs: T,
): Omit<T, Inventory> & Pick<AiDocs, Inventory> {
  const goneRecords = docs.goneRecords ?? (() => []);
  const empty: Pick<ReturnType<AiDocs['familyView']>, 'decisions' | 'projected'> = { decisions: [], projected: [] };
  const familyView: AiDocs['familyView'] = (dealId) => {
    const outcome = storedOutcome([...docs.records(dealId), ...goneRecords(dealId)]);
    return {
      order: 0, familyOrder: 0, scope: '', components: [], evidence: new Map(),
      outcomes: [outcome], settled: [outcome], departures: new Map(),
      ...(!outcome.families.length && !outcome.comparisons.length
        ? empty : { projected: [outcome], decisions: outcome.families }),
    };
  };
  return {
    familyView,
    goneRecords,
    onDeal: () => () => true,
    all: (dealId) => new Map([...docs.records(dealId), ...goneRecords(dealId)].map((doc) => [doc.docId, doc])),
    ...docs,
  };
}
