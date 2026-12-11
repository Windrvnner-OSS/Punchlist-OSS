import fs from 'node:fs';
import { processDeadlines } from '../setup/processDeadlines';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { publishExclusiveBytes, WriterFlushes } from '../../src/backend/publishedBytes';
import { PendingSaves } from '../../src/backend/pendingSaves';
import { publishedName } from '../../src/backend/sealedSave';
import { SharedFolderAdapter } from '../../src/backend/sharedFolderAdapter';
import { errorText } from '../../src/domain/result';
import { flushedWritesTimeout } from '../deadlines';
import { failure, fixture, holdSharedStage, save } from './sharedFolderAdapterKit';
import { combineErrors } from '../../src/backend/sharedSavePlacement';



it('reports the link cause and retains the copy error code when both placements fail', () => {
  const { shared } = fixture();
  const link = new Error('Link failed', { cause: new Error('Link service refused the operation') });
  vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => { throw link; });
  const stage = () => publishExclusiveBytes(
    shared, 'binary', Buffer.from([1]),
    (name, _data, place) => place?.(path.join(shared, 'absent'), path.join(shared, name)),
    undefined, new WriterFlushes(),
  );
  expect(stage).toThrow(expect.objectContaining({
    code: 'ENOENT',
    cause: expect.objectContaining({
      cause: expect.objectContaining({
        message: expect.stringContaining('Link failed: Link service refused the operation'),
        cause: expect.objectContaining({ code: 'ENOENT' }),
      }),
    }),
  }));
});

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
  expect(pending.update(stale, 'refused', failure('EACCES')).status).toBe('committed');
  expect(other.get(sealed.saveId)?.status).toBe('committed');
});

it('rechecks every old path even when only the bytes on a listed path change', () => {
  const { folder, pending, shared } = fixture();
  const adapter = new SharedFolderAdapter(folder, pending);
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

it.each(['succeeds', 'fails'] as const)('recovers a Windows writer when its flush retry %s', (retry) => {
  const { folder, pending } = fixture();
  const adapter = new SharedFolderAdapter(folder, pending);
  const sealed = save();
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  const link = fs.linkSync;
  vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
    if (to.toString().endsWith('.sealed')) throw failure('EPERM');
    link(from, to);
  });
  const target = publishedName(sealed);
  const open = fs.openSync;
  let failedWriter: number | undefined;
  vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    const fd = open(file, flags, mode);
    if (fd === failedWriter) failedWriter = undefined;
    if (flags === 'wx' && path.basename(file.toString()) === target) failedWriter = fd;
    return fd;
  });
  const sync = fs.fsyncSync;
  let failFlush = true;
  const flush = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
    if (fd === failedWriter && failFlush) throw failure('EIO');
    sync(fd);
  });
  expect(adapter.save(sealed).save.status).toBe('needs-flush');
  const oldWriter = failedWriter;
  failFlush = retry === 'fails';
  flush.mockClear();
  const result = adapter.checkNow(sealed.saveId);
  expect(flush).toHaveBeenCalledWith(oldWriter);
  expect(result.status).toBe('committed');
  if (retry === 'fails') {
    expect(result.save.target).not.toBe(target);
    expect(result.save.unflushedTargets).toContain(target);
  } else {
    expect(result.save.target).toBe(target);
  }
  expect(folder.retryWriterFlush(target)).toBe(false);
});

it('does not place when another writer already marked the frozen draft as attempted', () => {
  const { folder, pending, privateFolder, shared } = fixture();
  const other = new PendingSaves(privateFolder, shared);
  const sealed = save();
  pending.freeze(sealed);
  const mark = pending.markAttempt.bind(pending);
  vi.spyOn(pending, 'markAttempt').mockImplementationOnce((id, observed) => {
    other.markAttempt(id);
    return mark(id, observed);
  });
  expect(new SharedFolderAdapter(folder, pending).save(sealed).status).toBe('pending');
  expect(folder.list()).toEqual([]);
});

type SaveState = NonNullable<ReturnType<PendingSaves['get']>>['status'];
type RecoveryCase = SaveState | 'pending-invalid' | 'pending-win32';

const recoveryExits = {
  draft: 'same',
  pending: 'same',
  'pending-invalid': 'new',
  'pending-win32': 'new',
  unpublished: 'same',
  'stopped-short': 'new',
  'needs-flush': 'new',
  committed: 'same',
  refused: 'manual',
} satisfies Record<RecoveryCase, 'same' | 'new' | 'manual'>;

