import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { errorText } from '../../src/domain/result';
import { classifyPlacement, SharedFolderAdapter } from '../../src/backend/sharedFolderAdapter';
import { PendingSaves } from '../../src/backend/pendingSaves';
import { sealSave, publishedName } from '../../src/backend/sealedSave';
import { VerifiedSaveCache } from '../../src/backend/verifiedSaveCache';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { processTimeout } from '../deadlines';
import { failure, fixture, holdSharedStage, save } from './sharedFolderAdapterKit';

vi.setConfig({ testTimeout: processTimeout, hookTimeout: processTimeout });

it.each(['EACCES', 'ENOSPC', 'ENAMETOOLONG', 'ENOENT', 'ENOTDIR', 'EROFS', 'ENOTSUP', 'EXDEV'])(
  'refuses %s only before publication', (code) => {
    expect(classifyPlacement(failure(code), 'before', 'missing')).toBe('refused');
    expect(classifyPlacement(failure(code), 'after', 'missing')).toBe('pending');
  },
);

it.each(['EBUSY', 'EPERM', 'EMFILE', 'EIO'])('holds %s even before publication', (code) => {
  expect(classifyPlacement(failure(code), 'before', 'missing')).toBe('pending');
});

it.each([
  ['exact', 'before', 'existing'],
  ['exact', 'after', 'existing'],
  ['different', 'before', 'collision'],
  ['different', 'after', 'pending'],
  ['unverified', 'before', 'pending'],
  ['missing', 'before', 'pending'],
] as const)('classifies EEXIST with %s and phase %s', (readback, phase, outcome) => {
  expect(classifyPlacement(failure('EEXIST'), phase, readback)).toBe(outcome);
});

const applied = async () => ({ kind: 'applied' as const });
const dispatchEffect = (adapter: SharedFolderAdapter, id: string, run: () => Promise<{ kind: 'applied' }>) =>
  adapter.dispatchFollowUp(id, 'projection', run, () => true);

it('publishes exact binary bytes and never replaces an exclusive winner', () => {
  const { folder } = fixture();
  folder.publishExclusiveBytes('binary', Buffer.from([0, 255, 128]));
  expect(() => folder.publishExclusiveBytes('binary', Buffer.from([1]))).toThrow(
    expect.objectContaining({ code: 'EEXIST' }),
  );
  expect(folder.readPublishedBytes('binary')).toEqual(Buffer.from([0, 255, 128]));
});

it('keeps a partial linkless copy when the copy fails', () => {
  const { folder, shared } = fixture();
  vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw failure('ENOTSUP'); });
  const write = fs.writeFileSync;
  vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, opts) => {
    if (typeof file !== 'number') return write(file, data, opts);
    write(file, Buffer.from([1]));
    throw failure('ENOSPC');
  });
  expect(() => folder.publishExclusiveBytes('binary', Buffer.from([1, 2]))).toThrow(/binary/);
  expect(fs.readFileSync(path.join(shared, 'binary'))).toEqual(Buffer.from([1]));
});

it('recovers exact bytes after a crash before the local receipt, using a fresh name without flush proof', () => {
  const { folder, pending, shared, privateFolder } = fixture();
  const sealed = save();
  pending.freeze(sealed);
  pending.markAttempt(sealed.saveId);
  folder.publishExclusiveBytes(publishedName(sealed), sealed.bytes);
  const restarted = new SharedFolderAdapter(folder, new PendingSaves(privateFolder, shared));
  expect(restarted.checkNow(sealed.saveId).status).toBe('committed');
  expect(folder.list()).toContain(publishedName(sealed));
  expect(folder.list()).toHaveLength(process.platform === 'win32' ? 2 : 1);
  expect(restarted.poll().records[0]?.bytes).toEqual(sealed.bytes);
});

it('never drops uncertain saves across restart or authorizes discard from an absent listing', () => {
  const { folder, pending, shared, privateFolder } = fixture();
  const sealed = save();
  pending.freeze(sealed);
  pending.markAttempt(sealed.saveId);
  const restarted = new SharedFolderAdapter(folder, new PendingSaves(privateFolder, shared));
  holdSharedStage(shared, 'EACCES');
  expect(restarted.checkNow(sealed.saveId).status).toBe('pending');
  expect(restarted.discard(sealed.saveId)).toBe(false);
  expect(pending.get(sealed.saveId)?.sealed.bytes).toEqual(sealed.bytes);
});

