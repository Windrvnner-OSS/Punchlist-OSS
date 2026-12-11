import type { AiDocs } from '../../src/backend/ai';

type Inventory = 'all' | 'onDeal' | 'goneRecords';

/** Stand-in documents belong to their deal unless the test supplies a retained inventory. */
export function withEvidenceDocs<T extends Omit<AiDocs, Inventory> & Partial<Pick<AiDocs, Inventory>>>(
  docs: T,
): Omit<T, Inventory> & Pick<AiDocs, Inventory> {
  const goneRecords = docs.goneRecords ?? (() => []);
  return {
    goneRecords,
    onDeal: () => () => true,
    all: (dealId) => new Map([...docs.records(dealId), ...goneRecords(dealId)].map((doc) => [doc.docId, doc])),
    ...docs,
  };
}
