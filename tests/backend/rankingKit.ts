import { withEvidenceDocs } from './evidenceDocsKit';
import { strict as assert } from 'node:assert';
import { nodeAi, type AiDocs } from '../../src/backend/ai';
import type { DocRecord } from '../../src/backend/documents';
import type { MeaningSearch } from '../../src/backend/meaningSearch';
import { CitationModel as StandInService } from './citationModel';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { countPages } from '../../src/backend/wordIndex';
import { testWordIndex } from './wordIndexKit';
import { Mem, memRepo } from '../adapters/memRepo';

export const RANKING_DEAL = 'd1';
export const RANKING_ROOM = '/fixtures/VDR';

export function rankingKit(meaning?: MeaningSearch) {
  const index = testWordIndex(new Mem());
  const rooms = new Map<string, DocRecord[]>();
  const docs: AiDocs = withEvidenceDocs({
    wordIndex: index,
    records: (dealId) => rooms.get(dealId) ?? [],
    attachedRoom: () => 'Attachments',
    wanted: async () => [],
  });
  const service = new StandInService(async () => {
    throw new Error('Document ranking must not call a model');
  });
  const keeper = new StoreKeeper(service, new Mem());
  const ai = nodeAi({ service, keeper, repo: memRepo(), docs, meaning });

  function add(record: DocRecord, pages: string[] | null, dealId = RANKING_DEAL) {
    const room = rooms.get(dealId) ?? [];
    room.push(record);
    rooms.set(dealId, room);
    // pages null: a document the index has not read yet
    if (!pages) return;
    index.add(dealId, record.docId, countPages(pages));
    assert(index.has(dealId, record.docId), `Missing indexed document ${record.docId}`);
  }

  return { ai, add, docs, service };
}