it('replays renamed exact bytes without a local mirror and keeps partial and wrong-hash files as evidence', () => {
  const { folder, adapter, shared } = fixture();
  const sealed = save();
  const name = publishedName(sealed);
  const partial = `${name} partial`;
  const altered = `${name} altered`;
  const held = `working.${name}.tmp`;
  folder.publishExclusiveBytes(`${name} (conflicted copy)`, sealed.bytes);
  fs.writeFileSync(path.join(shared, partial), sealed.bytes.subarray(0, 10));
  fs.writeFileSync(path.join(shared, altered), save(2).bytes);
  fs.writeFileSync(path.join(shared, held), save(3).bytes);
  expect(adapter.poll().records.map((entry) => entry.saveId)).toEqual([sealed.saveId]);
  expect(adapter.poll().evidence.map((entry) => entry.name).sort()).toEqual([altered, partial]);
  expect(folder.list()).toContain(held);
});

it('keeps verified records through a listing blip and rechecks equal-size changes', () => {
  const { folder, pending, shared } = fixture();
  let hidden = false;
  const adapter = new SharedFolderAdapter({ ...folder, list: () => hidden ? [] : folder.list() }, pending);
  const sealed = save();
  expect(adapter.save(sealed).status).toBe('committed');
  expect(adapter.poll().records).toHaveLength(1);
  hidden = true;
  expect(adapter.poll().records).toHaveLength(1);
  hidden = false;
  fs.writeFileSync(path.join(shared, publishedName(sealed)), save(1).bytes);
  expect(adapter.poll()).toMatchObject({
    records: [{ saveId: sealed.saveId }], evidence: [{ name: publishedName(sealed) }],
  });
});

it('does not dispatch an effect from an existing exact claim', async () => {
  const { folder, pending, adapter } = fixture();
  const sealed = save();
  expect(adapter.save(sealed).status).toBe('committed');
  const dispatch = vi.fn(applied);
  await dispatchEffect(adapter, sealed.saveId, dispatch);
  await dispatchEffect(new SharedFolderAdapter(folder, pending, () => true), sealed.saveId, dispatch);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('does not publish a draft when persisting the attempt fails, then recovers the draft', () => {
  const { folder, privateFolder, pending, adapter } = fixture();
  const sealed = save();
  pending.freeze(sealed);
  vi.spyOn(privateFolder, 'writeDurable').mockImplementationOnce(() => { throw failure('ENOSPC'); });
  expect(() => adapter.save(sealed)).toThrow(/recovery state/);
  expect(folder.list()).toEqual([]);
  expect(pending.list()[0]?.sealed.bytes).toEqual(sealed.bytes);
  expect(new SharedFolderAdapter(folder, pending).checkNow(sealed.saveId).status).toBe('committed');
});

it('keeps the first Pending reservation if interrupted before shared placement', () => {
  const { folder, privateFolder, adapter, shared } = fixture();
  const sealed = save();
  const publish = privateFolder.publishExclusiveBytes;
  vi.spyOn(privateFolder, 'publishExclusiveBytes').mockImplementationOnce((name, bytes) => {
    publish(name, bytes);
    throw failure('EIO');
  });
  expect(() => adapter.save(sealed)).toThrow(/Keeping recovery bytes/);
  expect(folder.list()).toEqual([]);
  const reopened = new PendingSaves(privateFolder, shared);
  expect(reopened.get(sealed.saveId)).toMatchObject({ status: 'pending', sealed: { bytes: sealed.bytes } });
  const recovered = new SharedFolderAdapter(folder, reopened).checkNow(sealed.saveId);
  expect(recovered.status).toBe('committed');
  expect(folder.readPublishedBytes(publishedName(sealed))).toEqual(sealed.bytes);
});

it('recovers exact placement after the committed receipt write fails', () => {
  const { folder, privateFolder, pending, adapter } = fixture();
  const sealed = save();
  const write = privateFolder.writeDurable;
  vi.spyOn(privateFolder, 'writeDurable').mockImplementation((name, text) => {
    if (JSON.parse(text).status === 'committed') throw failure('ENOSPC');
    write(name, text);
  });
  const outcome = adapter.save(sealed);
  expect(outcome.status).toBe('pending');
  expect(errorText(outcome.error)).toContain('ENOSPC');
  expect(folder.readPublishedBytes(publishedName(sealed))).toEqual(sealed.bytes);
  expect(pending.get(sealed.saveId)?.status).toBe('pending');
  vi.restoreAllMocks();
  expect(new SharedFolderAdapter(folder, pending).checkNow(sealed.saveId).status).toBe('committed');
  expect(folder.list()).toContain(publishedName(sealed));
  expect(folder.list()).toHaveLength(process.platform === 'win32' ? 2 : 1);
});

it('does not replay a working file even while it is flushed and held before placement', () => {
  const { folder, adapter } = fixture();
  const sealed = save();
  const link = fs.linkSync;
  vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
    if (to.toString().endsWith('.sealed')) {
      expect(fs.readFileSync(from)).toEqual(sealed.bytes);
      expect(folder.list()).toContain(path.basename(from.toString()));
      expect(adapter.poll().records).toEqual([]);
    }
    link(from, to);
  });
  expect(adapter.save(sealed).status).toBe('committed');
});

