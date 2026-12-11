import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { errorText } from '../../src/domain/result';
import { SharedFolderAdapter } from '../../src/backend/sharedFolderAdapter';
import { sealSave, publishedName } from '../../src/backend/sealedSave';
import { VerifiedSaveCache } from '../../src/backend/verifiedSaveCache';
import { processTimeout } from '../deadlines';
import { failure, fixture, save } from './sharedFolderAdapterKit';

vi.setConfig({ testTimeout: processTimeout, hookTimeout: processTimeout });

it('retries an unreadable placement and replays both accepted digests after eviction and restart', () => {
  const { folder, pending, privateFolder, shared } = fixture();
  const first = save();
  const second = sealSave('check', first.scope, first.saveId, [0], Buffer.from('variant'));
  const open = () => new SharedFolderAdapter(
    folder, pending, undefined, new VerifiedSaveCache(privateFolder, shared), { kind: 'check', scope: first.scope },
  );
  const adapter = open();
  const firstName = publishedName(first);
  folder.publishExclusiveBytes(firstName, first.bytes);
  const read = vi.spyOn(folder, 'readPublishedBytes').mockImplementationOnce(() => { throw failure('EACCES'); });
  const unreadable = adapter.poll();
  expect(unreadable).toMatchObject({ records: [], incomplete: true });
  expect(errorText(unreadable.evidence[0].error)).toContain('EACCES');
  read.mockRestore();
  folder.publishExclusiveBytes(publishedName(second), second.bytes);
  expect(adapter.poll()).toMatchObject({ records: [first, second].sort(
    (left, right) => publishedName(left).localeCompare(publishedName(right)),
  ), evidence: [], incomplete: false });
  folder.removeDurable(firstName);
  expect(adapter.poll().incomplete).toBe(true);
  const restarted = open().poll();
  expect(restarted.incomplete).toBe(true);
  expect(restarted.records).toHaveLength(2);
  expect(restarted.conflicts).toEqual([{
    eventId: first.events[0].id, digests: [first.sealedDigest, second.sealedDigest].sort(),
  }]);
});
