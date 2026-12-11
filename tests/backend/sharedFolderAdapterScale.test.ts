import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { publishedName, readSealedSave, sealSave } from '../../src/backend/sealedSave';
import { SharedFolderAdapter } from '../../src/backend/sharedFolderAdapter';
import { documentJournal } from '../../src/backend/documentJournal';
import { PendingSaves } from '../../src/backend/pendingSaves';
import { admittedPlacement } from '../../src/backend/placementIndex';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { countFolderReads, fixture, save } from './sharedFolderAdapterKit';
import { flushedWritesTimeout, waitedTestTimeout } from '../deadlines';

function measuredFolder(folder: ReturnType<typeof fixture>['folder']) {
  let reads = 0;
  let bytes = 0;
  let hints = 0;
  let listings = 0;
  let started = performance.now();
  return {
    ...folder,
    list() {
      listings++;
      return folder.list();
    },
    publishedHint(name: string) {
      hints++;
      return folder.publishedHint(name);
    },
    readPublishedBytes(name: string, verified?: (stamp: string) => void) {
      const data = folder.readPublishedBytes(name, verified);
      reads++;
      bytes += data?.length ?? 0;
      return data;
    },
    readPublishedReplay(name: string, stamp: string) {
      const data = folder.readPublishedReplay(name, stamp);
      reads++;
      bytes += data?.bytes.length ?? 0;
      return data;
    },
    report(label: string) {
      const result = { ms: performance.now() - started, reads, bytes, hints, listings };
      console.info(label, result);
      reads = 0;
      bytes = 0;
      hints = 0;
      listings = 0;
      started = performance.now();
      return result;
    },
  };
}

function populate(shared: string, count: number, start = 0) {
  for (let index = start; index < start + count; index++) {
    const sealed = save(index);
    fs.writeFileSync(path.join(shared, publishedName(sealed)), sealed.bytes);
  }
}

function measureSaveOperations(setup: ReturnType<typeof fixture>, count: number) {
  const { adapter, folder, privateFolder } = setup;
  const publishedReads = vi.spyOn(folder, 'readPublishedBytes');
  const opens = vi.spyOn(fs, 'openSync');
  const flushes = vi.spyOn(fs, 'fsyncSync');
  const reads = vi.spyOn(fs, 'readFileSync');
  const listings = vi.spyOn(fs, 'readdirSync');
  const drafts = vi.spyOn(privateFolder, 'publishExclusiveBytes');
  const updates = vi.spyOn(privateFolder, 'writeDurable');
  try {
    const sealed = save(count);
    expect(adapter.save(sealed).status).toBe('committed');
    const privatePath = path.join(path.dirname(setup.shared), 'private');
    const directoryFlushes = opens.mock.calls.filter(([file]) => file === setup.shared || file === privatePath).length;
    return {
      // Node 22 opens path-based readFileSync calls internally, bypassing the openSync spy.
      opens: opens.mock.calls.length + reads.mock.calls.filter(([file]) => typeof file === 'string').length,
      reads: reads.mock.calls.length,
      publishedReads: publishedReads.mock.calls.length,
      listings: listings.mock.calls.length,
      fileFlushes: flushes.mock.calls.length - directoryFlushes,
      directoryFlushes,
      inputWrites: drafts.mock.calls.filter(([name]) => name.endsWith('.sealed')).length,
      pendingWrites: drafts.mock.calls.filter(([name]) => name.endsWith('.json')).length +
        updates.mock.calls.filter(([name]) => !name.startsWith('committed-')).length,
      receiptWrites: updates.mock.calls.filter(([name]) => name.startsWith('committed-')).length,
    };
  } finally {
    vi.restoreAllMocks();
  }
}

it('keeps the durable operation budget per new save independent of history', { timeout: waitedTestTimeout }, () => {
  const setup = fixture();
  const first = measureSaveOperations(setup, 0);
  for (let index = 1; index <= 16; index++) {
    const sealed = save(index);
    const outcome = setup.adapter.save(sealed);
    expect(outcome.status).toBe('committed');
  }
  populate(setup.shared, 2_000, 17);
  const later = measureSaveOperations(setup, 2_017);
  console.info('per-save filesystem operations', { first, later });
  expect(later).toEqual(first);
  expect(later).toMatchObject({
    opens: process.platform === 'win32' ? 10 : 15,
    reads: 6,
    publishedReads: 1,
    listings: 0,
    inputWrites: 1,
    pendingWrites: 1,
    receiptWrites: 1,
    fileFlushes: process.platform === 'win32' ? 4 : 5,
    directoryFlushes: process.platform === 'win32' ? 0 : 5,
  });
});