it('recovers delayed visibility with a second physical copy only if flush proof is unavailable', () => {
  const { folder, pending } = fixture();
  let hidden = true;
  const remote = {
    ...folder,
    readPublishedBytes: (name: string) => hidden ? null : folder.readPublishedBytes(name),
  };
  const sealed = save();
  expect(new SharedFolderAdapter(remote, pending).save(sealed).status).toBe('pending');
  expect(new SharedFolderAdapter(remote, pending).checkNow(sealed.saveId).status).toBe('pending');
  hidden = false;
  expect(new SharedFolderAdapter(remote, pending).checkNow(sealed.saveId).status).toBe('committed');
  expect(folder.list()).toContain(publishedName(sealed));
  expect(folder.list()).toHaveLength(process.platform === 'win32' ? 2 : 1);
});

it('holds a flush failure until the next successful barrier check', () => {
  const { folder, pending } = fixture();
  const sealed = save();
  const publish = vi.fn(folder.publishExclusiveBytes).mockImplementationOnce((name, bytes) => {
    folder.publishExclusiveBytes(name, bytes);
    throw failure('EIO');
  });
  const adapter = new SharedFolderAdapter({ ...folder, publishExclusiveBytes: publish }, pending);
  const outcome = adapter.save(sealed);
  expect(outcome.status).toBe('pending');
  expect(errorText(outcome.error)).toContain('EIO');
  expect(adapter.checkNow(sealed.saveId).status).toBe('committed');
});

it('renames only after a different complete placement wins the name', () => {
  const { folder, adapter } = fixture();
  const sealed = save();
  const original = publishedName(sealed);
  folder.publishExclusiveBytes(original, save(1).bytes);
  const outcome = adapter.save(sealed);
  expect(outcome.status).toBe('committed');
  expect(outcome.save.target).not.toBe(original);
  expect(folder.readPublishedBytes(original)).toEqual(save(1).bytes);
});

it('can recover a live retry through a verified conflict-copy name after restart', () => {
  const { folder, pending, shared, privateFolder } = fixture();
  const sealed = save();
  pending.freeze(sealed);
  pending.markAttempt(sealed.saveId);
  folder.publishExclusiveBytes(`${publishedName(sealed)} (conflict)`, sealed.bytes);
  const restarted = new SharedFolderAdapter(folder, new PendingSaves(privateFolder, shared));
  expect(restarted.checkNow(sealed.saveId).status).toBe('committed');
});

it('keeps a failed read as evidence and retries it on poll', () => {
  const { folder, pending } = fixture();
  const sealed = save();
  folder.publishExclusiveBytes(publishedName(sealed), sealed.bytes);
  const read = vi.fn(folder.readPublishedBytes).mockImplementationOnce(() => { throw failure('EIO'); });
  const adapter = new SharedFolderAdapter({ ...folder, readPublishedBytes: read }, pending);
  expect(adapter.poll()).toMatchObject({ incomplete: true, records: [], evidence: [{ name: publishedName(sealed) }] });
  expect(adapter.poll()).toMatchObject({ incomplete: false, records: [{ saveId: sealed.saveId }], evidence: [] });
});

