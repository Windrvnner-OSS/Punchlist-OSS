// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { conversationLog } from '../../src/backend/conversationLog';
import { resultValue } from '../../src/domain/result';
import { failure, fixture } from './sharedFolderAdapterKit';
import type { KeptMessage } from '../../src/ports';

function message(text: string): KeptMessage {
  return { id: 'reply', role: 'ai', state: 'done', text, at: '2026-01-01' };
}

it('retries both exact refused conversation saves after restart', async () => {
  const { folder, privateFolder, shared } = fixture();
  let account = 'reader';
  const open = () => conversationLog({
    shared: folder, local: privateFolder, user: () => account, binding: shared,
  });
  const first = open();
  resultValue(await first.save('all:chat', [message('Original')]));
  const [target] = resultValue(await first.load())['all:chat'];
  const attempt = vi.spyOn(folder, 'publishExclusiveBytes').mockImplementation(() => {
    throw failure('ENOSPC');
  });
  resultValue(await first.save('all:chat', [{ ...target, text: 'One' }]));
  resultValue(await first.save('all:chat', [{ ...target, text: 'Two' }]));
  account = 'another';
  expect(resultValue(await first.load())).toEqual({});
  first.close();
  account = 'reader';
  const restarted = open();
  expect(resultValue(await restarted.load())['all:chat'].map((entry) => entry.text)).toEqual(['One', 'Two']);
  expect(restarted.delivery().pending).toHaveLength(2);
  const originals = new Map(attempt.mock.calls.map(([name, bytes]) => [name, Buffer.from(bytes)]));
  expect(originals.size).toBe(2);
  attempt.mockRestore();
  expect(resultValue(await restarted.checkDelivery!()).pending).toEqual([]);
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
  expect((await writer.save(key, [message('Original')])).ok).toBe(true);
  const [original] = resultValue(await writer.load())[key];
  writer.close();
  at = '2000-01-01';
  const restarted = open();
  expect((await restarted.save(key, [{ ...original, text: 'Correction' }])).ok).toBe(true);
  expect(resultValue(await open().load())[key].map(({ text }) => text)).toEqual(['Correction']);
});
