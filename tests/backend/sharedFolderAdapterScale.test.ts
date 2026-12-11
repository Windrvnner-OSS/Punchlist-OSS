import { processTimeout, flushedWritesTimeout, waitedTestTimeout } from '../deadlines';
import fs from 'node:fs';
import { processDeadlines } from '../setup/processDeadlines';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { publishedName, readSealedSave, sealSave } from '../../src/backend/sealedSave';
import { SharedFolderAdapter } from '../../src/backend/sharedFolderAdapter';
import { documentJournal } from '../../src/backend/documentJournal';
import { fixture, save } from './sharedFolderAdapterKit';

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
    readPublishedBytes(name: string) {
      const data = folder.readPublishedBytes(name);
      reads++;
      bytes += data?.length ?? 0;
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
      pendingWrites: drafts.mock.calls.length +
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
    opens: process.platform === 'win32' ? 8 : 12,
    reads: 5,
    publishedReads: 1,
    listings: 0,
    pendingWrites: 1,
    receiptWrites: 1,
    fileFlushes: process.platform === 'win32' ? 3 : 4,
    directoryFlushes: process.platform === 'win32' ? 0 : 4,
  });
});

it.each([2_000, 20_000])('measures real-disk cold and repeat replay of %i entries', { timeout: processTimeout },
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

it('compares a 2,000-document pass with the existing journal on equivalent observations',
  { timeout: processTimeout }, () => {
    const { folder, pending, privateFolder, shared } = fixture();
    const measured = measuredFolder(folder);
    const scope = 'me_0123456789abcdef';
    const at = '2024-01-01T00:00:00.000Z';
    const lines = Array.from({ length: 2_000 }, (_, order) => ({
      v: 1, pc: 'peer', at, docId: `document-${order}`, folder: 'room', rel: `file-${order}.pdf`, order,
    }));
    folder.write(`docs-peer-${scope}.jsonl`, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
    for (const line of lines) {
      const sealed = sealSave('journal', scope, line.docId, [line.order], Buffer.from(JSON.stringify(line)));
      fs.writeFileSync(path.join(shared, publishedName(sealed)), sealed.bytes);
    }
    let reads = 0;
    let bytes = 0;
    const baseline = documentJournal({
      shared: {
        ...folder,
        read: (name) => {
          reads++;
          const text = folder.read(name);
          bytes += Buffer.byteLength(text ?? '');
          return text;
        },
      },
      local: privateFolder, installId: 'local', clock: () => at,
    });
    const started = performance.now();
    const docs = baseline.read(scope).docs;
    console.info('existing document journal', { ms: performance.now() - started, reads, bytes });
    expect(docs.size).toBe(2_000);
    measured.report('document fixture setup');
    const result = new SharedFolderAdapter(measured, pending).poll();
    expect(new Set(result.records.map((entry) => entry.saveId))).toEqual(new Set(docs.keys()));
    expect(measured.report('sealed document boundary').reads).toBe(2_000);
  },
);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