it('reports a placement failure when exact readback proves the save committed', () => {
  const { folder, pending } = fixture();
  const sealed = save();
  const notes: ErrorNote[] = [];
  const adapter = new SharedFolderAdapter({
    ...folder,
    retryWriterFlush: () => true,
  }, pending);
  folder.publishExclusiveBytes(publishedName(sealed), sealed.bytes);
  installErrorNotes((note) => notes.push(note));
  try {
    expect(adapter.save(sealed).status).toBe('committed');
    expect(notes).toHaveLength(1);
    expect(notes[0].text).toContain('EEXIST');
  } finally {
    installErrorNotes(undefined);
  }
});

it('accepts an exact existing placement for the same save ID and refuses different input under that ID', () => {
  const { folder, adapter } = fixture();
  const sealed = save();
  folder.publishExclusiveBytes(publishedName(sealed), sealed.bytes);
  expect(adapter.save(sealed).status).toBe('committed');
  expect(adapter.save(sealed).status).toBe('committed');
  const changed = sealSave('check', 'deal', sealed.saveId, [0], Buffer.from('changed'));
  expect(() => adapter.save(changed)).toThrow(/different input/);
  expect(folder.list()).toContain(publishedName(sealed));
  expect(folder.list()).toHaveLength(process.platform === 'win32' ? 2 : 1);
});

it('requires named discard of a refused save and retains its original cause until then', () => {
  const { folder, adapter, pending, shared } = fixture();
  const sealed = save();
  holdSharedStage(shared, 'EACCES');
  expect(adapter.save(sealed).status).toBe('refused');
  expect(pending.get(sealed.saveId)?.cause).toContain('EACCES');
  expect(adapter.discard('a-different-save')).toBe(false);
  expect(pending.get(sealed.saveId)?.sealed.bytes).toEqual(sealed.bytes);
  expect(adapter.discard(sealed.saveId)).toBe(true);
  expect(pending.list()).toEqual([]);
  expect(folder.list()).toEqual([]);
});

it('keeps a half-hydrated read out of replay until exact bytes arrive', () => {
  const { folder, pending } = fixture();
  const sealed = save();
  folder.publishExclusiveBytes(publishedName(sealed), sealed.bytes);
  const read = vi.fn(folder.readPublishedBytes).mockReturnValueOnce(sealed.bytes.subarray(0, 12));
  const adapter = new SharedFolderAdapter({ ...folder, readPublishedBytes: read }, pending);
  expect(adapter.poll()).toMatchObject({ records: [], evidence: [{ bytes: sealed.bytes.subarray(0, 12) }] });
  expect(adapter.poll()).toMatchObject({ records: [{ saveId: sealed.saveId }], evidence: [] });
});

it('retires recovery only with a durable receipt and an exact local replica', () => {
  const { adapter, pending, folder } = fixture();
  const sealed = save();
  expect(adapter.save(sealed).status).toBe('committed');
  expect(adapter.retire(sealed.saveId, () => false, () => sealed.bytes)).toBe(false);
  expect(adapter.retire(sealed.saveId, () => true, () => save(1).bytes)).toBe(false);
  expect(adapter.retire(sealed.saveId, () => true, () => null)).toBe(false);
  expect(pending.get(sealed.saveId)?.sealed.bytes).toEqual(sealed.bytes);
  expect(adapter.retire(sealed.saveId, () => true, () => sealed.bytes)).toBe(true);
  expect(pending.get(sealed.saveId)).toBeNull();
  expect(folder.readPublishedBytes(publishedName(sealed))).toEqual(sealed.bytes);
});

it('holds an unclaimed effect when the install cannot prove authority', async () => {
  const { folder, pending, adapter } = fixture();
  const sealed = save();
  expect(adapter.save(sealed).status).toBe('committed');
  const dispatch = vi.fn(applied);
  const copied = new SharedFolderAdapter(folder, pending, () => false);
  expect(await dispatchEffect(copied, sealed.saveId, dispatch)).toBe(false);
  expect(dispatch).not.toHaveBeenCalled();
  expect(folder.list()).toEqual([publishedName(sealed)]);
});

it('recovers a pending save on poll without reissuing placement when readback proves durability', () => {
  const { folder, pending } = fixture();
  const sealed = save();
  pending.freeze(sealed);
  pending.markAttempt(sealed.saveId);
  folder.publishExclusiveBytes(publishedName(sealed), sealed.bytes);
  const publish = vi.fn(folder.publishExclusiveBytes);
  new SharedFolderAdapter({ ...folder, publishExclusiveBytes: publish }, pending).poll();
  expect(pending.get(sealed.saveId)?.status).toBe('committed');
  expect(publish).toHaveBeenCalledTimes(process.platform === 'win32' ? 1 : 0);
});