function placeAtRecoveryBoundary(state: RecoveryCase, setup: ReturnType<typeof fixture>) {
  const { adapter, pending, shared } = setup;
  const sealed = save();
  if (state === 'committed') return adapter.save(sealed).save;
  if (state === 'unpublished' || state === 'refused') {
    const outage = holdSharedStage(shared, state === 'refused' ? 'EACCES' : 'EMFILE');
    const result = adapter.save(sealed);
    outage.mockRestore();
    return result.save;
  }
  const draft = pending.freeze(sealed);
  if (state === 'draft') return draft;
  const attempted = pending.markAttempt(sealed.saveId).save;
  if (state === 'pending') return attempted;
  if (state === 'pending-invalid' || state === 'pending-win32') {
    const bytes = state === 'pending-win32' ? sealed.bytes : sealed.bytes.subarray(0, 10);
    fs.writeFileSync(path.join(shared, draft.target), bytes);
    return attempted;
  }
  const short = state === 'stopped-short';
  fs.writeFileSync(path.join(shared, draft.target), short ? sealed.bytes.subarray(0, 10) : sealed.bytes);
  return pending.update({ ...attempted, shortLength: short ? 10 : undefined }, state, failure('EIO'));
}

function expectWindowsRestart(
  { adapter, pending, folder, shared }: Pick<ReturnType<typeof fixture>, 'adapter' | 'pending' | 'folder' | 'shared'>,
  { sealed, target }: ReturnType<typeof placeAtRecoveryBoundary>, trigger: 'poll' | 'check',
): void {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  const flush = vi.spyOn(fs, 'fsyncSync');
  expect(folder.retryWriterFlush(target)).toBe(false);
  expect(folder.readPublishedBytes(target)).toEqual(sealed.bytes);
  expect(flush).not.toHaveBeenCalled();
  flush.mockRestore();
  if (trigger !== 'poll') return;
  const held = holdSharedStage(shared, 'EACCES');
  expect(adapter.poll()).toMatchObject({ records: [], incomplete: true });
  expect(pending.get(sealed.saveId)?.unflushedTargets).toContain(target);
  held.mockRestore();
}

it.each(Object.entries(recoveryExits) as [RecoveryCase, (typeof recoveryExits)[RecoveryCase]][])(
  'has a restart exit for %s through both poll and Check now', (state, exit) => {
    for (const trigger of ['poll', 'check'] as const) {
      const setup = fixture();
      const saved = placeAtRecoveryBoundary(state, setup);
      const { sealed, target } = saved;
      const { shared, privateFolder } = setup;
      const reopened = new PendingSaves(privateFolder, shared);
      const folder = nodeFolder(shared, [], 'shared');
      const adapter = new SharedFolderAdapter(folder, reopened);
      if (state === 'pending-win32') {
        expectWindowsRestart({ adapter, pending: reopened, folder, shared }, saved, trigger);
      }
      const view = trigger === 'poll' ? adapter.poll() : undefined;
      if (trigger === 'check') expect(adapter.checkNow(sealed.saveId).status).toBe('committed');
      if (view && exit === 'manual') {
        expect(view.incomplete).toBe(true);
        expect(view.evidence).toEqual([{ name: target, error: expect.objectContaining({
          message: expect.stringContaining('EACCES'),
        }) }]);
        expect(reopened.get(sealed.saveId)?.status).toBe('refused');
        expect(folder.list()).toEqual([]);
        expect(adapter.discard(sealed.saveId)).toBe(true);
        expect(adapter.poll()).toMatchObject({ incomplete: false, evidence: [] });
        continue;
      }
      const result = reopened.get(sealed.saveId);
      expect(result?.status).toBe('committed');
      if (exit === 'new') expect(result?.target).not.toBe(target);
      else expect(result?.target).toBe(target);
      expect(folder.readPublishedBytes(result!.target)).toEqual(sealed.bytes);
      if (state === 'pending-invalid') {
        expect(folder.readPublishedBytes(target)).toEqual(sealed.bytes.subarray(0, 10));
      }
      const replayRead = vi.spyOn(folder, 'readPublishedBytes');
      expect(adapter.poll().records.map((record) => record.bytes)).toEqual([sealed.bytes]);
      if (state === 'pending-win32') {
        expect(result?.unflushedTargets).toContain(target);
        expect(fs.readFileSync(path.join(shared, target))).toEqual(sealed.bytes);
        expect(replayRead).not.toHaveBeenCalledWith(target);
        vi.unstubAllGlobals();
      }
      replayRead.mockRestore();
    }
  },
);

const recoveryTargets = 2_001;
// Each target stages one freeze, two writes per blocked attempt, then an attempt, publication and receipt.
// The measured successive-save unit stages three writes (freeze, publish, receipt).
const recoverySaveUnits = Math.ceil(recoveryTargets * 8 / 3);

