// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { checkMeaningModels } from '../../../scripts/check-meaning-models.mjs';
import { openMeaningIndex } from '../../../src/backend/meaningIndex';
import { ingestMeaning, windowsFromUnits } from '../../../src/backend/meaningIngest';
import { localMeaningEncoder } from '../../../src/backend/meaningEncoder';
import type { MeaningModel } from '../../../src/domain/meaningSearch';
import { resultValue } from '../../../src/domain/result';
import { buildEnglishRoom } from './englishRoom';
import { formatTable, summarize, type Table } from './metrics';

const deal = 'seed-1';
const targets = {
  medium: { partial: 89.4, paraphrase: 70.9 },
  small: { partial: 82.3, paraphrase: 60.9 },
};

async function measure(
  model: MeaningModel, modelPath: string, room: ReturnType<typeof buildEnglishRoom>,
): Promise<Table> {
  const localPath = await mkdtemp(join(tmpdir(), 'punchlist-meaning-relevance-'));
  const encoder = localMeaningEncoder(modelPath);
  const index = openMeaningIndex({ localPath, model, encoder, retry: { retries: 0 } });
  try {
    const docs = room.docs.slice().sort((first, second) =>
      first.name.localeCompare(second.name) || first.id.localeCompare(second.id));
    const ids = docs.map(({ id }) => id);
    for (const [position, doc] of docs.entries()) {
      expect(await ingestMeaning(index, deal, doc.id, windowsFromUnits(doc.pages), 1), doc.id).toBe(true);
      if ((position + 1) % 250 === 0) console.log(`${model}: embedded ${position + 1}/${docs.length} documents`);
    }
    await index.cover(deal, { docIds: ids, completeListing: true }, 1);
    const rows = [];
    for (const { text, cls, docId } of room.questions) {
      const { result, status } = await index.rank(deal, text, ids);
      expect(status?.indexed).toBe(ids.length);
      const scores = resultValue(result);
      const ranked = ids.slice().sort((first, second) => scores.get(second)! - scores.get(first)!);
      rows.push({ cls, rank: ranked.indexOf(docId) + 1 });
    }
    return summarize(rows, 8);
  } finally {
    await index.close();
    await rm(localPath, { recursive: true, force: true });
  }
}

it.skipIf(process.env.PUNCHLIST_MEANING_RELEVANCE !== '1')(
  'measures seed-1 hit@8 for both offline models (opt-in via PUNCHLIST_MEANING_RELEVANCE=1)',
  async ({ task }) => {
    const override = process.env.PUNCHLIST_MEANING_MODELS_DIR;
    const modelPath = resolve(override ?? 'vendor/meaning-models');
    // Cache copies carry only the verified runtime files. A release stage also requires licenses.
    await checkMeaningModels(modelPath, { licenses: !override });
    const room = buildEnglishRoom(1);
    expect(room.docs).toHaveLength(1_000);
    expect(room.docs.reduce((count, doc) => count + doc.pages.length, 0)).toBeGreaterThan(14_000);
    expect(room.questions).toHaveLength(2_100);
    const reports = [];
    for (const size of ['medium', 'small'] as const) {
      const table = await measure(size, modelPath, room);
      console.log(`${size} seed-1 hit@8\n${formatTable(table)}`);
      reports.push({ size, table });
    }
    Object.assign(task.meta, { meaningRelevance: reports });
    for (const { size, table } of reports) {
      const rates = new Map(table.map(({ cls, firstPage }) => [cls, firstPage * 100]));
      expect(rates.get('exact'), size).toBeGreaterThanOrEqual(99);
      for (const cls of ['partial', 'paraphrase'] as const) {
        expect(Math.abs(rates.get(cls)! - targets[size][cls]), `${size} ${cls}`).toBeLessThanOrEqual(2);
      }
    }
  },
  45 * 60 * 1000,
);