it.each([2_000, 20_000])('measures real-disk cold and repeat replay of %i entries', { timeout: waitedTestTimeout },
  (count) => {
    const { folder, pending, shared } = fixture();
    populate(shared, count);
    const measured = measuredFolder(folder);
    const adapter = new SharedFolderAdapter(measured, pending);
    for (const name of measured.list()) readSealedSave(measured.readPublishedBytes(name)!);
    const baseline = measured.report('full verification baseline');
    expect(adapter.poll().records).toHaveLength(count);
    const cold = measured.report('cold replay');
    expect(cold.reads).toBe(baseline.reads);
    expect(cold.bytes).toBe(baseline.bytes);
    expect(cold).toMatchObject({ hints: 0, listings: 1 });
    expect(adapter.poll().records).toHaveLength(count);
    expect(measured.report('repeat poll')).toMatchObject({ reads: Math.ceil(count / 16), hints: 0, listings: 1 });
  },
);

const existingCount = 2_000;
const saveCount = 2_500;
for (const mode of ['successive', 'batch'] as const) {
  it(`measures 2,500 real-disk ${mode} saves`, { timeout: flushedWritesTimeout(saveCount, mode) }, () => {
    const { folder, pending, shared } = fixture();
    populate(shared, existingCount);
    const measured = measuredFolder(folder);
    const adapter = new SharedFolderAdapter(measured, pending);
    adapter.poll();
    measured.report('existing history');
    let savedBytes = 0;
    for (let index = existingCount; index < existingCount + saveCount; index++) {
      const sealed = save(index);
      savedBytes += sealed.bytes.length;
      if (mode === 'batch') folder.publishExclusiveBytes(publishedName(sealed), sealed.bytes);
      else expect(adapter.save(sealed).status).toBe('committed');
    }
    expect(measured.report(mode)).toMatchObject({
      reads: mode === 'batch' ? 0 : saveCount,
      bytes: mode === 'batch' ? 0 : savedBytes,
      hints: 0,
      listings: 0,
    });
    expect(adapter.poll().records).toHaveLength(existingCount + saveCount);
    measured.report('after saves');
  });
}

it('compares a 2,000-document pass with journal replay on equivalent observations',
  { timeout: waitedTestTimeout }, () => {
    const { folder, pending, privateFolder, shared } = fixture();
    const measured = measuredFolder(folder);
    const scope = 'me_0123456789abcdef';
    const at = '2024-01-01T00:00:00.000Z';
    const lines = Array.from({ length: 2_000 }, (_, order) => ({
      v: 1, pc: 'peer', at, docId: `document-${order}`, folder: 'room', rel: `file-${order}.pdf`, order,
    }));
    for (const line of lines) {
      const sealed = sealSave('journal', scope, line.docId, [line.order], Buffer.from(JSON.stringify(line)));
      fs.writeFileSync(path.join(shared, publishedName(sealed)), sealed.bytes);
    }
    let reads = 0;
    let bytes = 0;
    const baseline = documentJournal({
      shared: {
        ...folder,
        readPublishedBytes: (name) => {
          reads++;
          const data = folder.readPublishedBytes(name);
          bytes += data?.byteLength ?? 0;
          return data;
        },
      },
      local: privateFolder, installId: 'local', clock: () => at,
    });
    const started = performance.now();
    const docs = baseline.read(scope).docs;
    console.info('document journal replay', { ms: performance.now() - started, reads, bytes });
    expect(docs.size).toBe(2_000);
    measured.report('document fixture setup');
    const result = new SharedFolderAdapter(measured, pending).poll();
    expect(new Set(result.records.map((entry) => entry.saveId))).toEqual(new Set(docs.keys()));
    expect(measured.report('sealed document boundary').reads).toBe(2_000);
  },
);

