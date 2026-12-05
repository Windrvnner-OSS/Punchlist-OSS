import { expect } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import type { Store } from '../../src/app/store';
import { resultValue } from '../../src/domain/result';
import type { Repository } from '../../src/ports';
import { seedCatalogPortfolio, withCatalogHost } from '../host/dispatchCatalogFixture';
import { make } from './conversationsKit';

type Session = ReturnType<typeof createCatalogSession>;

export async function usingHostedCatalog(
  run: (world: ReturnType<typeof make>, session: Session) => Promise<void>,
) {
  const world = make();
  const session = createCatalogSession(world.store, { kind: 'outside' });
  try {
    await run(world, session);
  } finally {
    session.dispose();
    await world.store.quiesce();
  }
}

export async function preview(session: Session, request: Parameters<Session['dispatch']>[0]) {
  const result = resultValue(await session.dispatch(request));
  if (result.kind !== 'confirmation') throw new Error(`Expected ${request.name} confirmation`);
  return result;
}

type Portfolio = { store: Store; repo: Repository; dealId: string; session: Session };

export async function usingPortfolio(run: (portfolio: Portfolio) => Promise<void>) {
  let dealId!: string;
  await withCatalogHost(async (host) => {
    const { store, backend: { repo } } = host.active()!;
    await store.loadDeal(dealId);
    expect(Object.keys(store.get().questions)).toHaveLength(2376);
    expect(Object.keys(store.get().conflicts)).toHaveLength(101);
    const session = createCatalogSession(store, { kind: 'outside' });
    try {
      await run({ store, repo, dealId, session });
    } finally {
      session.dispose();
    }
  }, async (options) => { ({ dealId } = await seedCatalogPortfolio(options)); });
}
