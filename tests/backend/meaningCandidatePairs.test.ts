import { expect, test } from 'vitest';
import { candidatePairKey } from '../../src/backend/meaningSearch';
import { hostMeaning } from '../../src/host/meaningWorkerClient';
import { dealId, fakeEncoder, localPath, start } from './meaningIndexKit';

test('scores only nominated edges using the best passage cosine without embedding a query', async () => {
  const encoder = fakeEncoder();
  encoder.encode.mockImplementation(async (_model, _kind, texts) => {
    const vectors = new Float32Array(texts.length * 384);
    for (const [index, text] of texts.entries()) {
      vectors[index * 384 + (text === 'vertical' ? 1 : 0)] = text === 'opposite' ? -1 : 1;
    }
    return vectors;
  });
  const index = start('small', encoder);
  async function* passages(...texts: string[]) {
    yield texts;
  }
  await index.put(dealId, 'a', passages('vertical', 'horizontal'));
  await index.put(dealId, 'b', passages('opposite', 'horizontal'));
  await index.put(dealId, 'c', passages('opposite'));
  encoder.encode.mockClear();

  const batch = await index.scoreCandidatePairs(dealId, [['a', 'b'], ['a', 'c'], ['b', 'missing']]);
  expect(batch).toEqual({ model: 'small', scores: new Map([['["a","b"]', 1], ['["a","c"]', 0]]) });
  const reversed = await index.scoreCandidatePairs(dealId, [['b', 'a']]);
  expect(reversed.scores.get(candidatePairKey(['a', 'b']))).toBe(1);
  expect(encoder.encode).not.toHaveBeenCalled();
});

test('an empty serving index produces no scores', async () => {
  const index = start();
  expect((await index.scoreCandidatePairs(dealId, [['a', 'b']])).scores.size).toBe(0);
});

test('a disabled local index scores nothing', async () => {
  const search = hostMeaning(localPath, { meaningSearch: false, meaningModel: 'small' });
  expect(await search?.scoreCandidatePairs(dealId, [['a', 'b']])).toBeUndefined();
});
