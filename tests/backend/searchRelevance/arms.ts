import type { DocRecord } from '../../../src/backend/documents';
import { resultValue } from '../../../src/domain/result';
import type { RoomDoc } from '../pageRankingRoom';
import { documentDescription } from '../documentReplies';
import { RANKING_DEAL, RANKING_ROOM, rankingKit } from '../rankingKit';

type SearchDocument = RoomDoc & { keywords?: string[] };

export function searchArm(documents: SearchDocument[]): { rankFor(question: string): Promise<string[]> } {
  const { ai, add } = rankingKit();
  for (const { id, name, pages, keywords } of documents) {
    const record: DocRecord = {
      docId: id,
      name,
      folder: RANKING_ROOM,
      rel: name,
      hash: id,
      size: 1,
      pages: pages.length,
      ...(keywords ? documentDescription('Reference document', keywords) : {}),
    };
    add(record, pages);
  }

  async function rankFor(question: string): Promise<string[]> {
    const ranked = resultValue(await ai.rankDocuments!(RANKING_DEAL, question)).items;
    return ranked.map(({ docId }) => docId);
  }

  return { rankFor };
}