it('admits only placement metadata for foreign saves on the observing handle', () => {
  const { folder, pending, shared } = fixture();
  const sealed = save();
  const name = publishedName(sealed);
  const selection = { kind: sealed.kind, scope: 'other' };
  const adapter = new SharedFolderAdapter(folder, pending, undefined, undefined, selection);
  fs.writeFileSync(path.join(shared, name), sealed.bytes);
  expect(adapter.poll().records).toEqual([]);
  expect(admittedPlacement(folder, name)).toEqual({
    path: name, kind: sealed.kind, scope: sealed.scope, digest: sealed.sealedDigest, stamp: folder.publishedHint(name),
  });
  expect(admittedPlacement(nodeFolder(shared, [], 'shared'), name)).toBeUndefined();
  const journal = sealSave('journal', 'other', 'journal', [0], Buffer.from('entry'));
  const journalName = publishedName(journal);
  fs.writeFileSync(path.join(shared, journalName), journal.bytes);
  new SharedFolderAdapter(folder, pending).poll();
  expect(admittedPlacement(folder, journalName)).toBeDefined();
  fs.unlinkSync(path.join(shared, journalName));
  const list = vi.spyOn(folder, 'list').mockImplementationOnce(() => {
    throw new Error('listing unavailable');
  });
  expect(adapter.poll()).toMatchObject({ incomplete: true });
  expect(admittedPlacement(folder, name)).toBeDefined();
  expect(admittedPlacement(folder, journalName)).toBeDefined();
  list.mockRestore();
  fs.unlinkSync(path.join(shared, name));
  expect(adapter.poll()).toMatchObject({ incomplete: false });
  expect(admittedPlacement(folder, name)).toBeUndefined();
  expect(admittedPlacement(folder, journalName)).toBeUndefined();
});

it('shares the oldest-first rotation across sibling views', () => {
  const { folder, pending, shared } = fixture();
  for (let index = 0; index < 64; index++) {
    const sealed = sealSave('check', `deal-${index % 8}`, `save-${index}`, [index], Buffer.from('source'));
    fs.writeFileSync(path.join(shared, publishedName(sealed)), sealed.bytes);
  }
  const adapters = ['deal-0', 'deal-1'].map((scope) =>
    new SharedFolderAdapter(folder, pending, undefined, undefined, { kind: 'check', scope }));
  for (const adapter of adapters) expect(adapter.poll().records).toHaveLength(8);
  const reads = vi.spyOn(folder, 'readPublishedReplay');
  const checked = new Set<string>();
  expect(adapters[0].discoverPublished('check', () => false)).toEqual([]);
  expect(reads).not.toHaveBeenCalled();
  for (let scan = 0; scan < 16; scan++) {
    expect(adapters[scan % 2].poll().incomplete).toBe(false);
    expect(reads.mock.calls).toHaveLength(4);
    for (const [name] of reads.mock.calls) checked.add(name);
    reads.mockClear();
  }
  expect(checked.size).toBe(64);
});

it('does not advance rotation when discovery reads a newly opened owner', () => {
  const { folder, pending, shared } = fixture();
  const first = save();
  const second = sealSave('check', 'other', 'save-1', [1], Buffer.from('foreign'));
  const firstName = publishedName(first);
  fs.writeFileSync(path.join(shared, firstName), first.bytes);
  fs.writeFileSync(path.join(shared, publishedName(second)), second.bytes);
  const open = (scope: string) =>
    new SharedFolderAdapter(folder, pending, undefined, undefined, { kind: 'check', scope });
  const observer = open('unopened');
  observer.poll();
  expect(open(first.scope).discoverPublished('check', () => false)).toEqual([first]);
  const reads = vi.spyOn(folder, 'readPublishedReplay');
  observer.poll();
  expect(reads).toHaveBeenCalledExactlyOnceWith(firstName, expect.any(String));
});

it('clears a repaired discovery fault without re-emitting accepted history', () => {
  const { folder, pending, shared } = fixture();
  const sealed = save();
  const name = publishedName(sealed);
  const file = path.join(shared, name);
  fs.writeFileSync(file, sealed.bytes);
  const adapter = new SharedFolderAdapter(folder, pending, undefined, undefined, { kind: 'check', scope: 'deal' });
  expect(adapter.poll().records).toEqual([sealed]);
  fs.writeFileSync(file, Buffer.from('partial'));
  expect(adapter.poll().evidence).toContainEqual(expect.objectContaining({ name }));
  fs.writeFileSync(file, sealed.bytes);
  expect(adapter.discoverPublished('check', () => false)).toEqual([]);
  expect(adapter.readEvidence()).toEqual([]);
});

