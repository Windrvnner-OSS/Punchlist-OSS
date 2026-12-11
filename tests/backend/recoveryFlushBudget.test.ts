// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { CheckStreams } from '../../src/backend/checkStream';
import { documentJournal } from '../../src/backend/documentJournal';
import { conversationLog } from '../../src/backend/conversationLog';
import { sealSave } from '../../src/backend/sealedSave';
import { fixture } from './sharedFolderAdapterKit';

function traceFlushes(
  shared: string, privateFolder: ReturnType<typeof fixture>['privateFolder'],
  afterPublish?: (name: string, bytes: Uint8Array) => void,
) {
  const local = path.join(path.dirname(shared), 'private');
  const descriptors = new Map<number, string>();
  const flushes: string[] = [];
  let privateWrite: string | undefined;
  function recordWrite(name: string, state: 'reservation' | 'attempt', write: () => void) {
    privateWrite = recoveryWrite(name, state);
    try {
      write();
    } finally {
      privateWrite = undefined;
    }
  }
  const { publishExclusiveBytes, writeDurable } = privateFolder;
  vi.spyOn(privateFolder, 'publishExclusiveBytes').mockImplementation((...args) => {
    const [name, bytes] = args;
    recordWrite(name, 'reservation', () => publishExclusiveBytes(...args));
    afterPublish?.(name, bytes);
  });
  vi.spyOn(privateFolder, 'writeDurable').mockImplementation((name, text) =>
    recordWrite(name, 'attempt', () => writeDurable(name, text)));
  const { openSync, closeSync, fsyncSync } = fs;
  vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    const fd = openSync(file, flags, mode);
    if (typeof file === 'string') descriptors.set(fd, file);
    return fd;
  });
  vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
    descriptors.delete(fd);
    closeSync(fd);
  });
  vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
    const file = descriptors.get(fd);
    if (file && file.startsWith(path.dirname(shared) + path.sep)) {
      const boundary = flushBoundary(file, shared, privateWrite, descriptors);
      flushes.push(`${boundary} ${file === shared || file === local ? 'directory' : 'file'}`);
    }
    fsyncSync(fd);
  });
  return flushes;
}

function flushBoundary(file: string, shared: string, write: string | undefined, descriptors: Map<number, string>) {
  const sharedFile = (name: string) => name.startsWith(shared + path.sep);
  if (file !== shared && !sharedFile(file)) {
    if (write) return `private ${write}`;
    const recovery = [...descriptors.values()].find((name) => path.basename(name).includes('pending-save'));
    return recovery ? `private ${recovery.endsWith('.sealed') ? 'input' : 'reservation'} readback`
      : 'private unclassified';
  }
  const readback = [...descriptors.values()].some((name) => sharedFile(name) && name.endsWith('.sealed'));
  return readback ? 'shared readback' : 'shared publish';
}

function recoveryWrite(name: string, state: 'reservation' | 'attempt'): string {
  if (name.startsWith('verified-save.')) return 'cache';
  if (name.startsWith('committed-pending-save')) return 'receipt';
  if (name.startsWith('pending-save') && name.endsWith('.sealed')) return 'input';
  if (name.startsWith('pending-save') && name.endsWith('.json')) {
    return state;
  }
  return 'unclassified write';
}

const pair = (boundary: string) => [`${boundary} file`, `${boundary} directory`];
const sharedCommit = [...pair('shared publish'), ...pair('shared readback'), ...pair('private receipt')];

it.skipIf(process.platform === 'win32').each(['conversation', 'check', 'journal'] as const)(
  'flushes only required recovery boundaries for 16 %s saves',
  async (kind) => {
    const { adapter, pending, folder, privateFolder, shared } = fixture();
    await pending.ready;
    const log = conversationLog({ shared: folder, local: privateFolder, binding: shared, user: () => 'reader' });
    const flushes = traceFlushes(shared, privateFolder);
    const samples: string[][] = [];
    for (let index = 0; index < 16; index++) {
      if (kind === 'conversation') {
        const message = { id: `reply-${index}`, role: 'ai', state: 'done', text: 'Reply', at: '2026-01-01' } as const;
        expect((await log.save('all:chat', [message])).ok).toBe(true);
        expect(log.delivery().pending).toEqual([]);
      } else {
        const save = sealSave(kind, 'deal', `save-${index}`, [index], Buffer.from(`source ${index}`));
        expect(adapter.save(save).status).toBe('committed');
      }
      samples.push(flushes.splice(0));
    }
    log.close();
    const mainRecovery = kind === 'conversation' ? 8 : 4;
    const mainTotal = kind === 'conversation' ? 14 : 8;
    // The pinned conversation ceiling has headroom on this save-only fixture. The separate input
    // publication is new and must precede the reservation that refers to it, not replace that write.
    const actualMainRecovery = kind === 'conversation' ? 6 : 4;
    const actualMainTotal = actualMainRecovery + 4;
    const input = pair('private input');
    const expected = [
      ...input, ...pair('private reservation'),
      ...(kind === 'conversation' ? pair('private attempt') : []),
      ...sharedCommit,
    ];
    for (const sample of samples) {
      const recovery = sample.filter((flush) => flush.startsWith('private') && !flush.includes('cache'));
      expect(sample.filter((flush) => flush.includes('cache'))).toEqual([]);
      expect(recovery).toHaveLength(mainRecovery + input.length - (mainRecovery - actualMainRecovery));
      expect(sample).toHaveLength(mainTotal + input.length - (mainTotal - actualMainTotal));
      expect(sample).toEqual(expected);
    }
  },
);

it.skipIf(process.platform === 'win32')('keeps exact boundaries through check and journal save callers', async () => {
  const { shared, folder, privateFolder, pending } = fixture();
  await pending.ready;
  const clock = () => '2026-01-01T00:00:00.000Z';
  const checks = new CheckStreams({ shared: folder, local: privateFolder, binding: shared }, 'pc', clock, () => []);
  const journal = documentJournal({ shared: folder, local: privateFolder, installId: 'pc', clock });
  const flushes = traceFlushes(shared, privateFolder);
  const saved = [...pair('private input'), ...pair('private reservation'), ...sharedCommit];

  expect(checks.say('deal', { done: { items: ['item'] } })).toMatchObject({ status: 'committed' });
  expect(flushes.splice(0)).toEqual(saved);

  expect(journal.append('deal', { docId: 'doc', folder: '/deal', rel: 'Agreement.pdf' })).toEqual(expect.any(String));
  expect(flushes.splice(0)).toEqual(saved);

  // The next warm append keeps the previous verified projection before making its own save.
  expect(journal.append('deal', { docId: 'next', folder: '/deal', rel: 'Schedule.pdf' })).toEqual(expect.any(String));
  expect(flushes).toEqual([...pair('private cache'), ...saved]);
});

it.skipIf(process.platform === 'win32')('flushes a replacement inode even when its recovery bytes are exact', () => {
  const { adapter, privateFolder, shared } = fixture();
  const flushes = traceFlushes(shared, privateFolder, (name, bytes) => {
    if (!name.endsWith('.sealed')) return;
    const input = path.join(path.dirname(shared), 'private', name);
    const replacement = input + '.replacement';
    fs.writeFileSync(replacement, bytes);
    fs.renameSync(replacement, input);
  });
  const save = sealSave('check', 'deal', 'replacement', [0], Buffer.from('exact'));
  expect(adapter.save(save).status).toBe('committed');
  expect(flushes.filter((flush) => flush.startsWith('private input readback'))).toEqual(
    pair('private input readback'),
  );
});
