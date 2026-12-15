// @vitest-environment node
import { expectOk } from '../expectOk';
import path from 'node:path';
import fs from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { gate } from '../fixtures/gate';
import { ingestMeaning, windowsFromUnits } from '../../src/backend/meaningIngest';
import { openMeaningFile } from '../../src/backend/meaningFile';
import type { MeaningSearch } from '../../src/backend/meaningSearch';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { rememberDeal } from '../../src/backend/searchMemo';
import * as clock from '../../src/backend/sleep';
import { openSheet } from '../../src/backend/sheetRead';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import { EYR, FA, idOf, indexAll, pc, put, standInConverter, tmp, val } from './docsKit';

const overrides = vi.hoisted(() => ({
  searchMemoMax: 50,
  searchMemoKept: 25,
  trackedChangesKept: 1,
  convertedWorkbooksKept: 2,
  meaningCacheBytes: 1,
  meaningCacheDocumentBytes: 8 * 1024 * 1024,
}));
const waits = vi.hoisted(() => [1]);

vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  return {
    ...actual,
    control: {
      ...actual.control,
      limits: {
        ...actual.control.limits,
        get meaningCacheBytes() { return overrides.meaningCacheBytes; },
        get meaningCacheDocumentBytes() { return overrides.meaningCacheDocumentBytes; },
        meaningIngestBatch: 2,
        get convertedWorkbooksKept() { return overrides.convertedWorkbooksKept; },
        get searchMemoMax() { return overrides.searchMemoMax; },
        get searchMemoKept() { return overrides.searchMemoKept; },
        get trackedChangesKept() { return overrides.trackedChangesKept; },
      },
      timings: { ...actual.control.timings, busyFileWaits: waits, busyFileRest: 40 },
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(overrides, {
    searchMemoMax: 50, searchMemoKept: 25, trackedChangesKept: 1, convertedWorkbooksKept: 2,
    meaningCacheBytes: 1, meaningCacheDocumentBytes: 8 * 1024 * 1024,
  });
  vi.useRealTimers();
});

it('resumes full budget when busy-file rest expires, even during an attempt', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const directory = tmp();
  const folder = nodeFolder(directory);
  const heldPath = path.join(directory, 'held');
  const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
  folder.write('held', 'source');
  const realRead = fs.readFileSync.bind(fs);
  const busy = Object.assign(new Error('file held open'), { code: 'EBUSY' });
  let crossesExpiry = false;
  const read = vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) => {
    if (file === heldPath) {
      if (crossesExpiry) vi.setSystemTime(Date.now() + 1);
      throw busy;
    }
    return realRead(file, options);
  });
  expect(() => folder.read('held')).toThrow(busy);
  expect(read).toHaveBeenCalledTimes(2);
  vi.setSystemTime(Date.now() + 39);
  crossesExpiry = true;
  expect(() => folder.read('held')).toThrow(busy);
  expect(read).toHaveBeenCalledTimes(3);
  crossesExpiry = false;
  expect(() => folder.read('held')).toThrow(busy);
  expect(read).toHaveBeenCalledTimes(5);
  expect(wait.mock.calls.map(([, , , delay]) => delay)).toEqual([1, 1]);
});

it.each([
  { total: 1, document: 8 * 1024 * 1024, warm: [] },
  { total: 384 * 1024 * 1024, document: 1, warm: [] },
  { total: 8, document: 8 * 1024 * 1024, warm: ['credit'] },
  { total: 384 * 1024 * 1024, document: 8 * 1024 * 1024, warm: ['credit', 'lease'] },
])('preserves ordered vectors with $total total and $document per document', async ({ total, document, warm }) => {
  Object.assign(overrides, { meaningCacheBytes: total, meaningCacheDocumentBytes: document });
  const storage = await openMeaningFile(path.join(tmp(), 'vectors.bin'), 2);
  for (const [id, vectors] of [['credit', Float32Array.of(1, 0)], ['lease', Float32Array.of(0, 1)]] as const) {
    const writer = storage.begin(id);
    try {
      writer.append(vectors);
      writer.commit();
    } finally {
      writer.cancel();
    }
  }
  const ids = new Set(['credit', 'lease']);
  const first = [...storage.rows(ids)];
  const second = [...storage.rows(ids)];
  expect(second).toEqual([
    { docId: 'credit', vectors: Float32Array.of(1, 0) },
    { docId: 'lease', vectors: Float32Array.of(0, 1) },
  ]);
  expect(second.filter(({ vectors }, index) => vectors === first[index].vectors).map(({ docId }) => docId))
    .toEqual(warm);
});

