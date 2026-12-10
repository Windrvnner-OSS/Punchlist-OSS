// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { conversationLog } from '../../src/backend/conversationLog';
import { POSITIONALS } from '../../src/cli/positionals';
import { resultValue } from '../../src/domain/result';
import { Mem } from '../adapters/memRepo';
import { make } from '../app/conversationsKit';
import { setup } from './runnerHarness';

function cliFor(session: ReturnType<typeof createCatalogSession>) {
  return setup({
    rows: TYPED_NAMES, descriptions: describeCatalog(), positionals: POSITIONALS,
    reply: (request) => session.dispatch(request),
  });
}

it('shows siblings and restores an exact superseded version through the public CLI', async () => {
  const shared = new Mem();
  const open = () => conversationLog({
    shared, local: new Mem(), binding: 'fixture', user: () => 'jdoe',
  });
  const writer = open();
  const key = 'all:chistory';
  await writer.save(key, [{ id: 'question', role: 'me', text: 'Original', state: 'done', at: '2026-01-01' }]);
  const [original] = resultValue(await writer.load())[key];
  await writer.save(key, [{ ...original, text: 'Correction A' }]);
  await open().save(key, [{ ...original, text: 'Correction B' }]);
  const { store } = make({ conversations: open() });
  await store.boot();
  const session = createCatalogSession(store);
  try {
    const cli = cliFor(session);
    expect(await cli.go('chats', key, '--history', '--format', 'json'), cli.err.at(-1)).toBe(0);
    const result = JSON.parse(cli.out.at(-1)!).data;
    expect(result.messages.map(({ text }: { text: string }) => text)).toEqual(['Correction A', 'Correction B']);
    expect(result.history[0]).toMatchObject({ text: 'Original', version: expect.any(String),
      supersededBy: [expect.any(String), expect.any(String)] });
    const selector = result.history[0].version;
    expect(await cli.go('chats', key, '--restore', selector, '--replace',
      result.history[0].supersededBy[1], '--format', 'json'), cli.err.at(-1)).toBe(0);
    const restored = JSON.parse(cli.out.at(-1)!).data;
    expect(restored.messages.map(({ text }: { text: string }) => text)).toEqual(['Correction A', 'Original']);
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

it('rejects restoring a version over itself through the public CLI', async () => {
  const conversations = conversationLog({
    shared: new Mem(), local: new Mem(), binding: 'fixture', user: () => 'jdoe',
  });
  const key = 'all:chistory';
  resultValue(await conversations.save(key, [
    { id: 'question', role: 'me', text: 'Original', state: 'done', at: '2026-01-01' },
  ]));
  const { store } = make({ conversations });
  await store.boot();
  const session = createCatalogSession(store);
  try {
    const cli = cliFor(session);
    expect(await cli.go('chats', key, '--history', '--format', 'json')).toBe(0);
    const selector = JSON.parse(cli.out.at(-1)!).data.history[0].version;
    expect(await cli.go('chats', key, '--history', '--restore', selector, '--replace', selector)).toBe(1);
    expect(cli.err.at(-1)).toMatch(/different versions/i);
    expect(resultValue(await conversations.history(key))).toHaveLength(1);
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

const sharedReads = ['list', 'readPublishedBytes'] as const;
it.each(sharedReads)('reports incomplete chat history when shared %s fails', async (step) => {
  const shared = new Mem();
  const open = () => conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'jdoe' });
  const key = 'all:cpeer';
  resultValue(await open().save(key, [
    { id: 'question', role: 'me', text: 'From a peer', state: 'done', at: '2026-01-01' },
  ]));
  const outage = vi.spyOn(shared, step).mockImplementation(() => { throw new Error('Share unavailable'); });
  const { store } = make({ conversations: open() });
  await store.boot();
  const session = createCatalogSession(store);
  try {
    const cli = cliFor(session);
    expect(await cli.go('chats', '--format', 'json')).toBe(0);
    expect(JSON.parse(cli.out.at(-1)!).data).toMatchObject({
      items: [], notice: expect.stringMatching(/history still arriving/i),
      delivery: { incomplete: true, causes: [expect.stringContaining('Share unavailable')] },
    });
    expect(await cli.go('chats', key)).toBe(1);
    expect(cli.err.at(-1)).toMatch(/history still arriving[\s\S]*Share unavailable/i);
    outage.mockRestore();
    expect(await cli.go('chats', '--format', 'json')).toBe(0);
    expect(JSON.parse(cli.out.at(-1)!).data).toMatchObject({ items: [{ title: 'From a peer' }] });
    expect(JSON.parse(cli.out.at(-1)!).data).not.toHaveProperty('notice');
  } finally {
    outage.mockRestore();
    session.dispose();
    await store.quiesce();
  }
});

it('retries Pending delivery on a plain chats read without waiting for the background poll', async () => {
  const shared = new Mem();
  const conversations = conversationLog({
    shared, local: new Mem(), binding: 'fixture', user: () => 'jdoe',
  });
  const busy = vi.spyOn(shared, 'publishExclusiveBytes').mockImplementation(() => {
    throw Object.assign(new Error('Folder busy'), { code: 'EBUSY' });
  });
  resultValue(await conversations.save('all:cpending', [
    { id: 'question', role: 'me', text: 'Saved on this PC', state: 'done', at: '2026-01-01' },
  ]));
  const { store } = make({ conversations });
  await store.boot();
  const session = createCatalogSession(store);
  try {
    expect(conversations.delivery().pending).toHaveLength(1);
    busy.mockRestore();
    const cli = cliFor(session);
    expect(await cli.go('chats')).toBe(0);
    expect(conversations.delivery().pending).toEqual([]);
    expect(shared.list().filter((name) => name.startsWith('conversation.'))).toHaveLength(1);
  } finally {
    busy.mockRestore();
    session.dispose();
    await store.quiesce();
  }
});

it('does not let a second poll hide a one-off failure while reading chats', async () => {
  const shared = new Mem();
  const conversations = conversationLog({
    shared, local: new Mem(), binding: 'fixture', user: () => 'jdoe',
  });
  const { store } = make({ conversations });
  await store.boot();
  resultValue(await store.conversationsRestored());
  const session = createCatalogSession(store);
  const outage = vi.spyOn(shared, 'list').mockImplementationOnce(() => { throw new Error('Listing interrupted'); });
  try {
    const cli = cliFor(session);
    expect(await cli.go('chats', '--format', 'json')).toBe(0);
    expect(JSON.parse(cli.out.at(-1)!).data).toMatchObject({
      notice: expect.stringMatching(/history still arriving/i),
      delivery: { incomplete: true, causes: [expect.stringContaining('Listing interrupted')] },
    });
  } finally {
    outage.mockRestore();
    session.dispose();
    await store.quiesce();
  }
});

it('refuses to restore a pending reply over its completed answer', async () => {
  const conversations = conversationLog({
    shared: new Mem(), local: new Mem(), binding: 'fixture', user: () => 'jdoe',
  });
  const key = 'all:chistory';
  resultValue(await conversations.save(key, [
    { id: 'question', role: 'me', text: 'Is it signed?', state: 'done', at: '2026-01-01' },
    { id: 'reply', role: 'ai', text: '', state: 'pending', at: '2026-01-01', replyTo: 'question' },
  ]));
  const pending = resultValue(await conversations.load())[key][1];
  resultValue(await conversations.save(key, [{ ...pending, text: 'It is signed.', state: 'done' }]));
  const { store } = make({ conversations });
  await store.boot();
  const session = createCatalogSession(store);
  try {
    const cli = cliFor(session);
    expect(await cli.go('chats', key, '--history', '--format', 'json')).toBe(0);
    const { messages, history } = JSON.parse(cli.out.at(-1)!).data;
    const original = history.find((row: { state: string }) => row.state === 'answering');
    expect(await cli.go('chats', key, '--restore', original.version, '--replace', messages[1].version)).toBe(1);
    expect(cli.err.at(-1)).toMatch(/cannot restore a pending reply/i);
    expect(resultValue(await conversations.history(key))).toHaveLength(3);
    expect(resultValue(await conversations.load())[key][1]).toMatchObject({ text: 'It is signed.', state: 'done' });
  } finally {
    session.dispose();
    await store.quiesce();
  }
});
