// @vitest-environment node
import { expectOk } from '../expectOk';
import { expect, test, vi } from 'vitest';
import { dealQuestions } from '../../src/app/state';
import { processTimeout } from '../deadlines';
import { stageFileAtPath } from '../../src/host/stageFile';
import { catalogJson, createCatalogPeer } from '../../src/host/catalogPeer';
import type { FolderRuntime } from '../../src/host/runtime';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { ActionOutcome } from '../../src/app/dispatchCatalog';
import { resultValue, type Result } from '../../src/domain/result';
import { largeDeal, emptyDeal, make } from '../app/dealKit';

test('catalog staging accepts empty bytes but refuses missing bytes', async () => {
  const retirement = new AbortController();
  const runtime = { retired: retirement.signal } as FolderRuntime;
  const signal = new AbortController().signal;
  const outside = createCatalogPeer(signal);
  const request = { method: 'catalog.stageFile' as const, payload: { name: 'é log.csv' } };
  const framed = { ...request, bytes: new Uint8Array() };
  await expect(outside(runtime, framed)).resolves.toMatchObject({
    ok: true, value: { fileGrant: expect.any(String) },
  });
  await expect(outside(runtime, request)).resolves.toMatchObject({ ok: false, error: { kind: 'invalid' } });
});

test('hosted spreadsheet intake uses the grant, not a caller path', async () => {
  const made = make();
  const { store } = made;
  const dealId = await emptyDeal(made);
  const reads = vi.fn(async () => { throw new Error('Unexpected path read'); });
  store.services.fs.readPath = reads;
  const retirement = new AbortController();
  const runtime = { store, retired: retirement.signal } as FolderRuntime;
  const owner = new AbortController();
  const peer = createCatalogPeer(owner.signal);
  const other = createCatalogPeer(new AbortController().signal);
  const stage = { method: 'catalog.stageFile' as const, payload: { name: 'Questions été.csv' },
    bytes: Buffer.from('No.,Question,Submitted by\n1,Exact question?,Counsel') };
  const preview = { method: 'catalog.dispatch' as const, payload: { name: 'PreviewQaImport', input: { dealId } } };
  const unnamed = { ...preview, payload: { ...preview.payload, input: { dealId, path: '/etc/hostname' } } };
  const stageFirst = { ok: false, error: { message: 'stage the file first: pass the file with fileGrant' } };
  expect(await peer(runtime, unnamed)).toMatchObject(stageFirst);
  expect(reads).not.toHaveBeenCalled();
  const staged = await peer(runtime, stage);
  expectOk(staged);
  const { fileGrant } = resultValue(staged as Result<{ fileGrant: string }>);
  const request = { ...preview, payload: { ...preview.payload, fileGrant } };
  expect(await other(runtime, request)).toMatchObject({
    ok: false, error: { kind: 'notFound', recordId: undefined, message: 'Unknown or spent file grant' },
  });
  expect(await peer(runtime, {
    method: 'catalog.confirm', payload: { receipt: 'old-receipt', answer: { kind: 'approve' } },
  })).toMatchObject({
    ok: false, error: { kind: 'notFound', recordId: undefined, message: 'Confirmation is no longer available' },
  });
  expect(await peer(runtime, { ...request, bytes: stage.bytes })).toMatchObject({ ok: false });
  expect(await peer(runtime, { ...unnamed, payload: { ...unnamed.payload, fileGrant } })).toMatchObject({ ok: false });
  const racing = await Promise.all([peer(runtime, request), peer(runtime, request)]);
  expect(racing.filter(({ ok }) => ok)).toHaveLength(1);
  expect(racing.find(({ ok }) => ok)).toMatchObject({
    ok: true, value: { kind: 'action', data: { items: [{ input: { text: 'Exact question?' } }] } },
  });
  expect(await peer(runtime, request)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(await peer(runtime, {
    ...unnamed, payload: { ...unnamed.payload, name: 'ApplyQaImport' },
  })).toMatchObject({ ok: false });
  const unused = await peer(runtime, stage) as Result<{ fileGrant: string }>;
  retirement.abort();
  const replacement = { ...runtime, retired: new AbortController().signal };
  const carried = { ...preview, payload: { ...preview.payload, ...resultValue(unused) } };
  expect(await peer(replacement, carried)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  owner.abort();
});

test('attachment uses the selected PDF and settles the grant once', async () => {
  const bytes = readFileSync('tests/fixtures/data-room-away/e2e/Legal A/Agreement 0.pdf');
  const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
  const serviceError = { kind: 'storageFull' as const, message: 'No more room' };
  const attach = vi.fn(async () => ({ ok: false as const, error: serviceError }));
  const made = make({ docs: { attach } });
  const dealId = await emptyDeal(made);
  const { store } = made;
  const retirement = new AbortController();
  const runtime = { store, retired: retirement.signal } as FolderRuntime;
  const peer = createCatalogPeer(new AbortController().signal);
  const name = 'Accord été.pdf';
  const staged = await peer(runtime, { method: 'catalog.stageFile', payload: { name }, bytes });
  const { fileGrant } = resultValue(staged as Result<{ fileGrant: string }>);
  const send = (id: string) => ({
    method: 'catalog.dispatch' as const,
    payload: { name: 'AttachSelectedFile', input: { dealId: id }, fileGrant },
  });
  expect(await peer(runtime, send('Unknown deal'))).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(await peer(runtime, send(dealId))).toEqual({ ok: false, error: serviceError });
  expect(attach).toHaveBeenCalledWith(dealId, { name, bytes: expect.any(Uint8Array) });
  const [, attached] = attach.mock.calls[0] as unknown as [string, { bytes: Uint8Array }];
  expect(hash(attached.bytes)).toBe(hash(bytes));
  expect(await peer(runtime, send(dealId))).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  retirement.abort();
}, processTimeout);

test('typed paths resolve in the caller and filesystem errors return failed results', async () => {
  const retirement = new AbortController();
  const runtime = { retired: retirement.signal } as FolderRuntime;
  const peer = createCatalogPeer(new AbortController().signal);
  const client = { catalog: {
    async stageFile({ name, bytes }: { name: string; bytes: Uint8Array }) {
      const staged = await peer(runtime, { method: 'catalog.stageFile', payload: { name }, bytes });
      return staged as Result<{ fileGrant: string }>;
    },
  } };
  const file = 'tests/fixtures/data-room-away/e2e/Legal A/Agreement 0.pdf';
  expect(await stageFileAtPath(client, file)).toMatchObject({
    ok: true, value: { name: 'Agreement 0.pdf', fileGrant: expect.any(String) },
  });
  expect(await stageFileAtPath(client, file + '.missing')).toMatchObject({
    ok: false, error: { kind: 'failed', message: expect.stringContaining('ENOENT') },
  });
  expect(await stageFileAtPath(client, 'tests/fixtures')).toMatchObject({ ok: false, error: { kind: 'failed' } });
  retirement.abort();
}, processTimeout);

test('reviewed preview rows apply without the consumed grant', async () => {
  const made = make();
  const dealId = await emptyDeal(made);
  const controller = new AbortController();
  const runtime = { store: made.store, retired: controller.signal } as FolderRuntime;
  const peer = createCatalogPeer(controller.signal);
  const selection = await peer(runtime, {
    method: 'catalog.stageFile', payload: { name: 'Review.csv' },
    bytes: Buffer.from('No.,Question,Submitted by\n1,Confirm the closing date.,Counsel'),
  }) as Result<{ fileGrant: string }>;
  const preview = await peer(runtime, {
    method: 'catalog.dispatch', payload: { name: 'PreviewQaImport', input: { dealId }, ...resultValue(selection) },
  }) as Result<ActionOutcome>;
  const reviewed = resultValue(preview);
  if (reviewed.kind !== 'action') throw new Error('Expected a preview');
  const { items } = reviewed.data as { items: { input: unknown }[] };
  const pending = await peer(runtime, {
    method: 'catalog.dispatch',
    payload: { name: 'ApplyQaImport', input: { dealId, rows: items.map(({ input }) => input) } },
  }) as Result<ActionOutcome>;
  const approved = resultValue(pending);
  if (approved.kind !== 'confirmation') throw new Error('Expected an approval');
  expect(await peer(runtime, {
    method: 'catalog.confirm', payload: { receipt: approved.receipt, answer: { kind: 'approve' } },
  })).toMatchObject({ ok: true, value: { kind: 'action', data: { created: 1 } } });
  controller.abort();
});

test('a partly staged file does not continue on another runtime', async () => {
  const peer = createCatalogPeer(new AbortController().signal);
  const first = { retired: new AbortController().signal } as FolderRuntime;
  const second = { retired: new AbortController().signal } as FolderRuntime;
  const method = 'catalog.stageFile' as const;
  const bytes = new Uint8Array([1, 2]);
  const opened = await peer(first, { method, payload: { name: 'a.pdf', offset: 0, last: false }, bytes });
  expect(opened).toMatchObject({ ok: true, value: { received: 2 } });
  const moved = await peer(second, { method, payload: { name: 'a.pdf', offset: 2, last: true }, bytes });
  expect(moved).toMatchObject({ ok: false, error: { kind: 'invalid' } });
});

test('catalog JSON keeps the question number and both IDs on an ambiguous read', async () => {
  const made = make();
  const { store } = made;
  const deal = await largeDeal(made);
  const [first, second] = dealQuestions(store.get(), deal);
  store.get().questions[second.id] = { ...second, n: first.n };
  const retirement = new AbortController();
  const runtime = { store, retired: retirement.signal } as FolderRuntime;
  const peer = createCatalogPeer(retirement.signal);
  try {
    const result = await peer(runtime, {
      method: 'catalog.dispatch',
      payload: { name: 'GetQuestion', input: { deal, question: String(first.n) } },
    });
    expect(catalogJson(result)).toMatchObject({
      ok: false,
      error: {
        kind: 'rejected',
        questionNumber: first.n,
        questionMatches: expect.arrayContaining([{ id: first.id }, { id: second.id }]),
      },
    });
  } finally {
    retirement.abort();
  }
}, processTimeout);
