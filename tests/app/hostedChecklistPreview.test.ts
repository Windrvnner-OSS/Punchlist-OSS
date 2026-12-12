import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { fail, ok, resultValue } from '../../src/domain/result';
import { tableFrom } from '../../src/domain/sheets';
import { setup } from '../backend/reviewKit';
import { checklistOmissions } from '../fixtures/checklistOmissions';
import { recoveryApp } from './recoveryKit';

vi.setConfig(processDeadlines('testTimeout'));

const text = 'Provide the signed lease\nFor counsel only\nProvide the signed lease\nSend the cap table';
const path = '/imports/Checklist.txt';
const file = (name: string, content: string) => ok({ name, bytes: new TextEncoder().encode(content) });

async function previewFixture() {
  const { store, saved } = recoveryApp();
  await store.boot();
  const read = vi.fn<NonNullable<typeof store.services.ai.readList>>(async () => ok({ lines: [
    { n: 1, k: 'item' }, { n: 2, k: 'left' }, { n: 3, k: 'item' }, { n: 4, k: 'item' },
  ] }));
  store.services.ai.readList = read;
  store.services.ai.sameMeaning = async () => ok({ pairs: [] });
  store.services.ai.reword = async () => ok([{ at: 2, text: 'Provide the capitalization table' }]);
  store.services.fs.readPath = async () => file('Checklist.txt', text);
  const peer = createCatalogSession(store);
  const dispatch = async (input: { path?: string; [field: string]: unknown }) => {
    const request = { name: 'PreviewChecklistImport', input };
    if (!input.path) return peer.dispatch(request);
    // an outside caller reads the file itself and stages it; the host takes the grant once
    const opened = await store.services.fs.readPath!(input.path);
    if (!opened.ok) return opened;
    // from here only the staged bytes may be read: the host never reads a path for an outside caller
    store.services.fs.readPath = async () => fail({ kind: 'failed', message: 'The host does not read paths' });
    const { name, bytes } = opened.value;
    const staged = { name, arrayBuffer: async () => bytes.slice().buffer };
    return peer.dispatch({ ...request, fileGrant: 'staged' }, () => ok(staged));
  };
  const before = store.get();
  const shared = saved.shared.copy().files;
  const local = saved.local.copy().files;
  const unchanged = () => {
    expect(store.get()).toBe(before);
    expect(saved.shared.files).toEqual(shared);
    expect(saved.local.files).toEqual(local);
  };
  return { store, peer, dispatch, read, unchanged };
}

function previewData<T>(result: Awaited<ReturnType<ReturnType<typeof createCatalogSession>['dispatch']>>): T {
  const outcome = resultValue(result);
  if (outcome.kind !== 'action') throw new Error('Expected an action result');
  return outcome.data as T;
}

it.each([{ text }, { path }])('returns all review data without writing for %o', async (input) => {
  const { dispatch, unchanged } = await previewFixture();
  const result = await dispatch({ layer: 'broad', ...input });
  expect(previewData(result)).toMatchObject({
    preview: expect.any(String),
    items: { page: 1, total: 3, items: [
      { at: 0, text: 'Provide the signed lease' }, { at: 1, text: 'Provide the signed lease' },
      { at: 2, text: 'Send the cap table' },
    ] },
    left: { total: 1, items: [{ line: 2, text: 'For counsel only' }] },
    duplicates: { total: 1, items: [{ a: 0, b: 1, inAgainst: false }] },
    rewords: { total: 1, items: [{ at: 2, text: 'Provide the capitalization table' }] },
    omissions: { total: 1, items: [{ line: 2, text: 'For counsel only', included: false }] },
    revisions: { destination: null },
  });
  unchanged();
});

it('includes selected source lines as written and applies both model toggles', async () => {
  const { dispatch, unchanged } = await previewFixture();
  const input = { layer: 'broad', text, bringIn: [2], askSame: false, askReword: false };
  expect(previewData(await dispatch(input))).toMatchObject({
    items: { total: 4, items: expect.arrayContaining([{ at: 1, text: 'For counsel only', workstream: 'Other' }]) },
    left: { total: 0 },
    omissions: { total: 1, items: [{ line: 2, text: 'For counsel only', included: true }] },
    duplicates: { total: 0 }, rewords: { total: 0 }, asked: { same: 'off', reword: 'off' },
  });
  unchanged();
});

it.each(['Diligence', 'dILIGENCE'])('uses worksheet %s, heading and columns without a model read', async (sheet) => {
  const { store, read, dispatch, unchanged } = await previewFixture();
  store.services.fs.readPath = async () => file('Checklist.xlsx', 'Workbook fixture');
  const sheets = [
    { name: 'Cover', grid: [['Notes'], ['Do not import']] },
    { name: 'Diligence', grid: [
      ['Title'], [], ['Area', '', 'Request', 'Group'], ['Legal', '', 'Lease', 'Property'], ['Note for counsel'],
    ] },
  ];
  store.services.sheets.read = async (_bytes, _name, options) => {
    const table = tableFrom(sheets, options);
    return table ? ok(table) : fail({ kind: 'invalid', message: 'No table' });
  };
  const input = {
    path: '/imports/Checklist.xlsx', layer: 'broad', sheet, headerRow: 3,
    columns: { item: 3, section: 1, subsection: 4 }, askSame: false, askReword: false,
  };
  expect(previewData(await dispatch(input))).toMatchObject({
    file: 'Checklist.xlsx',
    items: { total: 1, items: [{ at: 0, text: 'Lease', section: 'Legal', subsection: 'Property' }] },
    left: { total: 1, items: [{ line: 5, text: 'Note for counsel\t\t\t' }] },
    omissions: { total: 1, items: [{ line: 5, text: 'Note for counsel\t\t\t', included: false }] },
  });
  expect(read).not.toHaveBeenCalled();
  unchanged();
});

