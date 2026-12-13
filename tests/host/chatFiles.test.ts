import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import type { ActionOutcome } from '../../src/app/dispatchCatalog';
import { resultValue, type Result } from '../../src/domain/result';
import { docIdFor } from '../../src/backend/documents';
import { sha256 } from '../../src/domain/sha256';
import { StandInService } from '../../src/backend/service';
import { createCatalogPeer } from '../../src/host/catalogPeer';
import type { FolderRuntime } from '../../src/host/runtime';
import { stageFileAtPath } from '../../src/host/stageFile';
import { deal, make } from '../app/conversationsKit';
import { pc } from '../backend/docsKit';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

function hostedFiles(root: string, service?: StandInService) {
  const { docs } = pc(root, 'office', service, { folders: [] });
  const { store } = make({ docs });
  const controller = new AbortController();
  const runtime = { store, retired: controller.signal } as FolderRuntime;
  const peer = createCatalogPeer(controller.signal);
  const client = { catalog: {
    async stageFile({ name, bytes }: { name: string; bytes: Uint8Array }) {
      return await peer(runtime, { method: 'catalog.stageFile', payload: { name }, bytes }) as
        Result<{ fileGrant: string }>;
    },
  } };
  const dispatch = (name: string, input: object, fileGrant?: string) => {
    const payload = { name, input, fileGrant };
    return peer(runtime, { method: 'catalog.dispatch', payload }) as Promise<Result<ActionOutcome>>;
  };
  return { store, client, dispatch, close: () => controller.abort() };
}

test('stages each typed file separately and sends both in one hosted chat', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'chat-files-'));
  const { store, client, dispatch, close } = hostedFiles(root);
  try {
    const dealId = await deal(store);
    const attachments = [];
    for (const doc of ['Agreement 0.pdf', 'Agreement 12.pdf']) {
      const source = path.join('tests/fixtures/data-room-away/e2e/Legal A', doc);
      const { fileGrant } = resultValue(await stageFileAtPath(client, source));
      const docId = docIdFor(sha256(readFileSync(source)));
      const attached = resultValue(await dispatch('AttachChatFile', { dealId }, fileGrant));
      expect(attached).toEqual({ kind: 'action', data: { doc, docId } });
      if (attached.kind !== 'action') throw new Error('Expected an attachment');
      attachments.push(attached.data);
      expect(await dispatch('AttachChatFile', { dealId }, fileGrant))
        .toMatchObject({ ok: false, error: { kind: 'notFound' } });
      expect(readFileSync(path.join(root, 'shared', 'attachments', dealId, 'office', docId + '.pdf')))
        .toEqual(readFileSync(source));
    }
    expect(await dispatch('AttachChatFile', { dealId }, 'unknown'))
      .toMatchObject({ ok: false, error: { kind: 'notFound' } });
    expect(await dispatch('Chat', { dealId, message: 'Compare the agreements.', attachments }))
      .toMatchObject({ ok: true, value: { data: { state: 'done' } } });
    expect(await dispatch('Chats', { deal: dealId, chat: '1' }))
      .toMatchObject({ ok: true, value: { data: { messages: [{ attached: attachments }, { role: 'ai' }] } } });
  } finally {
    close();
    rmSync(root, { recursive: true, force: true });
  }
}, processTimeout);

test.each(['pdf', 'xlsx'])('refuses a corrupt %s and does not leave an attachment or turn', async (extension) => {
  const root = mkdtempSync(path.join(tmpdir(), 'chat-files-'));
  const { store, client, dispatch, close } = hostedFiles(root);
  try {
    const dealId = await deal(store);
    const doc = `Broken terms.${extension}`;
    const source = path.join(root, doc);
    const bytes = Buffer.from('not a document');
    writeFileSync(source, bytes);
    const { fileGrant } = resultValue(await stageFileAtPath(client, source));
    expect(await dispatch('AttachChatFile', { dealId }, fileGrant))
      .toMatchObject({ ok: false, error: { kind: 'rejected', message: expect.stringContaining(doc) } });
    const docId = docIdFor(sha256(bytes));
    expect(() => readFileSync(path.join(root, 'shared', 'attachments', dealId, 'office', `${docId}.${extension}`)))
      .toThrow(/ENOENT/);
    expect(store.get().threads).toEqual({});
  } finally {
    close();
    rmSync(root, { recursive: true, force: true });
  }
}, processTimeout);

