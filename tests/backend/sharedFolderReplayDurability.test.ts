// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { publishedName, sealSave } from '../../src/backend/sealedSave';
import { SharedFolderAdapter } from '../../src/backend/sharedFolderAdapter';
import { countFolderReads, fixture } from './sharedFolderAdapterKit';

it.skipIf(process.platform === 'win32').each(['single', 'batch'] as const)(
  'reads scheduled and first-owner %s replay without re-flushing unchanged placements',
  (mode) => {
    const { folder, pending, shared } = fixture();
    const first = sealSave('journal', 'first', 'first', [0], Buffer.from('first'));
    const next = sealSave('journal', 'next', 'next', [0], Buffer.from('next'));
    const firstName = publishedName(first);
    const nextName = publishedName(next);
    folder.publishExclusiveBytes(firstName, first.bytes);
    folder.publishExclusiveBytes(nextName, next.bytes);
    vi.spyOn(folder, 'list').mockReturnValue([firstName, nextName]);
    const adapter = (scope: string) => new SharedFolderAdapter(folder, pending, undefined, undefined,
      { kind: 'journal', scope });
    const poll = (scope: string, owner: SharedFolderAdapter) => mode === 'single' ? owner.poll()
      : SharedFolderAdapter.pollTogether('journal', new Map([[scope, owner]])).views.get(scope);
    const firstOwner = adapter('first');
    const nextOwner = adapter('next');
    const disk = countFolderReads(shared);
    try {
      expect(poll('first', firstOwner)?.records).toEqual([first]);
      expect(disk.flushes).toEqual([firstName, '', nextName, '']);
      disk.reads.length = 0;
      disk.flushes.length = 0;
      disk.parentFlushes.length = 0;
      expect(poll('next', nextOwner)?.records).toEqual([next]);
      expect(disk.reads).toEqual([firstName, nextName]);
      expect(disk.flushes).toEqual([]);
      expect(disk.parentFlushes).toEqual([]);

      // Next is due after First rotates. Even identical bytes at a different inode need fresh durability.
      const replacement = path.join(shared, 'replacement');
      fs.writeFileSync(replacement, next.bytes);
      fs.renameSync(replacement, path.join(shared, nextName));
      expect(poll('next', nextOwner)?.records).toEqual([next]);
      expect(disk.flushes).toEqual([nextName, '']);
      expect(disk.parentFlushes).toEqual([nextName]);
    } finally {
      disk.stop();
    }
  },
);