it('sends all windows across configured acknowledgments', async () => {
  const batches: (readonly string[])[] = [];
  const first = gate<void>();
  const acknowledged = gate<void>();
  const unused = async (): Promise<never> => {
    throw new Error('Unexpected meaning search operation');
  };
  const search: MeaningSearch = {
    needs: async () => true,
    missing: async (_deal: string, docIds: readonly string[]) => [...docIds],
    adopt: async () => [],
    put: async (_dealId, _docId, windows) => {
      for await (const batch of windows) {
        batches.push(batch);
        if (batches.length === 1) {
          first.resolve();
          await acknowledged.promise;
        }
      }
    },
    cover: unused,
    rank: unused,
    scoreCandidatePairs: unused,
    endPass: async () => undefined,
    endIngestion: unused,
    close: unused,
  };
  const inputs = ['Credit agreement', 'Lease schedule', 'Board minutes', 'Insurance binder', 'Site permits'];
  const ingest = ingestMeaning(search, 'deal', 'doc', windowsFromUnits(inputs), 1);
  try {
    await first.promise;
    expect(batches).toEqual([inputs.slice(0, 2)]);
  } finally {
    acknowledged.resolve();
  }
  expect(await ingest).toBe(true);
  expect(batches.map((batch) => batch.length)).toEqual([2, 2, 1]);
  expect(batches.flat()).toEqual(inputs);
});

it.each([
  { reader: 'import', kept: 1 },
  { reader: 'preview', kept: 1 },
  { reader: 'import', kept: 2 },
  { reader: 'preview', kept: 2 },
])('reconverts after workbook cache eviction in $reader with $kept kept', async ({ reader, kept }) => {
  overrides.convertedWorkbooksKept = kept;
  const sheets = vi.fn(async () => [{ name: 'Sheet', grid: [['Covenant'], ['Credit agreement']] }]);
  const convert = Object.assign(standInConverter().convert, { sheets });
  const codec = libreOfficeSheets(convert);
  const workbook = (year: number) => fs.readFileSync(path.join(__dirname, `../fixtures/excel-${year}.xlsx`));
  const read = async (bytes: Uint8Array) => reader === 'import'
    ? val(await codec.read(bytes, 'Terms.xlsx'))
    : val(await openSheet(bytes, 'Terms.xlsx', {}, convert));
  const credit = workbook(1900);
  const lease = workbook(1904);
  const [first, overlapping] = await Promise.all([read(credit), read(credit)]);
  expect(overlapping).toEqual(first);
  const passes = reader === 'import' ? 2 : 1;
  expect(sheets).toHaveBeenCalledTimes(passes);
  await read(lease);
  expect(await read(credit)).toEqual(first);
  expect(sheets).toHaveBeenCalledTimes((kept === 1 ? 3 : 2) * passes);
});

it.each([
  { max: 26, kept: 25 },
  { max: 50, kept: 24 },
])('keeps $kept search memos only after exceeding $max', ({ max, kept }) => {
  Object.assign(overrides, { searchMemoMax: max, searchMemoKept: kept });
  const deals = new Map<string, string>();
  const evidence = 'Credit agreement, section 5';
  for (let index = 0; index < max; index++) rememberDeal(deals, String(index), evidence);
  expect(deals.size).toBe(max);
  rememberDeal(deals, String(max), evidence);
  expect([...deals.keys()]).toEqual(Array.from({ length: kept }, (_, index) => String(max - kept + 1 + index)));
  expect(deals.has('0')).toBe(false);
  expect(rememberDeal(deals, '0', evidence)).toBe(evidence);
});

it.each([0, 1])('relists tracked changes with a cache capacity of %i', async (kept) => {
  overrides.trackedChangesKept = kept;
  const root = tmp();
  const room = path.join(root, 'vdr');
  const first = 'Credit agreement';
  const second = 'Lease schedule';
  put(room, 'Credit.docx', first);
  put(room, 'Lease.docx', second);
  const inserted = (text: string) => ({ kind: 'insert' as const, text, by: 'Author', at: '2026-01-01T12:00:00' });
  const passages = [
    { before: 'Rate', after: 'Fixed rate', changes: [inserted('Fixed ')] },
    { before: 'Maturity', after: 'Final maturity', changes: [inserted('Final ')] },
  ];
  const list = vi.fn(async () => ({ tracked: 2, passages, complete: true }));
  const convert = Object.assign(standInConverter().convert, { changes: list });
  const office = pc(root, 'office', undefined, { convert });
  await indexAll(office, room);
  const { docs } = office;
  const initial = val(await docs.changes('d1', idOf(first)));
  expect(initial.passages).toEqual(passages);
  expect(val(await docs.changes('d1', idOf(first)))).toEqual(initial);
  expect(list).toHaveBeenCalledTimes(kept === 0 ? 2 : 1);
  val(await docs.changes('d1', idOf(second)));
  expect(val(await docs.changes('d1', idOf(first)))).toEqual(initial);
  expect(list).toHaveBeenCalledTimes(kept === 0 ? 4 : 3);
});