it('retains the same 2,001 frozen recovery targets under blocked poll and Check now', {
  timeout: flushedWritesTimeout(recoverySaveUnits),
}, ({ onTestFailed }) => {
  const phases: string[] = [];
  let phase = 'freeze';
  let started = performance.now();
  const timing = () => `${phase}: ${Math.round(performance.now() - started)} ms`;
  const advance = (next: string) => {
    phases.push(timing());
    phase = next;
    started = performance.now();
  };
  onTestFailed(() => console.error(`Frozen recovery phases: ${[...phases, timing()].join(', ')}`));
  const { adapter, pending, folder, shared } = fixture();
  const saves = Array.from({ length: recoveryTargets }, (_, index) => save(index + 1));
  const targets = saves.map((sealed) => {
    const { target } = pending.freeze(sealed);
    expect(target).toBe(publishedName(sealed));
    return target;
  });
  advance('blocked poll');
  const held = holdSharedStage(shared, 'EACCES');
  try {
    const polled = adapter.poll();
    expect(polled).toMatchObject({ records: [], incomplete: true });
    expect(polled.evidence.map(({ name }) => name).sort()).toEqual([...targets].sort());
    expect(polled.evidence.map(({ error }) => errorText(error))).toEqual(
      targets.map(() => expect.stringContaining('EACCES')),
    );
    advance('blocked Check now');
    for (const [index, sealed] of saves.entries()) {
      const retained = pending.get(sealed.saveId);
      expect(retained).toMatchObject({ target: targets[index], status: 'refused', sealed: { bytes: sealed.bytes } });
      const checked = adapter.checkNow(sealed.saveId);
      expect(checked).toMatchObject({ status: 'refused', save: retained });
    }
    expect(folder.list()).toEqual([]);
  } finally {
    held.mockRestore();
  }
  advance('unblocked Check now');
  for (const sealed of saves) expect(adapter.checkNow(sealed.saveId).status).toBe('committed');
  advance('recovered poll');
  const recovered = adapter.poll();
  expect(recovered).toMatchObject({ incomplete: false, evidence: [] });
  expect(new Map(recovered.records.map(({ saveId, bytes }) => [saveId, bytes]))).toEqual(
    new Map(saves.map(({ saveId, bytes }) => [saveId, bytes])),
  );
});

it('requires flush proof if an exact target appears during a Windows pending retry', () => {
  const setup = fixture();
  const { sealed, target } = placeAtRecoveryBoundary('pending', setup);
  const { adapter, folder, shared } = setup;
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  const publish = folder.publishExclusiveBytes;
  vi.spyOn(folder, 'publishExclusiveBytes').mockImplementationOnce((name, bytes) => {
    fs.writeFileSync(path.join(shared, name), bytes);
    publish(name, bytes);
  });
  const result = adapter.checkNow(sealed.saveId);
  expect(result.status).toBe('committed');
  expect(result.save.target).not.toBe(target);
  expect(result.save.unflushedTargets).toContain(target);
  expect(fs.readFileSync(path.join(shared, target))).toEqual(sealed.bytes);
});

it('retries under a fresh name when the staged read failed after exclusive creation', () => {
  const { adapter, pending, shared, folder } = fixture();
  const sealed = save();
  const target = publishedName(sealed);
  const link = fs.linkSync;
  vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
    if (to.toString().endsWith('.sealed')) throw failure('ENOTSUP');
    link(from, to);
  });
  const read = fs.readFileSync;
  const broken = vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) => {
    if (typeof file === 'string' && path.dirname(file) === shared && file.endsWith('.tmp')) throw failure('EIO');
    return read(file, options);
  });
  expect(adapter.save(sealed).status).toBe('pending');
  broken.mockRestore();
  expect(folder.readPublishedBytes(target)).toEqual(Buffer.alloc(0));
  const retry = new SharedFolderAdapter(folder, pending).checkNow(sealed.saveId);
  expect(retry.status).toBe('committed');
  expect(retry.save.target).not.toBe(target);
  expect(folder.readPublishedBytes(retry.save.target)).toEqual(sealed.bytes);
});

it('releases an older failed writer handle and does not keep an unbounded history of proofs', () => {
  const { shared } = fixture();
  fs.mkdirSync(shared, { recursive: true });
  const flushes = new WriterFlushes();
  const first = path.join(shared, 'first');
  const second = path.join(shared, 'second');
  const third = path.join(shared, 'third');
  const firstFd = fs.openSync(first, 'wx');
  const secondFd = fs.openSync(second, 'wx');
  const thirdFd = fs.openSync(third, 'wx');
  // Tests share one process and its descriptor numbers: a closed number may already belong to another test's
  // file, so a descriptor counts as released when the writer closed it, not when fstat fails.
  const closed: number[] = [];
  const realClose = fs.closeSync;
  const closing = vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
    closed.push(fd);
    return realClose(fd);
  });
  try {
    flushes.retain(first, firstFd);
    flushes.retain(second, secondFd);
    expect(closed).toEqual([firstFd]);
    expect(flushes.retry(second)).toBe(true);
    flushes.retain(third, thirdFd);
    expect(flushes.retry(third)).toBe(true);
    expect(flushes.retry(second)).toBe(false);
  } finally {
    closing.mockRestore();
    for (const fd of [firstFd, secondFd, thirdFd].filter((fd) => !closed.includes(fd))) fs.closeSync(fd);
  }
});

