import { onTestFinished } from 'vitest';
import { disk, memRepo } from '../adapters/memRepo';
import { largeDeal, make } from './dealKit';

type MakeOptions = Omit<NonNullable<Parameters<typeof make>[0]>, 'repo'>;
type FixtureIds = Record<string, string>;

/** Build the real records once, then give every case a fresh Store and private copies of both journals. */
export function savedDealFixture<Ids extends FixtureIds>(seed: (made: ReturnType<typeof make>) => Promise<Ids>) {
  async function snapshot() {
    const saved = disk();
    const made = make({ repo: memRepo(undefined, saved) });
    try {
      return { saved, ids: await seed(made) };
    } finally {
      made.store.dispose();
    }
  }

  let ready: ReturnType<typeof snapshot> | undefined;
  return async (options: MakeOptions = {}) => {
    ready ??= snapshot();
    const { saved, ids } = await ready;
    const repo = memRepo(undefined, { shared: saved.shared.copy(), local: saved.local.copy() });
    const made = make({ ...options, repo });
    onTestFinished(() => { made.store.dispose(); });
    await made.store.boot();
    for (const id of Object.values(ids)) await made.store.loadDeal(id);
    return { ...made, ...ids };
  };
}

export const savedLargeDeal = savedDealFixture(async (made) => ({ dealId: await largeDeal(made) }));