it('distinguishes missing foreign and selected placements', () => {
  const { folder, pending, shared } = fixture();
  const selected = save();
  const foreign = sealSave('check', 'other', 'foreign', [1], Buffer.from('foreign'));
  const adapter = new SharedFolderAdapter(folder, pending, undefined, undefined, { kind: 'check', scope: 'deal' });
  const selectedPath = path.join(shared, publishedName(selected));
  const foreignPath = path.join(shared, publishedName(foreign));
  fs.writeFileSync(selectedPath, selected.bytes);
  fs.writeFileSync(foreignPath, foreign.bytes);
  expect(adapter.poll()).toMatchObject({ records: [selected], incomplete: false });
  fs.unlinkSync(foreignPath);
  expect(adapter.poll()).toMatchObject({ records: [selected], incomplete: false });
  fs.unlinkSync(selectedPath);
  expect(adapter.poll()).toMatchObject({ records: [selected], incomplete: true });
  fs.writeFileSync(selectedPath, selected.bytes);
  const reads = vi.spyOn(folder, 'readPublishedBytes');
  expect(adapter.poll()).toMatchObject({ records: [selected], incomplete: false });
  expect(reads).toHaveBeenCalledExactlyOnceWith(publishedName(selected), expect.any(Function));
});

it('hands same-pass verification to the owner and reads a later first-owner placement once', () => {
  const { folder, pending, shared } = fixture();
  const first = save();
  const second = sealSave('check', 'other', 'save-1', [1], Buffer.from('foreign'));
  const firstName = publishedName(first);
  const secondName = publishedName(second);
  fs.writeFileSync(path.join(shared, firstName), first.bytes);
  fs.writeFileSync(path.join(shared, secondName), second.bytes);
  const reads = vi.spyOn(folder, 'readPublishedBytes');
  const open = (scope: string) =>
    new SharedFolderAdapter(folder, pending, undefined, undefined, { kind: 'check', scope });
  expect(open(first.scope).poll().records).toEqual([first]);
  expect(reads.mock.calls.filter(([name]) => name === firstName)).toHaveLength(1);
  const replays = vi.spyOn(folder, 'readPublishedReplay');
  expect(open(second.scope).poll().records).toEqual([second]);
  expect(replays.mock.calls.filter(([name]) => name === secondName)).toHaveLength(1);
});

const scaleTime = '2024-01-01T00:00:00.000Z';

function seedJournalScopes(shared: string, count: number) {
  const scopes = Array.from({ length: count }, (_, index) => `me_${String(index).padStart(16, '0')}`);
  for (const scope of scopes) {
    for (let order = 0; order < 64 / count; order++) {
      const docId = `${scope}-${order}`;
      const line = { v: 1, pc: 'peer', at: scaleTime, docId, folder: 'room', rel: `${docId}.pdf`, order };
      const sealed = sealSave('journal', scope, docId, [order], Buffer.from(JSON.stringify(line)));
      fs.writeFileSync(path.join(shared, publishedName(sealed)), sealed.bytes);
    }
  }
  return scopes;
}

it('bounds durable reads across eight sequential document scopes', () => {
  const { folder, privateFolder, shared } = fixture();
  const scopes = seedJournalScopes(shared, 8);
  const journal = documentJournal({ shared: folder, local: privateFolder, installId: 'local', clock: () => scaleTime });
  const disk = countFolderReads(shared);
  for (const scope of scopes) expect(journal.read(scope).docs.size).toBe(8);
  disk.stop();
  const reads = disk.reads.filter((name) => name.endsWith('.sealed')).length;
  const fileFlushes = disk.flushes.filter((name) => name.endsWith('.sealed')).length;
  const directoryFlushes = disk.flushes.filter((name) => name === '').length;
  console.info('sequential journal placements', { reads, fileFlushes, directoryFlushes });
  const bound = 64 + 7 * 4 + 56;
  expect(reads).toBeLessThanOrEqual(bound);
  if (process.platform !== 'win32') {
    expect(fileFlushes).toBe(64);
    expect(directoryFlushes).toBe(64);
  }
});