it('keeps an abandoned unflushed copy out of replay while its new placement is blocked', () => {
  const setup = fixture();
  const { sealed, target } = placeAtRecoveryBoundary('needs-flush', setup);
  const { shared, privateFolder } = setup;
  const folder = nodeFolder(shared, [], 'shared');
  const renamed = `${target} (conflict)`;
  fs.renameSync(path.join(shared, target), path.join(shared, renamed));
  const held = holdSharedStage(shared, 'EACCES');
  const reopened = new SharedFolderAdapter(folder, new PendingSaves(privateFolder, shared));
  const outcome = reopened.checkNow(sealed.saveId);
  expect(outcome.status).toBe('pending');
  expect(outcome.save.target).not.toBe(target);
  expect(reopened.discard(sealed.saveId)).toBe(false);
  expect(reopened.poll()).toMatchObject({ records: [], incomplete: true });
  held.mockRestore();
  expect(reopened.poll().records.map((record) => record.bytes)).toEqual([sealed.bytes]);
  expect(folder.list().sort()).toEqual([outcome.save.target, renamed].sort());
});

it('resolves a pending same-name collision without replacing either save', () => {
  const setup = fixture();
  const { sealed, target } = placeAtRecoveryBoundary('pending', setup);
  const { folder, privateFolder, shared } = setup;
  const winner = save(1);
  folder.publishExclusiveBytes(target, winner.bytes);
  const reopened = new SharedFolderAdapter(folder, new PendingSaves(privateFolder, shared));
  const outcome = reopened.checkNow(sealed.saveId);
  expect(outcome.status).toBe('committed');
  expect(outcome.save.target).not.toBe(target);
  expect(folder.readPublishedBytes(target)).toEqual(winner.bytes);
  expect(folder.readPublishedBytes(outcome.save.target)).toEqual(sealed.bytes);
});

it.each(['missing', 'different'] as const)('abandons a needs-flush target when readback is %s', (readback) => {
  const setup = fixture();
  const { sealed, target } = placeAtRecoveryBoundary('needs-flush', setup);
  const { folder, adapter, shared } = setup;
  const original = path.join(shared, target);
  const replacement = readback === 'different' ? save(1).bytes : null;
  vi.spyOn(folder, 'retryWriterFlush').mockImplementationOnce(() => {
    if (replacement) fs.writeFileSync(original, replacement);
    else fs.unlinkSync(original);
    return true;
  });
  const release = vi.spyOn(folder, 'releaseWriterFlush');
  const outcome = adapter.checkNow(sealed.saveId);
  expect(outcome.status).toBe('committed');
  expect(outcome.save.target).not.toBe(target);
  expect(release).toHaveBeenCalledWith(target);
  expect(outcome.save.unflushedTargets).toContain(target);
  expect(folder.readPublishedBytes(target)).toEqual(replacement);
});

it('blocks a needs-flush name until retirement after a different physical copy proves commitment', () => {
  const setup = fixture();
  const { folder, pending } = setup;
  const { sealed, target } = placeAtRecoveryBoundary('needs-flush', setup);
  const proof = publishedName(sealed, 'peer-copy');
  folder.publishExclusiveBytes(proof, sealed.bytes);
  const adapter = new SharedFolderAdapter(folder, pending);
  expect(adapter.checkNow(sealed.saveId).save.proof).toBe(proof);

  const read = vi.spyOn(folder, 'readPublishedBytes');
  expect(adapter.poll().records).toHaveLength(1);
  expect(read).not.toHaveBeenCalledWith(target);
  expect(adapter.retire(sealed.saveId, () => true, () => sealed.bytes)).toBe(true);
  read.mockClear();
  adapter.poll();
  expect(read).toHaveBeenCalledWith(target);
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
it('keeps both failures as error objects when a cleanup failure follows a placement failure', () => {
  const first = Object.assign(new Error('placement failed'), { code: 'ENOSPC' });
  const second = Object.assign(new Error('cleanup failed'), { code: 'EACCES' });
  const combined = combineErrors('Removing the probe', first, second);
  const members = (combined.cause as AggregateError).errors;
  expect(members).toEqual([first, second]);
  expect(members.map((member: { code: string }) => member.code)).toEqual(['ENOSPC', 'EACCES']);
  expect(errorText(combined)).toContain('placement failed');
  expect(errorText(combined)).toContain('cleanup failed');
});
