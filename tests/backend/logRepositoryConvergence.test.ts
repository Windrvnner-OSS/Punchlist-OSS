// @vitest-environment node
import { it, expect } from 'vitest';
import { Store } from '../../src/app/store';
import { CreateDeal } from '../../src/app/commands/deals';
import {
  CreateQuestion,
  EditQuestionField, DeleteQuestion,
  RestoreQuestion
} from '../../src/app/commands/questions';
import { dealQuestions } from '../../src/app/state';
import { val, carry, pcAt } from './logRepositoryKit';

// Checkpoints from the original continuous Mulberry32 sequence. Each group runs ten complete histories.
const seedCheckpoints = [544, 2063687539, 272419317, -2022802181, 1304556154, 1408794942];

function fuzzRandom(seed: number) {
  return (limit: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
  };
}

async function fuzzChange(
  store: Store, dealId: string, rnd: ReturnType<typeof fuzzRandom>, step: number, made: Set<string>,
) {
  const questions = dealQuestions(store.get(), dealId);
  const gone = Object.values(store.get().tombstones ?? {}).filter((entry) => entry.kind === 'question');
  const what = rnd(4);
  // A refusal is ordinary use. Compare final records across PCs instead of checking individual command results.
  if (what === 0 && gone.length) {
    await store.dispatch(RestoreQuestion, { dealId, questionId: gone[rnd(gone.length)].id });
  } else if (what === 1 && questions.length) {
    await store.dispatch(DeleteQuestion, { dealId, questionId: questions[rnd(questions.length)].id });
  } else if (what === 2 && questions.length) {
    await store.dispatch(EditQuestionField, {
      dealId, questionId: questions[rnd(questions.length)].id, field: 'text', value: `Edited at step ${step}`,
    });
  } else {
    await store.dispatch(CreateQuestion, { dealId, text: `Added at step ${step}` });
    for (const question of dealQuestions(store.get(), dealId)) made.add(question.id);
  }
}

async function fuzzHistory(rnd: ReturnType<typeof fuzzRandom>, run: number) {
  const pcs = [pcAt('Office', 'adoe', 0), pcAt('Home', 'sroe', 240_000), pcAt('Laptop', 'kroe', -180_000)];
  const first = pcs[0].open();
  await first.store.boot();
  val(await first.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }));
  const dealId = Object.keys(first.store.get().deals)[0];
  for (let index = 0; index < 3; index++) {
    val(await first.store.dispatch(CreateQuestion, { dealId, text: `Question ${index}` }));
  }
  for (const other of pcs.slice(1)) carry(pcs[0].shared, other.shared);
  const made = new Set(dealQuestions(first.store.get(), dealId).map((question) => question.id));
  for (let step = 0; step < 30; step++) {
    const pc = pcs[rnd(3)];
    pc.tick(rnd(5_000));
    if (rnd(3) === 0) {
      carry(pc.shared, pcs[rnd(3)].shared);
      continue;
    }
    const { store } = pc.open();
    await store.boot();
    await store.loadDeal(dealId, { gaps: false });
    await fuzzChange(store, dealId, rnd, step, made);
  }
  syncFuzzPeers(pcs);
  await expectFuzzConvergence(pcs, dealId, made, run);
}

function syncFuzzPeers(pcs: ReturnType<typeof pcAt>[]) {
  for (let pass = 0; pass < 2; pass++) {
    for (const left of pcs) {
      for (const right of pcs) carry(left.shared, right.shared);
    }
  }
}

async function expectFuzzConvergence(
  pcs: ReturnType<typeof pcAt>[], dealId: string, made: Set<string>, run: number,
) {
  const ends = [];
  for (const pc of pcs) {
    const { repo } = pc.open();
    await repo.ready();
    const questions = val(await repo.list('question', dealId));
    const tombstones = val(await repo.list('tombstone', dealId));
    const here = new Set([...questions, ...tombstones].map((record) => record.id));
    expect([...made].filter((id) => !here.has(id)), `run ${run}: questions in neither list`).toEqual([]);
    ends.push(JSON.stringify([questions.map((record) => record.id), tombstones.map((record) => record.id)]));
  }
  expect(new Set(ends).size, `run ${run}: the PCs differ`).toBe(1);
}

it.each(seedCheckpoints.map((seed, group) => ({ seed, start: group * 10 })))(
  'three PCs on clocks minutes apart converge after partial syncs, histories starting at $start',
  async ({ seed, start }) => {
    const rnd = fuzzRandom(seed);
    for (let run = start; run < start + 10; run++) await fuzzHistory(rnd, run);
  },
);