it('does not admit an alias blocked by a participating peer recovery', () => {
  const { adapter, folder, pending, shared } = fixture();
  const sealed = save();
  const draft = pending.freezeForAttempt(sealed).save;
  pending.update({ ...draft, unflushedTargets: [draft.target] }, 'committed');
  const alias = `${draft.target} (conflict)`;
  fs.writeFileSync(path.join(shared, alias), sealed.bytes);
  const siblingPending = new PendingSaves(nodeFolder(path.join(shared, '..', 'sibling')), 'sibling');
  const sibling = new SharedFolderAdapter(folder, siblingPending, undefined, undefined,
    { kind: sealed.kind, scope: 'sibling' });
  const { views } = SharedFolderAdapter.pollTogether('check', new Map([['deal', adapter], ['sibling', sibling]]));
  expect(admittedPlacement(folder, alias)).toBeUndefined();
  expect(admittedPlacement(folder, draft.target)).toBeUndefined();
  expect(views.get('sibling')).toMatchObject({ incomplete: true, evidence: [{ name: draft.target }] });
  expect(views.get('deal')?.records).toEqual([sealed]);
});

it.each([2, 8])('lists and verifies the journal once for %i participating scopes', (count) => {
  const { folder, privateFolder, shared } = fixture();
  const scopes = seedJournalScopes(shared, count);
  const journal = documentJournal({ shared: folder, local: privateFolder, installId: 'local', clock: () => scaleTime });
  const list = vi.spyOn(folder, 'list');
  const lstat = vi.spyOn(fs, 'lstatSync');
  const stat = vi.spyOn(fs, 'statSync');
  const fstat = vi.spyOn(fs, 'fstatSync');
  const statsByScope = new Map<string, number>();
  function countStats<T>(name: string, read: () => T): T {
    const before = fstat.mock.calls.length;
    const bytes = read();
    const scope = scopes.find((candidate) => name.startsWith(`journal.${candidate}-`))!;
    statsByScope.set(scope, (statsByScope.get(scope) ?? 0) + fstat.mock.calls.length - before);
    return bytes;
  }
  const { readPublishedBytes, readPublishedReplay } = folder;
  vi.spyOn(folder, 'readPublishedBytes').mockImplementation((name, verified) =>
    countStats(name, () => readPublishedBytes(name, verified)));
  vi.spyOn(folder, 'readPublishedReplay').mockImplementation((name, stamp) =>
    countStats(name, () => readPublishedReplay(name, stamp)));
  const disk = countFolderReads(shared);
  try {
    for (const expected of [64, 4]) {
      const snapshots = journal.readScopes(scopes);
      for (const scope of scopes) {
        expect(snapshots.get(scope)?.docs.size).toBe(64 / count);
        const reads = disk.reads.filter((name) => admittedPlacement(folder, name)?.scope === scope);
        const stats = lstat.mock.calls.filter(([file]) => typeof file === 'string' &&
          admittedPlacement(folder, path.basename(file))?.scope === scope && path.dirname(file) === shared);
        expect(stats).toHaveLength(reads.length * 2);
        expect(statsByScope.get(scope) ?? 0).toBe(reads.length);
      }
      expect(list).toHaveBeenCalledTimes(1);
      expect(disk.reads).toHaveLength(expected);
      expect(stat.mock.calls.filter(([file]) => typeof file === 'string' && path.dirname(file) === shared)).toEqual([]);
      if (process.platform !== 'win32') {
        const expectedFlushes = expected === 64 ? expected : 0;
        expect(disk.flushes.filter((name) => name.endsWith('.sealed'))).toHaveLength(expectedFlushes);
        expect(disk.parentFlushes).toHaveLength(expectedFlushes);
      }
      list.mockClear();
      lstat.mockClear();
      stat.mockClear();
      statsByScope.clear();
      disk.reads.length = 0;
      disk.flushes.length = 0;
      disk.parentFlushes.length = 0;
    }
  } finally {
    disk.stop();
  }
  list.mockImplementationOnce(() => { throw new Error('batch listing unavailable'); });
  const cached = journal.readScopes(scopes);
  for (const scope of scopes) {
    expect(cached.get(scope)?.docs.size).toBe(64 / count);
    expect(journal.delivery(scope)?.incomplete).toBe(true);
  }
});
