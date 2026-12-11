import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { errorText } from '../../src/domain/result';
import { SharedFolderAdapter } from '../../src/backend/sharedFolderAdapter';
import { admittedPlacement, placementsFor } from '../../src/backend/placementIndex';
import { sealSave, publishedName } from '../../src/backend/sealedSave';
import { VerifiedSaveCache } from '../../src/backend/verifiedSaveCache';
import { processTimeout } from '../deadlines';
import { countFolderReads, failure, fixture, save } from './sharedFolderAdapterKit';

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

// Whole-second fixture timestamps can be restored exactly across filesystem precisions.
const fixtureStamp = new Date('2026-01-01T00:00:00Z');

function overwriteWithSameStamp(file: string, bytes: Buffer) {
  const before = fs.statSync(file);
  const altered = Buffer.from(bytes);
  altered[altered.length - 1] ^= 1;
  fs.writeFileSync(file, altered);
  fs.utimesSync(file, before.atime, before.mtime);
  const after = fs.statSync(file);
  expect([after.ino, after.size, after.mtimeMs]).toEqual([before.ino, before.size, before.mtimeMs]);
}

const proofCalls = ['retirement', 'effect', 'effect alias', 'retry'] as const;
it.skipIf(process.platform === 'win32').each(proofCalls.flatMap((call) => [[call, false], [call, true]] as const))(
  'uses immediate durable proof for %s (altered: %s)', async (call, altered) => {
    const { folder, pending, adapter, shared } = fixture();
    const sealed = save();
    const id = sealed.saveId;
    const original = publishedName(sealed);
    const name = call === 'effect alias' ? `${original} (conflict)` : original;
    if (call === 'retry') folder.publishExclusiveBytes(name, sealed.bytes);
    else expect(adapter.save(sealed).status).toBe('committed');
    if (name !== original) fs.renameSync(path.join(shared, original), path.join(shared, name));
    const file = path.join(shared, name);
    fs.utimesSync(file, fixtureStamp, fixtureStamp);
    expect(adapter.poll().records).toEqual([sealed]);
    expect(admittedPlacement(folder, name)?.digest).toBe(sealed.sealedDigest);
    if (call === 'retry') {
      pending.freeze(sealed);
      pending.markAttempt(id);
    }
    if (altered) overwriteWithSameStamp(file, sealed.bytes);
    const lookup = vi.spyOn(placementsFor(folder), 'get');
    const disk = countFolderReads(shared);
    if (call === 'retirement') {
      expect(adapter.retire(id, () => true, () => sealed.bytes)).toBe(!altered);
    } else if (call === 'retry') {
      const outcome = adapter.checkNow(id);
      const provedOriginal = outcome.status === 'committed' && (outcome.save.proof ?? outcome.save.target) === name;
      expect(provedOriginal).toBe(!altered);
    } else {
      const run = vi.fn(async () => ({ kind: 'applied' as const }));
      expect(await adapter.dispatchFollowUp(id, 'projection', run, () => true)).toBe(!altered);
      expect(run).toHaveBeenCalledTimes(altered ? 0 : 1);
    }
    disk.stop();
    expect(disk.reads.filter((file) => file === name)).toContain(name);
    if (!altered) {
      expect(disk.flushes).toContain(name);
      expect(disk.parentFlushes).toContain(name);
    }
    expect(lookup).not.toHaveBeenCalled();
  },
);

it('reports equal-stamp damage within sixteen kind scans and clears it after restoration', () => {
  const { adapter, shared } = fixture();
  for (let index = 0; index < 32; index++) {
    const sealed = save(index);
    fs.writeFileSync(path.join(shared, publishedName(sealed)), sealed.bytes);
  }
  const sealed = save(9);
  const name = publishedName(sealed);
  const file = path.join(shared, name);
  fs.utimesSync(file, fixtureStamp, fixtureStamp);
  expect(adapter.poll().records).toHaveLength(32);
  overwriteWithSameStamp(file, sealed.bytes);
  let view = adapter.poll();
  for (let scan = 1; scan < 16 && !view.evidence.some((entry) => entry.name === name); scan++) view = adapter.poll();
  expect(view.evidence).toContainEqual(expect.objectContaining({ name }));
  expect(view.records).toHaveLength(32);
  fs.writeFileSync(file, sealed.bytes);
  expect(adapter.poll()).toMatchObject({ evidence: [], incomplete: false });
});
