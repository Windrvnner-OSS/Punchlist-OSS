// @vitest-environment node
import { expect, it } from 'vitest';
import { searchArm } from './arms';
import type { LabelledQuestion } from './room';
import { fuse, searchWithVariants, standInWriter } from './variants';

const paraphrase: LabelledQuestion = {
  text: 'early cancellation',
  cls: 'paraphrase',
  docId: 'term',
  phrase: 'premature termination',
};
const rival: LabelledQuestion = {
  text: 'ending occupancy',
  cls: 'paraphrase',
  docId: 'lease',
  phrase: 'rental renewal',
};

function smallRoom() {
  return searchArm([
    { id: 'term', name: 'Provision.pdf', pages: ['premature termination notice'] },
    { id: 'lease', name: 'Schedule.pdf', pages: ['rental renewal notice'] },
  ]);
}

it('keeps the baseline ranking with no variants', async () => {
  const { rankFor } = smallRoom();
  const query = 'termination notice';
  const partial: LabelledQuestion = { ...paraphrase, text: query, cls: 'partial' };
  const writer = standInWriter([partial, paraphrase, rival], { hitRate: 0, wrongRate: 0, seed: 1 });
  const rank = searchWithVariants(rankFor, writer);
  expect(await rankFor(query)).toEqual(['term', 'lease']);
  expect(await rank(query)).toEqual(await rankFor(query));
  expect(await rank(paraphrase.text)).toEqual([]);
});

it('finds the target first when a variant supplies the paraphrased clause', async () => {
  const { rankFor } = smallRoom();
  const writer = standInWriter([paraphrase, rival], { hitRate: 1, wrongRate: 0, seed: 1 });
  expect(await rankFor(paraphrase.text)).toEqual([]);
  expect(await searchWithVariants(rankFor, writer)(paraphrase.text)).toEqual(['term']);
});

it('ignores repeated variants and variants identical to the original', async () => {
  const { rankFor } = smallRoom();
  const query = 'premature';
  const variant = 'renewal';
  const rank = searchWithVariants(rankFor, async () => [variant]);
  const repeatedVariant = searchWithVariants(rankFor, async () => [variant, variant]);
  const repeatedOriginal = searchWithVariants(rankFor, async (original) => [original, variant, original]);
  expect(await rank(query)).toEqual(['term', 'lease']);
  expect(await repeatedVariant(query)).toEqual(['term', 'lease']);

  const sharedQuery = 'termination notice';
  expect(await rank(sharedQuery)).toEqual(['lease', 'term']);
  expect(await repeatedOriginal(sharedQuery)).toEqual(['lease', 'term']);
});

it.each(['', 'the and of'])('ranks nothing for a query with no search words (%j)', async (query) => {
  const { rankFor } = smallRoom();
  const writer = standInWriter([paraphrase, rival], { hitRate: 1, wrongRate: 1, seed: 1 });
  expect(await searchWithVariants(rankFor, writer)(query)).toEqual([]);
});

it('lets a wrong variant displace the target from first place', async () => {
  const { rankFor } = smallRoom();
  const partial: LabelledQuestion = { ...paraphrase, text: 'termination notice', cls: 'partial' };
  const writer = standInWriter([partial, rival], { hitRate: 0, wrongRate: 1, seed: 1 });
  expect(await rankFor(partial.text)).toEqual(['term', 'lease']);
  expect(await searchWithVariants(rankFor, writer)(partial.text)).toEqual(['lease', 'term']);
});

it('uses the wrong rate only after a miss', async () => {
  const writer = standInWriter([paraphrase, rival], { hitRate: 1, wrongRate: 1, seed: 1 });
  expect(await writer(paraphrase.text)).toEqual(['premature termination']);
});

it('repeats the same mixture of hits and misses for the same seed', async () => {
  const write = () => standInWriter([paraphrase, rival], { hitRate: 0.5, wrongRate: 0, seed: 1 });
  const variants = async (writer: ReturnType<typeof write>) =>
    Promise.all(Array.from({ length: 12 }, () => writer(paraphrase.text)));
  const first = await variants(write());
  expect(first).toContainEqual([]);
  expect(first).toContainEqual(['premature termination']);
  expect(await variants(write())).toEqual(first);
});

it('counts each document once per list and breaks score ties deterministically', () => {
  const lists = [['z', 'b', 'b', 'b'], ['c'], ['a'], ['b', 'z']];
  expect(fuse(lists)).toEqual(['z', 'b', 'a', 'c']);
  expect(fuse(lists)).toEqual(['z', 'b', 'a', 'c']);
});
