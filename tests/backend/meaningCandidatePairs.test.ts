import { expect, test } from 'vitest';
import { candidatePairKey, mutualMeaningNeighbours } from '../../src/backend/meaningSearch';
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

test('shared scores give mutual neighbours with the local index disabled', async () => {
  const search = hostMeaning(localPath, { meaningSearch: false, meaningModel: 'small' });
  expect(await search?.scoreCandidatePairs(dealId, [['a', 'b']])).toBeUndefined();
  const peers = Array.from({ length: 11 }, (_, index) => `b${String(index).padStart(2, '0')}`);
  const pairs = [...peers].reverse().map((peer) => ['a', peer] as const);
  const shared = new Map(pairs.map((pair) => [candidatePairKey(pair), 0]));
  shared.set('["a","unlisted"]', 1);

  const mutual = mutualMeaningNeighbours([...pairs, ['a', 'missing']], shared);
  expect(mutual).toEqual(new Set(peers.slice(0, 10).map((peer) => JSON.stringify(['a', peer]))));
});