it('retries a proved stopped short copy under a new name without deleting the original', () => {
  const { adapter, folder, pending } = fixture();
  const sealed = save();
  const name = publishedName(sealed);
  pending.freeze(sealed);
  vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw failure('ENOTSUP'); });
  const write = fs.writeFileSync;
  let interrupted = false;
  vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, opts) => {
    if (typeof file !== 'number' || interrupted) return write(file, data, opts);
    interrupted = true;
    write(file, Buffer.from(data as Uint8Array).subarray(0, 10));
    throw failure('ENOSPC');
  });
  expect(adapter.save(sealed)).toMatchObject({ status: 'pending', save: { status: 'stopped-short' } });
  expect(folder.list()).toEqual([name]);
  const outcome = new SharedFolderAdapter(folder, pending).checkNow(sealed.saveId);
  expect(outcome.status).toBe('committed');
  expect(outcome.save.target).not.toBe(name);
  expect(folder.readPublishedBytes(name)).toEqual(sealed.bytes.subarray(0, 10));
});

it('reopens verified cache during a listing blip without republishing', () => {
  const { folder, pending, privateFolder, shared } = fixture();
  const sealed = save();
  folder.publishExclusiveBytes(publishedName(sealed), sealed.bytes);
  const cache = () => new VerifiedSaveCache(privateFolder, shared);
  const online = new SharedFolderAdapter(folder, pending, undefined, cache());
  expect(online.poll().records).toHaveLength(1);
  const publish = vi.fn(folder.publishExclusiveBytes);
  const blip = { ...folder, list: () => [], publishExclusiveBytes: publish };
  const reopened = new SharedFolderAdapter(blip, pending, undefined, cache());
  expect(reopened.poll()).toMatchObject({ records: [{ saveId: sealed.saveId }], incomplete: true });
  expect(publish).not.toHaveBeenCalled();
});

it('keeps verified work in view on a cache write error and retries on poll', () => {
  const { folder, pending, privateFolder, shared } = fixture();
  const sealed = save();
  folder.publishExclusiveBytes(publishedName(sealed), sealed.bytes);
  vi.spyOn(privateFolder, 'publishExclusiveBytes').mockImplementationOnce(() => { throw failure('ENOSPC'); });
  const cache = new VerifiedSaveCache(privateFolder, shared);
  const adapter = new SharedFolderAdapter(folder, pending, undefined, cache);
  expect(adapter.poll()).toMatchObject({
    records: [{ saveId: sealed.saveId }], evidence: [{ error: expect.any(Error) }],
  });
  expect(adapter.poll()).toMatchObject({ records: [{ saveId: sealed.saveId }], evidence: [] });
});

it('probes exclusive placement and flush without leaving anything in replay', () => {
  const { adapter, folder } = fixture();
  expect(adapter.probe()).toEqual({ scope: 'local' });
  expect(folder.list()).toEqual([]);
});

it('preserves the path and known component limit on long-name refusal', () => {
  const { adapter, pending, shared, folder } = fixture();
  const sealed = sealSave('check', 'deal', 'x'.repeat(190), [0], Buffer.from('source'));
  const target = publishedName(sealed);
  const link = fs.linkSync;
  vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
    if (to.toString() === path.join(shared, target)) throw failure('ENAMETOOLONG');
    link(from, to);
  });
  const outcome = adapter.save(sealed);
  expect(outcome.status).toBe('refused');
  expect(pending.get(sealed.saveId)?.cause).toContain(path.join(shared, target));
  expect(pending.get(sealed.saveId)?.cause).toContain('255');
  expect(folder.list()).toEqual([]);
});

it('does not resend a retired save after restart and a missing team-folder read', () => {
  const { adapter, folder, pending } = fixture();
  const sealed = save();
  expect(adapter.save(sealed).status).toBe('committed');
  expect(adapter.retire(sealed.saveId, () => true, () => sealed.bytes)).toBe(true);
  const publish = vi.fn(folder.publishExclusiveBytes);
  const absent = { ...folder, list: () => [], readPublishedBytes: () => null, publishExclusiveBytes: publish };
  expect(new SharedFolderAdapter(absent, pending).save(sealed).status).toBe('committed');
  expect(publish).not.toHaveBeenCalled();
});

