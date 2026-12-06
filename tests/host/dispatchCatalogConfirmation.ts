import { expect, test } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { noCatalogEffects, withCatalogHost } from './dispatchCatalogFixture';
import { processTimeout } from './hostLifecycleHarness';

const deferred = [
  'KeepQaLog', 'MoveQaLogFolder', 'ImportQuestions', 'ImportIssuesList', 'RequestDraft', 'AddUnresolved',
  'RunNotice', 'DismissNotice', 'constructor',
];

test('the hosted catalog refuses deferred and private inputs before accessing them', async () => {
  await withCatalogHost((host) => noCatalogEffects(host, async (store) => {
    const peer = createCatalogSession(store);
    const names = describeCatalog().map(({ name }) => name);
    for (const name of deferred) {
      expect(names).not.toContain(name);
      expect(await peer.dispatch({
        name,
        get input(): never { throw new Error('Unexpected input access'); },
      })).toMatchObject({ ok: false, error: { kind: 'notFound', recordId: name } });
    }
    peer.dispose();
  }));
}, processTimeout);
