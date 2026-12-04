import { expect, test } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { noCatalogEffects, withCatalogHost } from './dispatchCatalogFixture';
import { processTimeout } from './hostLifecycleHarness';

const deferred = [
  'AddFolders', 'KeepQaLog', 'SetQaLogFolder', 'KeepImportedLog', 'UpdateQaLog', 'ExportQuestions', 'ExportFindings',
  'MakeDealMemo', 'ReadCitedPage', 'ReadChecklistImport', 'ReviewChecklistImport', 'PreviewChecklistImport',
  'ApplyChecklistImport', 'PreviewQaImport', 'ApplyQaImport', 'PreviewIssuesList', 'ApplyIssuesList',
  'UndoLastImport', 'UndoChecklistImport', 'RestoreFolder', 'RunNotice', 'DismissNotice',
  'SubmitRetainedQaImport', 'constructor',
];

test('both hosted peers refuse deferred and private inputs before accessing them', async () => {
  await withCatalogHost((host) => noCatalogEffects(host, async (store) => {
    for (const kind of ['desktop', 'outside'] as const) {
      const peer = createCatalogSession(store, { kind });
      const names = describeCatalog(kind).map(({ name }) => name);
      for (const name of deferred) {
        expect(names).not.toContain(name);
        expect(await peer.dispatch({
          name,
          get input(): never { throw new Error('Unexpected input access'); },
        })).toMatchObject({ ok: false, error: { kind: 'notFound', recordId: name } });
      }
      expect(await peer.dispatch({
        name: 'CreateDeal', input: { name: 'Files', folders: [{ path: 'unselected' }] },
      })).toMatchObject({ ok: false, error: { kind: 'notFound', recordId: 'CreateDeal' } });
      peer.dispose();
    }
  }));
}, processTimeout);
