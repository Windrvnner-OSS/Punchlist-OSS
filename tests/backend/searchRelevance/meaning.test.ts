// @vitest-environment node
import { processDeadlines } from '../../setup/processDeadlines';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { MeaningEncoder } from '../../../src/backend/meaningSearch';
import { openMeaningIndex } from '../../../src/backend/meaningIndex';
import { windowsFromUnits } from '../../../src/backend/meaningIngest';
import { fail, resultValue } from '../../../src/domain/result';
import { RANKING_DEAL, RANKING_ROOM, rankingKit } from '../rankingKit';
import { buildEnglishRoom } from './englishRoom';
import type { LabelledQuestion } from './room';
import { processTimeout } from '../../deadlines';

const dimensions = 384;
const marker = (column: number) => `Final evidence for meaning fixture ${column}.`;

async function* oneBatch(units: string[]): AsyncIterable<readonly string[]> {
  const batch: string[] = [];
  for await (const window of windowsFromUnits(units)) batch.push(window);
  yield batch;
}

function sampleQuestions(questions: LabelledQuestion[]): LabelledQuestion[] {
  const selected = new Set<string>();
  return ['exact', 'partial', 'paraphrase'].flatMap((cls) => {
    const group: LabelledQuestion[] = [];
    for (const question of questions) {
      if (question.cls !== cls || selected.has(question.docId)) continue;
      selected.add(question.docId);
      group.push(question);
      if (group.length === 10) break;
    }
    return group;
  });
}

function fixtureEncoder(columns: ReadonlyMap<string, number>): MeaningEncoder & { consumed: number } {
  return {
    consumed: 0,
    async encode(_model, kind, texts) {
      if (kind === 'query') {
        const query = new Float32Array(dimensions);
        query[columns.get(texts[0])!] = 1;
        return query;
      }
      this.consumed += texts.length;
      const column = Number(texts.at(-1)?.match(/Final evidence for meaning fixture (\d+)\.$/)?.[1] ?? 0);
      const rows = new Float32Array(column ? dimensions * 2 : dimensions);
      rows[0] = 1;
      if (column) rows[dimensions + column] = 1;
      return rows;
    },
    async dispose() {},
  };
}

it('ranks the whole seeded room by its best passage for 30 fixed questions', async () => {
  const { docs, questions } = buildEnglishRoom(1);
  const sample = sampleQuestions(questions);
  const columns = new Map(sample.map(({ text }, index) => [text, index + 1]));
  const byDoc = new Map(sample.map(({ docId }, index) => [docId, index + 1]));
  expect(columns.size).toBe(30);
  expect(byDoc.size).toBe(30);
  const localPath = mkdtempSync(join(tmpdir(), 'punchlist-meaning-ranking-'));
  const encoder = fixtureEncoder(columns);
  const meaning = openMeaningIndex({ localPath, model: 'small', encoder, retry: { waitMs: 0, retries: 2 } });
  let expectedWindows = 0;
  onTestFinished(async () => {
    await meaning.close();
    rmSync(localPath, { recursive: true, force: true });
  });
  const { ai, add, docs: source } = rankingKit(meaning);
  const keywordScore = vi.spyOn(source.wordIndex!, 'score');
  for (const doc of docs) {
    const column = byDoc.get(doc.id);
    const units = column ? [...doc.pages.slice(0, -1), `${doc.pages.at(-1)}\n${marker(column)}`] : doc.pages;
    add({
      docId: doc.id, name: doc.name, folder: RANKING_ROOM, rel: doc.name,
      hash: doc.id, size: 1, pages: units.length,
    }, null);
    expectedWindows += units.reduce((count, unit) => count + Math.ceil(unit.split('\n').length / 2), 0);
    await meaning.put(RANKING_DEAL, doc.id, oneBatch(units));
  }
  expect(docs).toHaveLength(1_000);
  expect(docs.reduce((count, doc) => count + doc.pages.length, 0)).toBeGreaterThan(14_000);
  expect(encoder.consumed).toBe(expectedWindows);
  await meaning.cover(RANKING_DEAL, { docIds: docs.map(({ id }) => id), completeListing: true }, 1);
  const pathOrder = docs.slice().sort((a, b) => a.name < b.name ? -1 : 1).map(({ id }) => id);
  for (const { text, docId } of sample) {
    const ranked = resultValue(await ai.rankDocuments!(RANKING_DEAL, text));
    expect(ranked.meaningIndex).toEqual({ serving: 'small', indexed: 1000, total: 1000, unembedded: 0 });
    const expected = [docId, ...pathOrder.filter((id) => id !== docId)];
    expect(ranked.items.map(({ docId, rank }) => [docId, rank])).toEqual(expected.map((id, i) => [id, i + 1]));
  }
  const encode = vi.spyOn(encoder, 'encode').mockRejectedValue(new Error('Meaning query failed'));
  expect(await ai.rankDocuments!(RANKING_DEAL, sample[0].text)).toEqual(fail({
    kind: 'failed',
    message: 'Meaning query failed',
    meaningIndex: { serving: 'small', indexed: 1000, total: 1000, unembedded: 0 },
  }));
  expect(encode).toHaveBeenCalledTimes(3);
  expect(keywordScore).not.toHaveBeenCalled();
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
