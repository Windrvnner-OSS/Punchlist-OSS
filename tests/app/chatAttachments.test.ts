import { nestedCause } from '../fixtures/nestedFailure';
import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { ownFilesId } from '../../src/domain/model';
import { fail, ok, rejected } from '../../src/domain/result';
import { deal, make } from './conversationsKit';

const attachment = { doc: 'Signed terms.pdf', docId: 'doc_terms' };

test('keeps Home attachments across restart and sends them again on retry', async () => {
  const attach = vi.fn(async () => ok(attachment));
  const unsendable = vi.fn(async () => ok([]));
  const first = make({ docs: { attach, unsendable }, ai: { answer: async () => fail(rejected('No answer')) } });
  await first.store.boot();
  const scope = { allDeals: true };
  const own = ownFilesId(first.store.get().user!.name);
  const { dispatch } = createCatalogSession(first.store);
  const bytes = Uint8Array.of(1, 2, 3);
  expect(await dispatch({ name: 'AttachChatFile', input: scope, fileGrant: 'selection' },
    () => ok({ name: attachment.doc, arrayBuffer: async () => bytes.buffer })))
    .toEqual(ok({ kind: 'action', data: attachment }));
  expect(attach).toHaveBeenCalledWith(own, { name: attachment.doc, bytes }, { requireReadable: true });
  const failed = await dispatch({
    name: 'Chat', input: { ...scope, message: 'Read the terms.', attachments: [attachment] },
  });
  expect(failed).toMatchObject({ ok: true, value: { data: { state: 'failed' } } });
  const key = failed.ok ? (failed.value as { data: { chat: { key: string } } }).data.chat.key : '';
  expect(unsendable).toHaveBeenCalledWith(own, [attachment.docId]);
  const answer = vi.fn(async () => ok({ text: 'Recovered.', sources: [] }));
  const { store } = make({ kv: first.kv, local: first.local, docs: { unsendable }, ai: { answer } });
  await store.boot();
  const restarted = createCatalogSession(store);
  expect(await restarted.dispatch({ name: 'Chats', input: { chat: '1' } }))
    .toMatchObject({ ok: true, value: { data: { messages: [{ attached: [attachment] }, { state: 'failed' }] } } });
  expect(await restarted.dispatch({ name: 'Chat', input: { ...scope, chat: key, retry: true } }))
    .toMatchObject({ ok: true, value: { data: { state: 'done' } } });
  expect(answer).toHaveBeenCalledWith(expect.objectContaining({ attachments: [attachment] }));
});

test('rejects unavailable attachment ids before saving a turn', async () => {
  const answer = vi.fn(async () => ok({ text: 'Unexpected.', sources: [] }));
  const { store } = make({ ai: { answer }, docs: { unsendable: async (_deal, ids) => ok(ids) } });
  const dealId = await deal(store);
  const { dispatch } = createCatalogSession(store);
  expect(await dispatch({ name: 'Chat', input: { dealId, message: 'Read the terms.', attachments: [attachment] } }))
    .toMatchObject({ ok: false, error: { kind: 'rejected' } });
  expect(store.get().threads).toEqual({});
  expect(answer).not.toHaveBeenCalled();
});

test('names a staged file that cannot be read and does not call the document service', async () => {
  const attach = vi.fn(async () => ok(attachment));
  const { store } = make({ docs: { attach } });
  await store.boot();
  const { dispatch } = createCatalogSession(store);
  const request = { name: 'AttachChatFile', input: { allDeals: true }, fileGrant: 'selection' };
  const read = async () => { throw new Error('Read failed'); };
  expect(await dispatch(request, () => ok({ name: attachment.doc, arrayBuffer: read })))
    .toMatchObject({ ok: false, error: { kind: 'failed', message: expect.stringContaining(attachment.doc) } });
  expect(attach).not.toHaveBeenCalled();
  expect(store.get().threads).toEqual({});
});

test('uses the same record scope as Chat when attaching to a question or finding', async () => {
  const attach = vi.fn(async () => ok(attachment));
  const { store } = make({ docs: { attach } });
  const dealId = await deal(store);
  const { dispatch } = createCatalogSession(store);
  expect(await dispatch({ name: 'CreateQuestion', input: { dealId, text: 'What is the lease term?' } }))
    .toMatchObject({ ok: true });
  expect(await dispatch({ name: 'CreateFinding', input: { dealId, title: 'Lease term', workstream: 'Legal' } }))
    .toMatchObject({ ok: true });
  const [question] = Object.values(store.get().questions);
  const [finding] = Object.values(store.get().findings);
  const stage = () => ok({ name: attachment.doc, arrayBuffer: async () => new ArrayBuffer(1) });
  for (const scope of [{ question: String(question.n) }, { finding: finding.id }]) {
    const request = { name: 'AttachChatFile', input: { dealId, ...scope }, fileGrant: 'selection' };
    expect(await dispatch(request, stage)).toEqual(ok({ kind: 'action', data: attachment }));
  }
  expect(await dispatch({
    name: 'AttachChatFile', input: { dealId, question: '999' }, fileGrant: 'selection',
  }, stage)).toMatchObject({ ok: false });
  expect(attach.mock.calls).toEqual([
    [dealId, { name: attachment.doc, bytes: Uint8Array.of(0) }, { requireReadable: true }],
    [dealId, { name: attachment.doc, bytes: Uint8Array.of(0) }, { requireReadable: true }],
  ]);
});

test('rejects extra attachment fields before saving a turn', async () => {
  const { store } = make();
  await store.boot();
  const { dispatch } = createCatalogSession(store);
  expect(await dispatch({
    name: 'Chat', input: { allDeals: true, message: 'Read the terms.', attachments: [{ ...attachment, path: 'file' }] },
  })).toMatchObject({ ok: false, error: { kind: 'invalid' } });
  expect(store.get().threads).toEqual({});
});

test('keeps the attach failure cause separate when naming the staged file', async () => {
  const failure = { kind: 'failed', message: 'Could not publish the file', cause: nestedCause } as const;
  const { store } = make({ docs: { attach: async () => fail(failure) } });
  await store.boot();
  const { dispatch } = createCatalogSession(store);
  const request = { name: 'AttachChatFile', input: { allDeals: true }, fileGrant: 'selection' };
  const stage = () => ok({ name: attachment.doc, arrayBuffer: async () => new ArrayBuffer(1) });
  expect(await dispatch(request, stage)).toEqual(fail({
    ...failure, message: `Couldn’t attach ${attachment.doc}: ${failure.message}`,
  }));
});
