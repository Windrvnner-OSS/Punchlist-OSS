// @vitest-environment node
// How far a deal's indexing has got is an action: it returns the poll and the review's progress as data.
import { describe, expect, it } from 'vitest';
import { CATALOG } from '../fixtures/catalogEntries';
import { IndexingProgress } from '../../src/app/actions/indexingProgress';
import { startCommittedIndexing } from '../../src/app/indexStarts';
import { CreateDeal } from '../../src/app/commands/deals';
import { mockFirstPass } from '../adapters/mocks';
import { make } from './dealKit';

const FOLDERS = [
  { path: 'C:\\Deals\\Proseware\\VDR export', label: 'Data room', files: 900, size: '2.0 GB' },
  { path: 'C:\\Deals\\Proseware\\Legal', label: 'Legal', files: 420, size: '0.9 GB' },
  { path: 'C:\\Deals\\Proseware\\Finance', label: 'Finance', files: 280, size: '0.6 GB' },
];
const TOTAL = FOLDERS.reduce((sum, folder) => sum + folder.files, 0);

async function dealWithFolders() {
  const made = make();
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: FOLDERS });
  const dealId = Object.values(made.store.get().deals)[0].id;
  const folders = made.store.get().deals[dealId].folders;
  return { ...made, dealId, folders };
}

describe('the indexing progress action', () => {
  it('is in the catalog as an action that the window does not ask about', () => {
    const found = CATALOG.find((entry) => entry.name === 'IndexingProgress');
    expect(found).toBe(IndexingProgress);
    expect(found).toMatchObject({ kind: 'action', confirms: false });
  });

  it('says done with no folders before indexing starts', async () => {
    const { store, dealId } = await dealWithFolders();
    const result = await IndexingProgress.run(store, { dealId });
    expect(result.ok && result.value.indexing).toEqual({
      folders: [], log: [], done: true, documents: { read: 0, unreadable: 0, undescribed: 0, notHere: 0 },
    });
  });

  it('shows the indexed count rising to the files and then done', async () => {
    const { store, dealId, folders } = await dealWithFolders();
    expect(TOTAL).toBeGreaterThanOrEqual(1500);
    await store.services.docs.index(dealId, folders);
    const indexedCounts: number[] = [];
    let last = await IndexingProgress.run(store, { dealId });
    for (let call = 0; call < 20 && last.ok && !last.value.indexing.done; call++) {
      indexedCounts.push(last.value.indexing.folders.reduce((sum, folder) => sum + folder.indexed, 0));
      last = await IndexingProgress.run(store, { dealId });
    }
    expect(indexedCounts.length).toBeGreaterThan(1);
    expect(indexedCounts).toEqual([...indexedCounts].sort((a, b) => a - b));
    expect(last.ok && last.value.indexing.done).toBe(true);
    const shown = last.ok ? last.value.indexing.folders : [];
    expect(shown.map((folder) => folder.indexed)).toEqual(shown.map((folder) => folder.files));
  });

  it('gives the review progress as the model service has it', async () => {
    const { store, repo, opts, dealId } = await dealWithFolders();
    await mockFirstPass(repo, dealId, opts);
    const result = await IndexingProgress.run(store, { dealId });
    const progress = store.services.ai.progress;
    if (!progress) throw new Error('the mock model service has no progress');
    const expected = await progress(dealId);
    if (!result.ok || !expected.ok) throw new Error('the progress could not be read');
    expect(result.value.review?.checklist).toEqual(expected.value.checklist);
    expect(result.value.review?.checklist.items).toBeGreaterThan(0);
  });

  it('leaves the review out when the model service has no progress', async () => {
    const { store, dealId } = await dealWithFolders();
    store.services.ai.progress = undefined;
    const result = await IndexingProgress.run(store, { dealId });
    expect(result.ok && 'review' in result.value).toBe(false);
  });

  it('fails with the review service text when progress fails', async () => {
    const { store, dealId } = await dealWithFolders();
    const error = { kind: 'failed' as const, message: 'the review is unreadable' };
    store.services.ai.progress = async () => ({ ok: false, error });
    expect(await IndexingProgress.run(store, { dealId })).toEqual({ ok: false, error });
  });

  it('fails with the thrown text when the poll throws', async () => {
    const { store, dealId } = await dealWithFolders();
    store.services.docs.poll = async () => { throw new Error('index gone'); };
    const result = await IndexingProgress.run(store, { dealId });
    expect(result).toMatchObject({ ok: false, error: { kind: 'failed', message: 'index gone' } });
  });

  it('is not found for an unknown deal', async () => {
    const { store } = await dealWithFolders();
    const result = await IndexingProgress.run(store, { dealId: 'missing' });
    expect(result).toEqual({ ok: false, error: { kind: 'notFound', message: 'Deal not found', recordId: 'missing' } });
  });
});

it('counts document read states separately from review progress', async () => {
  const { store, dealId } = await dealWithFolders();
  store.services.docs.list = async () => ({
    ok: true,
    value: [
      { docId: 'scan', name: 'Scan.pdf', folder: 'Legal',
        state: { present: true, read: { kind: 'read' } } },
      { docId: 'locked', name: 'Protected.pdf', folder: 'Legal',
        state: { present: true, read: { kind: 'unreadable', reason: 'Password required' } } },
      { docId: 'remote', name: 'Remote.pdf', folder: 'Tax',
        state: { present: false, read: { kind: 'read' } } },
      { docId: 'draft', name: 'Draft.pdf', folder: 'Legal',
        state: { present: true, read: { kind: 'undescribed', tries: 3 } } },
    ],
  });
  expect(await IndexingProgress.run(store, { dealId })).toMatchObject({
    ok: true, value: { indexing: { documents: { read: 1, unreadable: 1, undescribed: 1, notHere: 1 } } },
  });
});

it('identifies the deal if a requested folder is no longer committed', async () => {
  const { store, dealId, folders } = await dealWithFolders();
  const absent = { ...folders[0], path: 'C:\\Removed folder' };
  const start = async () => { throw new Error('A missing folder must not be indexed'); };
  expect(await startCommittedIndexing(store, dealId, [absent], start, () => true)).toMatchObject({
    ok: false, error: { kind: 'notFound', recordId: dealId },
  });
});
