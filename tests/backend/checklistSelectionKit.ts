import { vi } from 'vitest';
import type { AiDocs } from '../../src/backend/ai';
import * as selection from '../../src/backend/comparisonEvidence';
import type { DocRecord } from '../../src/backend/documents';

type Selection = ReturnType<typeof selection.selectComparisonEvidence>;

export function spyChecklistSelection(during: (select: () => Selection) => Selection): () => void {
  const select = selection.selectComparisonEvidence;
  const spy = vi.spyOn(selection, 'selectComparisonEvidence').mockImplementation((...args) =>
    during(() => select(...args)));
  return () => spy.mockRestore();
}

export function wantedChecklistDocs(records: readonly DocRecord[]): NonNullable<AiDocs['wanted']> {
  return async (_deal, ids) => records.filter(({ docId }) => ids.includes(docId))
    .map(({ docId, name }) => ({ docId, name, read: () => Buffer.from(name) }));
}
