// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { CreateFinding, DeleteFinding } from '../../src/app/commands/findings';
import { ImportIssuesList } from '../../src/app/commands/issuesList';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { dealFindings } from '../../src/app/state';
import { control } from '../../src/control';
import { fail, notFound, ok } from '../../src/domain/result';
import { ELSEWHERE } from '../adapters/memRepo';
import { val } from '../backend/reviewKit';
import { deferred } from '../host/hostLifecycleHarness';
import { emptyDeal, make, operations } from './dealKit';

const path = '/sibling/Issues.pdf';
const file = { name: 'Issues.pdf', bytes: Uint8Array.of(1, 2, 3) };
const doc = { doc: file.name, docId: 'doc_039058c6f2c0cb492c533b0a' };
const points = Array.from({ length: 500 }, (_, at) => ({
  n: String(at + 1), text: `Point ${at + 1}`, title: `Point ${at + 1}`, workstream: 'Legal',
}));

async function listDeal() {
  const attached = new Map<string, Uint8Array>();
  const attach = vi.fn(async (_dealId: string, source: typeof file) => {
    attached.set(doc.docId, source.bytes);
    return ok(doc);
  });
  const readPath = vi.fn(async () => ok(file));
  const app = make({
    fs: { readPath },
    docs: { attach, places: async (_dealId, docId) => attached.has(docId)
      ? ok([{ name: file.name, folder: '' }]) : fail(notFound('Document not attached')) },
  });
  const { store } = app;
  const dealId = await emptyDeal(app);
  val(await store.dispatch(CreateFinding, {
    dealId, title: 'Existing finding', body: ['Existing finding'], workstream: 'Legal',
  }));
  const finding = dealFindings(store.get(), dealId)[0];
  const read = vi.fn(async () => ok({
    points: [{ ...points[0], same: { finding: finding.id } }, ...points.slice(1)],
  }));
  store.services.ai.issuesList = read;
  const peer = createCatalogSession(store);
  const dispatch = (name: string, input: object = {}) => peer.dispatch({ name, input: { dealId, ...input } });
  return { ...app, dealId, finding, peer, dispatch, read, readPath, attach };
}

it('pages all 500 points with destinations without attaching the file or writing records', async () => {
  const { store, repo, dealId, finding, dispatch, read, attach } = await listDeal();
  const before = operations(store);
  const durable = await repo.list('finding', dealId);
  const pages = Math.ceil(points.length / control.limits.searchPage);
  const rows = [];
  for (let page = 1; page <= pages; page++) {
    const result = val(await dispatch('PreviewIssuesList', { path, page }));
    if (result.kind !== 'action') throw new Error('Expected a preview');
    const data = result.data as { items: unknown[]; total: number };
    expect(data.total).toBe(500);
    rows.push(...data.items);
  }
  expect(rows).toHaveLength(500);
  expect(rows[0]).toMatchObject({ n: '1', destination: { findingId: finding.id } });
  expect(rows[499]).toMatchObject({ n: '500', destination: { point: '500' } });
  expect(read).toHaveBeenCalledOnce();
  expect(attach).not.toHaveBeenCalled();
  expect(operations(store)).toBe(before);
  expect(await repo.list('finding', dealId)).toEqual(durable);
});

it.each(['typed path', 'one-use file grant'])('attaches the preview source once from a %s', async (sourceType) => {
  const { store, dealId, peer, dispatch, read, readPath, attach } = await listDeal();
  const take = vi.fn().mockReturnValueOnce(ok({
    name: file.name, arrayBuffer: async () => file.bytes.buffer,
  }));
  const preview = val(sourceType === 'typed path'
    ? await dispatch('PreviewIssuesList', { path })
    : await peer.dispatch({ name: 'PreviewIssuesList', input: { path, dealId }, fileGrant: 'staged' }, take));
  if (preview.kind !== 'action') throw new Error('Expected a preview');
  const { doc: source, items } = preview.data as { doc: typeof doc; items: unknown[] };
  expect(attach).not.toHaveBeenCalled();
  const resolve = () => store.services.docs.places(dealId, source.docId);
  expect(await resolve()).toMatchObject({ ok: false });
  expect(await dispatch('ApplyIssuesList', { doc: source, points: items })).toMatchObject({ ok: true });
  expect(attach).toHaveBeenCalledExactlyOnceWith(dealId, file);
  expect(await resolve()).toMatchObject({ ok: true });
  expect(readPath).toHaveBeenCalledTimes(sourceType === 'typed path' ? 1 : 0);
  expect(take).toHaveBeenCalledTimes(sourceType === 'typed path' ? 0 : 1);
  expect(read).toHaveBeenCalledOnce();
});

it('leaves a conflicted destination waiting and imports the other points', async () => {
  const { store, repo, dealId, finding, dispatch } = await listDeal();
  expect(repo.peer.edit('finding', finding.id, { ...finding, title: 'Peer version' }, ELSEWHERE)).toBe('conflict');
  await store.refreshSync();
  expect(store.get().conflicts[finding.id]).toBeDefined();
  expect(await dispatch('PreviewIssuesList', { path })).toMatchObject({
    ok: true, value: { data: {
      waiting: 1, items: expect.arrayContaining([expect.objectContaining({ n: '1', waiting: true })]),
    } },
  });
  expect(await dispatch('ApplyIssuesList', { path })).toMatchObject({
    ok: true, value: { kind: 'action', data: { created: 499, joined: 0, waiting: 1 } },
  });
  expect(store.get().findings[finding.id].onLists).toBeUndefined();
  expect(dealFindings(store.get(), dealId)).toHaveLength(500);
});