it('reports verified digest variants of the same event without hiding either record', () => {
  const { folder, adapter } = fixture();
  const first = save();
  const second = sealSave('check', 'deal', first.saveId, [0], Buffer.from('different source'));
  folder.publishExclusiveBytes(publishedName(first), first.bytes);
  folder.publishExclusiveBytes(publishedName(second), second.bytes);
  const view = adapter.poll();
  expect(view.records).toHaveLength(2);
  expect(view.conflicts).toEqual([{
    eventId: first.events[0]?.id,
    digests: [first.sealedDigest, second.sealedDigest].sort(),
  }]);
});

it('cannot dispatch again after an issued effect claim disappears from the team view', async () => {
  const { folder, pending, adapter } = fixture();
  const sealed = save();
  expect(adapter.save(sealed).status).toBe('committed');
  const dispatch = vi.fn(applied);
  expect(await dispatchEffect(adapter, sealed.saveId, dispatch)).toBe(true);
  const claim = folder.list().find((name) => name.startsWith('effect.'));
  expect(claim).toBeDefined();
  folder.remove(claim!);
  expect(await dispatchEffect(new SharedFolderAdapter(folder, pending, () => true), sealed.saveId, dispatch))
    .toBe(false);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('reopens a committed save before its first cache poll despite a cold listing blip', () => {
  const { folder, pending, adapter } = fixture();
  const sealed = save();
  expect(adapter.save(sealed).status).toBe('committed');
  const missing = { ...folder, list: () => [], readPublishedBytes: () => null };
  expect(new SharedFolderAdapter(missing, pending).poll()).toMatchObject({
    records: [{ saveId: sealed.saveId }], incomplete: true,
  });
});

it('rejects a read whose named placement changes while the old file is open', () => {
  const { folder, shared } = fixture();
  const sealed = save();
  const name = publishedName(sealed);
  const target = path.join(shared, name);
  folder.publishExclusiveBytes(name, sealed.bytes);
  const read = fs.readFileSync;
  vi.spyOn(fs, 'readFileSync').mockImplementationOnce((file, options) => {
    fs.renameSync(target, path.join(shared, 'old-file'));
    fs.writeFileSync(target, save(1).bytes);
    return read(file, options);
  });
  expect(() => folder.readPublishedBytes(name)).toThrow(/Published file changed/);
});

it('keeps a damaged recovery file without hiding other committed local work', () => {
  const { adapter, pending, folder, privateFolder } = fixture();
  const sealed = save();
  expect(adapter.save(sealed).status).toBe('committed');
  privateFolder.write('pending-save.damaged.json', '{"bytes":');
  const missing = { ...folder, list: () => [] };
  const view = new SharedFolderAdapter(missing, pending).poll();
  expect(view.records).toMatchObject([{ saveId: sealed.saveId }]);
  expect(view.evidence).toMatchObject([{ name: 'pending-save.damaged.json', error: expect.any(Error) }]);
  expect(privateFolder.read('pending-save.damaged.json')).toBe('{"bytes":');
});

it('can retry an effect after a proved prepublication refusal', async () => {
  const { folder, pending, adapter, shared } = fixture();
  const sealed = save();
  expect(adapter.save(sealed).status).toBe('committed');
  holdSharedStage(shared, 'EACCES');
  const dispatch = vi.fn(applied);
  await expect(dispatchEffect(adapter, sealed.saveId, dispatch)).rejects.toThrow(/Claiming effect/);
  vi.restoreAllMocks();
  expect(await dispatchEffect(new SharedFolderAdapter(folder, pending, () => true), sealed.saveId, dispatch))
    .toBe(true);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('returns an async effect failure and never dispatches that effect again', async () => {
  const { adapter } = fixture();
  const sealed = save();
  expect(adapter.save(sealed).status).toBe('committed');
  const dispatch = vi.fn(async () => { throw failure('EIO'); });
  await expect(dispatchEffect(adapter, sealed.saveId, dispatch)).rejects.toThrow('EIO');
  expect(await dispatchEffect(adapter, sealed.saveId, dispatch)).toBe(false);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

