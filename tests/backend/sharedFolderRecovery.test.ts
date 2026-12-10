import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { PendingSaves } from '../../src/backend/pendingSaves';
import { publishedName } from '../../src/backend/sealedSave';
import { SharedFolderAdapter } from '../../src/backend/sharedFolderAdapter';
import { failure, fixture, holdSharedStage, save } from './sharedFolderAdapterKit';

it.each(['EPERM', 'EACCES', 'EIO'])('uses an exclusive copy when linking fails with %s', (code) => {
  const { folder, shared } = fixture();
  const bytes = Buffer.from([0, 255]);
  vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw failure(code); });
  folder.publishExclusiveBytes('binary', bytes);
  expect(fs.readFileSync(path.join(shared, 'binary'))).toEqual(bytes);
  expect(() => folder.publishExclusiveBytes('binary', Buffer.from([1]))).toThrow(
    expect.objectContaining({ code: 'EEXIST' }),
  );
});

it.each(['EBUSY', 'EPERM', 'EMFILE'])('retries a proved unpublished save after %s and restart', (code) => {
  const { adapter, shared, folder, privateFolder } = fixture();
  const held = holdSharedStage(shared, code);
  const sealed = save();
  expect(adapter.save(sealed).status).toBe('pending');
  expect(folder.list()).toEqual([]);
  held.mockRestore();
  const restarted = new SharedFolderAdapter(folder, new PendingSaves(privateFolder, shared));
  expect(restarted.checkNow(sealed.saveId).status).toBe('committed');
  expect(folder.list()).toEqual([publishedName(sealed)]);
});

it('allows named discard after a proved transient failure before publication', () => {
  const { adapter, shared, pending } = fixture();
  holdSharedStage(shared, 'EBUSY');
  const sealed = save();
  expect(adapter.save(sealed).status).toBe('pending');
  expect(adapter.discard(sealed.saveId)).toBe(true);
  expect(pending.get(sealed.saveId)).toBeNull();
});

it('cannot overwrite a committed receipt with a second adapter’s stale attempt', () => {
  const { adapter, shared, folder, privateFolder, pending } = fixture();
  const sealed = save();
  const stale = pending.freeze(sealed);
  const other = new PendingSaves(privateFolder, shared);
  expect(new SharedFolderAdapter(folder, other).save(sealed).status).toBe('committed');
  expect(pending.update(stale, 'refused', failure('EACCES')).status).toBe('committed');
  expect(other.get(sealed.saveId)?.status).toBe('committed');
  expect(adapter.discard(sealed.saveId)).toBe(false);
});

it('clears a stale placement cause when exact bytes commit', () => {
  const { adapter, folder, pending } = fixture();
  const sealed = save();
  const saved = pending.freeze(sealed);
  pending.update(saved, 'pending', failure('EIO'));
  folder.publishExclusiveBytes(publishedName(sealed), sealed.bytes);
  expect(adapter.checkNow(sealed.saveId).save.cause).toBeUndefined();
});

it('shows a recovery file from a different binding as evidence without replaying it', () => {
  const { adapter, privateFolder } = fixture();
  const sealed = save();
  new PendingSaves(privateFolder, 'other binding').freeze(sealed);
  expect(adapter.poll()).toMatchObject({
    records: [], evidence: [{ name: 'pending-save.save-0.json', error: expect.any(Error) }],
  });
});

it('keeps verified invalid bytes as evidence without waiting for history indefinitely', () => {
  const { adapter, folder } = fixture();
  const name = publishedName(save());
  folder.publishExclusiveBytes(name, save(1).bytes);
  expect(adapter.poll()).toMatchObject({ incomplete: false, evidence: [{ name, bytes: save(1).bytes }] });
});

it('does not reopen retired private receipts on every poll', () => {
  const { adapter, privateFolder } = fixture();
  const sealed = save();
  adapter.save(sealed);
  expect(adapter.retire(sealed.saveId, () => true, () => sealed.bytes)).toBe(true);
  adapter.poll();
  const read = vi.spyOn(privateFolder, 'read');
  adapter.poll();
  expect(read).not.toHaveBeenCalled();
});