async function busyAttachments() {
  const root = tmp();
  const { docs } = pc(root, 'office', undefined, { folders: [] });
  const attach = async (doc: string, bytes: Uint8Array) => {
    const { docId } = val(await docs.attach('d1', { name: doc, bytes }));
    const at = path.join(root, 'shared', 'attachments', 'd1', 'office', `${docId}.pdf`);
    return { at, page: () => docs.page('d1', { docId, doc }, '') };
  };
  const credit = await attach('Credit.pdf', FA);
  const lease = await attach('Lease.pdf', EYR);
  return { credit, lease };
}

it('does not rest a busy hash after an empty retry schedule', async () => {
  const { credit, lease } = await busyAttachments();
  const realStat = fs.statSync.bind(fs);
  const busy = Object.assign(new Error('file held open'), { code: 'EBUSY' });
  let attempts = 0;
  let leaseTries = 0;
  let creditHeld = true;
  vi.spyOn(fs, 'statSync').mockImplementation((at, options) => {
    if (at === credit.at && creditHeld) {
      attempts++;
      throw busy;
    }
    if (at === lease.at && ++leaseTries <= 2) throw busy;
    return realStat(at, options);
  });
  const delays = vi.spyOn(clock, 'sleep').mockResolvedValue(undefined);
  vi.useFakeTimers({ toFake: ['Date'] });
  const schedule = waits.splice(0);
  try {
    expect((await credit.page()).ok).toBe(false);
    expect(attempts).toBe(1);
    expect(delays).not.toHaveBeenCalled();
    waits.push(7, 3);
    expect((await credit.page()).ok).toBe(false);
    expect(attempts).toBe(4);
    expect(delays.mock.calls).toEqual([[7], [3]]);
    vi.setSystemTime(Date.now() + 39);
    expect((await credit.page()).ok).toBe(false);
    expect(attempts).toBe(5);
    expectOk(await lease.page());
    expect(delays.mock.calls).toEqual([[7], [3], [7], [3]]);
    vi.setSystemTime(Date.now() + 1);
    expect((await credit.page()).ok).toBe(false);
    expect(attempts).toBe(8);
    expect(delays.mock.calls).toEqual([[7], [3], [7], [3], [7], [3]]);
    creditHeld = false;
    expectOk(await credit.page());
    expect(delays).toHaveBeenCalledTimes(6);
  } finally {
    waits.splice(0, waits.length, ...schedule);
  }
});

it.each(['folder', 'vector'])('uses busy-file waits in supplied order for %s reads', async (reader) => {
  const dir = tmp();
  const file = path.join(dir, 'vectors.bin');
  const storage = await openMeaningFile(file, 2);
  const writer = storage.begin('credit');
  try {
    writer.append(Float32Array.of(1, 0));
    writer.commit();
  } finally {
    writer.cancel();
  }
  const folder = nodeFolder(dir, waits);
  const busy = Object.assign(new Error('Held open'), { code: 'EBUSY' });
  const denied = Object.assign(new Error('No such file'), { code: 'EIO' });
  const read = reader === 'folder' ? () => folder.read('vectors.bin') : () => [...storage.rows(new Set(['credit']))];
  const input = reader === 'folder' ? vi.spyOn(fs, 'readFileSync') : vi.spyOn(fs, 'openSync');
  const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
  const schedule = waits.splice(0, waits.length, 7, 3);
  try {
    input.mockImplementationOnce(() => { throw busy; }).mockImplementationOnce(() => { throw busy; });
    expect(read()).toBeDefined();
    expect(input).toHaveBeenCalledTimes(3);
    expect(wait.mock.calls.map(([, , , delay]) => delay)).toEqual([7, 3]);
    storage.releaseRows();
    input.mockClear().mockImplementationOnce(() => { throw denied; });
    wait.mockClear();
    expect(read).toThrow(denied);
    expect(input).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
    waits.length = 0;
    input.mockClear().mockImplementationOnce(() => { throw busy; });
    expect(read).toThrow(busy);
    expect(input).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  } finally {
    waits.splice(0, waits.length, ...schedule);
  }
});