it('asks for the file to be staged first when a path comes without a grant', async () => {
  const { peer, unchanged } = await previewFixture();
  const input = { layer: 'broad', path };
  expect(await peer.dispatch({ name: 'PreviewChecklistImport', input })).toMatchObject({
    ok: false,
    error: { code: 'invalid', message: expect.stringContaining('stage the file first'), fix: expect.any(String) },
  });
  unchanged();
});

it('keeps exact repeats and items when the model cannot complete the review', async () => {
  const { store, dispatch, unchanged } = await previewFixture();
  store.services.ai.sameMeaning = async () => fail({ kind: 'failed', message: 'Comparison failed after retries' });
  store.services.ai.reword = async () => fail({ kind: 'failed', message: 'Wording failed after retries' });
  expect(previewData(await dispatch({ layer: 'broad', text }))).toMatchObject({
    asked: { same: 'failed', reword: 'failed' }, items: { total: 3 }, duplicates: { total: 1 },
    reviewErrors: {
      same: {
        code: 'failed', message: 'Comparison failed after retries', fix: expect.stringContaining('--ask-same false'),
      },
      reword: {
        code: 'failed', message: 'Wording failed after retries', fix: expect.stringContaining('--ask-reword false'),
      },
    },
  });
  unchanged();
});

it.each([
  ['no path or paste', {}, 'invalid'],
  ['wrong extension', { path: '/imports/Checklist.pdf' }, 'invalid'],
  ['empty file', { path: '/imports/Empty.txt' }, 'invalid'],
  ['empty paste', { text: '  \n ' }, 'rejected'],
  ['no items read', { text: 'Only a note' }, 'rejected'],
  ['unknown flag', { text, bogus: true }, 'invalid'],
])('reports a usable fix for %s and writes nothing', async (_case, input, code) => {
  const { store, dispatch, unchanged } = await previewFixture();
  store.services.fs.readPath = async (given) => file(given.split('/').pop()!, given.endsWith('Empty.txt') ? '' : text);
  store.services.ai.readList = async () => ok({ lines: [{ n: 1, k: 'left' }] });
  expect(await dispatch({ layer: 'broad', ...input })).toMatchObject({
    ok: false, error: { code, message: expect.any(String), fix: expect.any(String) },
  });
  unchanged();
});

it('pages one reviewed copy of all 2,376 items and keeps the handle on its peer', async () => {
  const { store, dispatch, read, unchanged } = await previewFixture();
  const fixture = checklistOmissions();
  const items = Array.from({ length: 2_376 }, (_, index) => `Diligence request ${index + 1}`);
  const source = [...items, ...fixture.explicit].join('\n');
  read.mockResolvedValue(ok({ lines: [
    ...items.map((_, at) => ({ n: at + 1, k: 'item' as const })),
    ...fixture.explicit.map((_, at) => ({ n: items.length + at + 1, k: 'left' as const })),
  ] }));
  type Data = { preview: string; items: { items: { at: number; text: string }[]; total: number; pages: number } };
  const first = previewData<Data>(await dispatch({ layer: 'broad', text: source, askSame: false, askReword: false }));
  expect(typeof first.items.total).toBe('number');
  expect(first.items).toMatchObject({ total: 2376, pages: 96 });
  const actual = [...first.items.items];
  for (let page = 2; page <= first.items.pages; page++) {
    const next = previewData<Data>(await dispatch({ previewHandle: first.preview, page }));
    expect(next.preview).toBe(first.preview);
    actual.push(...next.items.items);
  }
  expect(actual).toEqual(items.map((text, at) => ({ at, text, workstream: 'Other' })));
  expect(read).toHaveBeenCalledTimes(1);
  const other = createCatalogSession(store);
  expect(await other.dispatch({ name: 'PreviewChecklistImport', input: { previewHandle: first.preview, page: 2 } }))
    .toMatchObject({ ok: false, error: { code: 'notFound', fix: expect.any(String) } });
  other.dispose();
  unchanged();
});

it.each(['failed', 'empty'])('reports a %s model read after quiet retries without writing', async (failure) => {
  const { store, dispatch, unchanged } = await previewFixture();
  const model = setup(() => {
    if (failure === 'failed') throw new Error('The service failed');
    return '';
  }, {}, { retry: { retries: 2, waitMs: 0 } });
  store.services.ai.readList = model.ai.readList;
  expect(await dispatch({ layer: 'broad', text })).toMatchObject({
    ok: false, error: { code: 'failed', message: expect.any(String), fix: expect.stringContaining('preview') },
  });
  expect(model.calls).toHaveLength(3);
  unchanged();
});

it('does not accept client-supplied items as a hosted apply', async () => {
  const { peer, unchanged } = await previewFixture();
  const input = {
    layer: 'broad', items: [{ text: 'Unreviewed' }], file: '', revisions: { destination: null },
  };
  expect(await peer.dispatch({ name: 'ApplyChecklistImport', input })).toMatchObject({
    ok: false, error: { code: 'invalid', fix: expect.stringContaining('preview-handle') },
  });
  unchanged();
});