it('does not require a writable Windows peer file to replay it', () => {
  const { adapter, shared } = fixture();
  const sealed = save();
  const file = path.join(shared, publishedName(sealed));
  fs.writeFileSync(file, sealed.bytes);
  const open = fs.openSync;
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  vi.spyOn(fs, 'openSync').mockImplementation((filePath, flags, mode) => {
    if (filePath === file && typeof flags === 'number' && (flags & fs.constants.O_RDWR)) throw failure('EACCES');
    return open(filePath, flags, mode);
  });
  expect(adapter.poll().records).toMatchObject([{ saveId: sealed.saveId }]);
});

it('sweeps dead private save temps without touching live temps or team files', async () => {
  const { privateFolder, folder, shared } = fixture();
  const suffix = 'a1b2c3d4-1111-4111-8111-111111111111.tmp';
  const dead = `sealed-working.2147483647-${suffix}`;
  const live = `sealed-working.${process.pid}-${suffix}`;
  privateFolder.write(dead, 'dead staging');
  privateFolder.write(live, 'live staging');
  folder.write(dead, 'team evidence');
  const reopened = new PendingSaves(privateFolder, shared);
  await reopened.ready;
  expect(privateFolder.list()).toEqual([live]);
  expect(folder.list()).toEqual([dead]);
});

it('keeps a commit even when a stale writer already passed its last state read', () => {
  const { folder, pending, privateFolder, shared } = fixture();
  const sealed = save();
  const stale = pending.freeze(sealed);
  const other = new PendingSaves({ ...privateFolder }, shared);
  const writeDurable = privateFolder.writeDurable;
  vi.spyOn(privateFolder, 'writeDurable').mockImplementationOnce((name, text) => {
    expect(new SharedFolderAdapter(folder, other).save(sealed).status).toBe('committed');
    writeDurable(name, text);
  });
  pending.update(stale, 'refused', failure('EACCES'));
  expect(other.get(sealed.saveId)?.status).toBe('committed');
});

it('rechecks every old path even when filesystem hints never change', () => {
  const { folder, pending, shared } = fixture();
  const adapter = new SharedFolderAdapter({ ...folder, publishedHint: () => 'unchanged' }, pending);
  for (let index = 0; index < 32; index++) {
    const sealed = save(index);
    folder.publishExclusiveBytes(publishedName(sealed), sealed.bytes);
  }
  expect(adapter.poll().records).toHaveLength(32);
  const name = publishedName(save(9));
  fs.writeFileSync(path.join(shared, name), save(8).bytes);
  for (let poll = 0; poll < 16; poll++) adapter.poll();
  expect(adapter.poll().evidence).toMatchObject([{ name, bytes: save(8).bytes }]);
});

it('does not treat a failed Windows copy flush as successful readback', () => {
  const { folder, pending } = fixture();
  const adapter = new SharedFolderAdapter(folder, pending);
  const sealed = save();
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  const link = fs.linkSync;
  vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
    if (to.toString().endsWith('.sealed')) throw failure('EPERM');
    link(from, to);
  });
  const open = fs.openSync;
  const copyHandles = new Set<number>();
  vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    const fd = open(file, flags, mode);
    if (flags === 'wx' && file.toString().endsWith('.sealed')) copyHandles.add(fd);
    else copyHandles.delete(fd);
    return fd;
  });
  const sync = fs.fsyncSync;
  const flush = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
    if (copyHandles.has(fd)) throw failure('EIO');
    sync(fd);
  });
  expect(adapter.save(sealed).status).toBe('pending');
  expect(adapter.checkNow(sealed.saveId).status).toBe('pending');
  expect(adapter.poll().records).toEqual([]);
  flush.mockRestore();
  expect(adapter.checkNow(sealed.saveId).status).toBe('committed');
});

it('does not place when another writer already marked the frozen draft as attempted', () => {
  const { folder, pending, privateFolder, shared } = fixture();
  const other = new PendingSaves(privateFolder, shared);
  const mark = pending.markAttempt.bind(pending);
  vi.spyOn(pending, 'markAttempt').mockImplementationOnce((id, observed) => {
    other.markAttempt(id);
    return mark(id, observed);
  });
  expect(new SharedFolderAdapter(folder, pending).save(save()).status).toBe('pending');
  expect(folder.list()).toEqual([]);
});
