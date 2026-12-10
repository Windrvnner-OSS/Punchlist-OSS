import type { DocRecord, DocumentRelations } from '../../src/backend/documents';

export function markedAgainst(revised?: DocRecord, original?: DocRecord): DocumentRelations {
  return {
    same: [], comparison: { revised: revised?.docId ?? null, original: original?.docId ?? null },
    reason: 'Marked comparison',
  };
}