test('refuses foreign and deleted attachments without saving the question', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'chat-files-'));
  const { store, client, dispatch, close } = hostedFiles(root);
  try {
    const dealId = await deal(store);
    const other = await deal(store, 'Other');
    const doc = 'Agreement 0.pdf';
    const source = path.join('tests/fixtures/data-room-away/e2e/Legal A', doc);
    const { fileGrant } = resultValue(await stageFileAtPath(client, source));
    const docId = docIdFor(sha256(readFileSync(source)));
    expect(await dispatch('AttachChatFile', { dealId }, fileGrant)).toMatchObject({ ok: true });
    const input = { message: 'Read the terms.', attachments: [{ doc, docId }] };
    expect(await dispatch('Chat', { ...input, dealId: other }))
      .toMatchObject({ ok: false, error: { kind: 'rejected' } });
    unlinkSync(path.join(root, 'shared', 'attachments', dealId, 'office', docId + '.pdf'));
    expect(await dispatch('Chat', { ...input, dealId }))
      .toMatchObject({ ok: false, error: { kind: 'rejected' } });
    expect(store.get().threads).toEqual({});
  } finally {
    close();
    rmSync(root, { recursive: true, force: true });
  }
}, processTimeout);

test('a refused upload does not publish the document or leave its copy', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'chat-files-'));
  const service = new StandInService();
  service.capacity = 0;
  const { store, client, dispatch, close } = hostedFiles(root, service);
  try {
    const dealId = await deal(store);
    const doc = 'Agreement 0.pdf';
    const source = path.join('tests/fixtures/data-room-away/e2e/Legal A', doc);
    const { fileGrant } = resultValue(await stageFileAtPath(client, source));
    expect(await dispatch('AttachChatFile', { dealId }, fileGrant))
      .toMatchObject({ ok: false, error: { kind: 'failed', message: expect.stringContaining(doc) } });
    const docId = docIdFor(sha256(readFileSync(source)));
    expect(await dispatch('Chat', { dealId, message: 'Read it.', attachments: [{ doc, docId }] }))
      .toMatchObject({ ok: false, error: { kind: 'rejected' } });
    expect(() => readFileSync(path.join(root, 'shared', 'attachments', dealId, 'office', docId + '.pdf')))
      .toThrow(/ENOENT/);
    expect(store.get().threads).toEqual({});
  } finally {
    close();
    rmSync(root, { recursive: true, force: true });
  }
}, processTimeout);

test.each([['xlsx', 'xlsx'], ['csv', 'xlsx'], ['csv', 'pdf']])(
  'does not reuse bytes previously attached as %s when unreadable as %s', async (previousFormat, format) => {
    const root = mkdtempSync(path.join(tmpdir(), 'chat-files-'));
    const { store, client, dispatch, close } = hostedFiles(root);
    try {
      const dealId = await deal(store);
      const doc = `Broken terms.${format}`;
      const bytes = Buffer.from('Terms,Closing date\nSigned,December 2026\n');
      const previous = `Broken terms.${previousFormat}`;
      const { docId } = resultValue(await store.services.docs.attach(dealId, { name: previous, bytes }));
      const source = path.join(root, doc);
      writeFileSync(source, bytes);
      const { fileGrant } = resultValue(await stageFileAtPath(client, source));
      expect(await dispatch('AttachChatFile', { dealId }, fileGrant))
        .toMatchObject({ ok: false, error: { kind: 'rejected', message: expect.stringContaining(doc) } });
      const saved = path.join(root, 'shared', 'attachments', dealId, 'office', `${docId}.${previousFormat}`);
      expect(readFileSync(saved)).toEqual(bytes);
    } finally {
      close();
      rmSync(root, { recursive: true, force: true });
    }
}, processTimeout);