it('reports a repeat as unchanged and gives Undo only for the original import', async () => {
  const { store, dealId, finding, peer, dispatch } = await listDeal();
  const applied = val(await dispatch('ApplyIssuesList', { path }));
  if (applied.kind !== 'action') throw new Error('Expected an apply result');
  const { undo } = applied.data as { undo: { handle: string } };
  expect(undo.handle).toEqual(expect.any(String));
  const before = operations(store);
  expect(await dispatch('ApplyIssuesList', { path })).toMatchObject({
    ok: true, value: {
      kind: 'action', data: { created: 0, joined: 0, message: 'Every point is already on its finding' },
    },
  });
  expect(operations(store)).toBe(before);
  expect(await peer.dispatch({ name: 'Undo', input: { opId: undo.handle } })).toMatchObject({ ok: true });
  expect(dealFindings(store.get(), dealId)).toEqual([expect.objectContaining({ id: finding.id })]);
});

it('confirms removal by the list number that findings shows and keeps Undo', async () => {
  const { store, dealId, dispatch, peer } = await listDeal();
  val(await dispatch('ApplyIssuesList', { path }));
  const found = val(await peer.dispatch({ name: 'ListFindings', input: { deal: dealId } }));
  expect(found).toMatchObject({ kind: 'action', data: { issuesLists: [{ number: 1, name: file.name }] } });
  const pending = val(await dispatch('RemoveIssuesList', { list: 1 }));
  if (pending.kind !== 'confirmation') throw new Error('Expected removal confirmation');
  const removed = val(await peer.confirm(pending.receipt, { kind: 'approve' }));
  if (removed.kind !== 'command') throw new Error('Expected removal operation');
  expect(dealFindings(store.get(), dealId)).toHaveLength(1);
  expect(await peer.dispatch({ name: 'Undo', input: { opId: removed.opId } })).toMatchObject({ ok: true });
  expect(dealFindings(store.get(), dealId)).toHaveLength(500);
});


it('refuses an import whose destination disappeared while the command was queued', async () => {
  const { store, repo, dealId, finding, dispatch } = await listDeal();
  const held = deferred<void>();
  const deleting = deferred<void>();
  const transact = repo.transaction.bind(repo);
  const transactions = vi.spyOn(repo, 'transaction').mockImplementation(async (change) => {
    if (change.deletes?.some(({ kind, id }) => kind === 'finding' && id === finding.id)) {
      deleting.resolve();
      await held.promise;
    }
    return transact(change);
  });
  const targets = vi.spyOn(ImportIssuesList, 'targets');
  try {
    const deleted = store.dispatch(DeleteFinding, { dealId, findingId: finding.id });
    await deleting.promise;
    const importing = dispatch('ApplyIssuesList', { path });
    await vi.waitFor(() => expect(targets).toHaveBeenCalled());
    held.resolve();
    val(await deleted);
    expect(await importing).toMatchObject({ ok: false, error: {
      message: 'The findings on this list changed. Review the current preview before importing.',
    } });
    expect(dealFindings(store.get(), dealId)).toEqual([]);
  } finally {
    held.resolve();
    targets.mockRestore();
    transactions.mockRestore();
  }
});

async function conflictedDeal() {
  const app = await listDeal();
  const { store, repo, finding } = app;
  expect(repo.peer.edit('finding', finding.id, { ...finding, title: 'Peer version' }, ELSEWHERE)).toBe('conflict');
  await store.refreshSync();
  expect(store.get().conflicts[finding.id]).toBeDefined();
  return app;
}

it('says how many points wait on a finding in two versions while the rest import', async () => {
  const { dispatch } = await conflictedDeal();
  const applied = val(await dispatch('ApplyIssuesList', { path }));
  if (applied.kind !== 'action') throw new Error('Expected an apply result');
  expect(applied.data).toMatchObject({
    created: 499, waiting: 1,
    message: '1 point waits on a finding in two versions',
  });
});

it.each([
  [1, '1 point waits on a finding in two versions'],
  [40, '40 points wait on a finding in two versions'],
])('says so when all %i point(s) wait and nothing imports', async (count, message) => {
  const { store, dealId, finding, dispatch, repo } = await conflictedDeal();
  const rows = points.slice(0, count).map((point) => ({ ...point, same: { finding: finding.id } }));
  store.services.ai.issuesList = vi.fn(async () => ok({ points: rows }));
  const before = await repo.list('finding', dealId);
  const applied = val(await dispatch('ApplyIssuesList', { path }));
  if (applied.kind !== 'action') throw new Error('Expected an apply result');
  expect(applied.data).toMatchObject({ created: 0, joined: 0, waiting: count, message });
  expect(await repo.list('finding', dealId)).toEqual(before);
});
