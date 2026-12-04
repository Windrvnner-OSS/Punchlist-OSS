import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { make } from './conversationsKit';

type Session = ReturnType<typeof createCatalogSession>;

export async function usingWindow(run: (world: ReturnType<typeof make>, session: Session) => Promise<void>) {
  const world = make();
  const session = createCatalogSession(world.store, { kind: 'desktop', window: true });
  try {
    await run(world, session);
  } finally {
    session.dispose();
    await world.store.quiesce();
  }
}
