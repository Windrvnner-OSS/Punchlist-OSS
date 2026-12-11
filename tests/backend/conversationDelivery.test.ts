// @vitest-environment node
import { expectOk } from '../expectOk';
import { expect, it, vi } from 'vitest';
import { conversationLog } from '../../src/backend/conversationLog';
import { publishedName, sealSave } from '../../src/backend/sealedSave';
import { resultValue } from '../../src/domain/result';
import { fixture, holdSharedStage } from './sharedFolderAdapterKit';
import type { KeptMessage } from '../../src/ports';

function message(text: string): KeptMessage {
  return { id: 'reply', role: 'ai', state: 'done', text, at: '2026-01-01' };
}

it('retries both exact refused conversation saves only on Check now after restart', async () => {
  const { folder, privateFolder, shared } = fixture();
  let account = 'reader';
  const open = () => conversationLog({
    shared: folder, local: privateFolder, user: () => account, binding: shared,
  });
  const first = open();
  resultValue(await first.save('all:chat', [message('Original')]));
  const [target] = resultValue(await first.load())['all:chat'];
  const attempt = vi.spyOn(folder, 'publishExclusiveBytes');
  const diskFull = holdSharedStage(shared, 'ENOSPC');
  resultValue(await first.save('all:chat', [{ ...target, text: 'One' }]));
  resultValue(await first.save('all:chat', [{ ...target, text: 'Two' }]));
  const attemptsBeforePoll = attempt.mock.calls.length;
  account = 'another';
  expect(resultValue(await first.load())).toEqual({});
  first.close();
  account = 'reader';
  const restarted = open();
  expect(resultValue(await restarted.load())['all:chat'].map((entry) => entry.text)).toEqual(['One', 'Two']);
  expect(restarted.delivery().pending).toHaveLength(2);
  expect(attempt.mock.calls).toHaveLength(attemptsBeforePoll);
  const originals = new Map(attempt.mock.calls.map(([name, bytes]) => [name, Buffer.from(bytes)]));
  expect(originals.size).toBe(2);
  diskFull.mockRestore();
  expect(resultValue(await restarted.checkDelivery!()).pending).toEqual([]);
  expect(attempt.mock.calls).toHaveLength(attemptsBeforePoll + 2);
  for (const [name, bytes] of originals) expect(folder.readPublishedBytes(name)).toEqual(bytes);
});

it('keeps replaying a local correction after restart and clock rollback', async () => {
  const { folder, privateFolder, shared } = fixture();
  let at = '2099-01-01';
  const open = () => conversationLog({
    shared: folder, local: privateFolder, binding: shared, user: () => 'reader', clock: () => at,
  });
  const writer = open();
  const key = 'all:rollback';
  expectOk(await writer.save(key, [message('Original')]));
  const [original] = resultValue(await writer.load())[key];
  writer.close();
  at = '2000-01-01';
  const restarted = open();
  expectOk(await restarted.save(key, [{ ...original, text: 'Correction' }]));
  expect(resultValue(await open().load())[key].map(({ text }) => text)).toEqual(['Correction']);
});

it('reports a verified frame with an unreadable conversation payload as incomplete', async () => {
  const { folder, privateFolder, shared } = fixture();
  const malformed = sealSave('conversation', 'all:chat', 'malformed', [1], Buffer.from('bad JSON'));
  folder.publishExclusiveBytes(publishedName(malformed), malformed.bytes);
  const store = conversationLog({ shared: folder, local: privateFolder, binding: shared, user: () => 'reader' });
  expect(resultValue(await store.load())).toEqual({});
  expect(store.delivery()).toMatchObject({
    incomplete: true, causes: [expect.stringContaining('Reading conversation save malformed')],
  });
});

it('keeps readable text but reports an unreadable predecessor link', async () => {
  const { folder, privateFolder, shared } = fixture();
  const key = 'all:chat';
  const batch = { by: 'reader', at: '2026-01-01', rows: [
    { message: message('Correction'), replaces: { id: 'original', digest: 'invalid' } },
  ] };
  const frame = sealSave('conversation', key, 'bad-link', [1], Buffer.from(JSON.stringify(batch)));
  folder.publishExclusiveBytes(publishedName(frame), frame.bytes);
  const store = conversationLog({ shared: folder, local: privateFolder, binding: shared, user: () => 'reader' });
  expect(resultValue(await store.load())[key]).toMatchObject([{ text: 'Correction' }]);
  expect(store.delivery()).toMatchObject({
    incomplete: true, causes: [expect.stringMatching(/replacement.*digest/s)],
  });
});

it('keeps the reply but reports unreadable context events', async () => {
  const { folder, privateFolder, shared } = fixture();
  const key = 'all:chat';
  const batch = { by: 'reader', at: '2026-01-01', rows: [
    { message: { ...message('Reply'), contextEvents: [{ id: 'source', digest: 'invalid' }] } },
  ] };
  const frame = sealSave('conversation', key, 'bad-context', [1], Buffer.from(JSON.stringify(batch)));
  folder.publishExclusiveBytes(publishedName(frame), frame.bytes);
  const store = conversationLog({ shared: folder, local: privateFolder, binding: shared, user: () => 'reader' });
  expect(resultValue(await store.load())[key]).toMatchObject([{ text: 'Reply' }]);
  expect(store.delivery()).toMatchObject({
    incomplete: true, causes: [expect.stringMatching(/context.*digest/s)],
  });
});
