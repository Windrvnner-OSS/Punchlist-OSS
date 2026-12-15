// @vitest-environment node
import { expect, test, vi } from 'vitest';
import type { MeaningSearch } from '../../src/backend/meaningSearch';
import { fail, resultValue } from '../../src/domain/result';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { rankingKit, RANKING_DEAL, RANKING_ROOM } from './rankingKit';

test('a missing meaning model gives the same indexed keyword order for 1,000 documents as meaning off', async () => {
  const message = 'Model files are missing: C:\\Punchlist\\meaning-models\\medium\\config.json';
  const rank = vi.fn<MeaningSearch['rank']>().mockResolvedValue({
    result: fail({ kind: 'failed', message }),
    status: { serving: null, indexed: 0, total: 1000, unembedded: 1000 },
    missingModel: true,
  });
  const meaning: MeaningSearch = {
    async scoreCandidatePairs() {
      throw new Error('Unexpected meaning pair scoring');
    },
    rank,
    needs: async () => false,
    missing: async () => [],
    adopt: async () => [],
    put: async () => undefined,
    cover: async () => undefined,
    endPass: async () => undefined,
    endIngestion: async () => undefined,
    close: async () => undefined,
  };
  const enabled = rankingKit(meaning);
  const disabled = rankingKit();
  for (let number = 1000; number > 0; number--) {
    const docId = String(number).padStart(4, '0');
    const name = `Agreement ${docId}.pdf`;
    const record = { docId, name, folder: RANKING_ROOM, rel: name, hash: docId, size: 1, pages: 1 };
    const pages = [number % 5 === 0 ? 'credit credit facility' : 'credit facility'];
    enabled.add(record, pages);
    disabled.add(record, pages);
  }
  const note = vi.fn();
  installErrorNotes(note);
  try {
    const keyword = resultValue(await disabled.ai.rankDocuments!(RANKING_DEAL, 'credit'));
    expect(keyword.items).toHaveLength(1000);
    expect(await enabled.ai.rankDocuments!(RANKING_DEAL, 'credit')).toEqual({ ok: true, value: keyword });
    expect(rank).toHaveBeenCalledTimes(1);
    expect(note).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: message }));
  } finally {
    installErrorNotes(undefined);
  }
});
