// @vitest-environment node
import path from 'node:path';
import fs from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { ingestMeaning, windowsFromUnits } from '../../src/backend/meaningIngest';
import { openMeaningFile } from '../../src/backend/meaningFile';
import type { MeaningSearch } from '../../src/backend/meaningSearch';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { rememberDeal } from '../../src/backend/searchMemo';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import { idOf, indexAll, pc, put, standInConverter, tmp, val } from './docsKit';

vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  return {
    ...actual,
    control: {
      ...actual.control,
      limits: {
        ...actual.control.limits,
        meaningCacheBytes: 1,
        meaningIngestBatch: 2,
        convertedWorkbooksKept: 1,
        searchMemoMax: 2,
        searchMemoKept: 1,
        trackedChangesKept: 1,
      },
      timings: { ...actual.control.timings, busyFileWaits: [1], busyFileRest: 20 },
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('retries a busy file once and uses the full retry budget again after the configured rest', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const directory = tmp();
  const folder = nodeFolder(directory);
  const heldPath = path.join(directory, 'held');
  const wait = vi.spyOn(Atomics, 'wait');
  folder.write('held', 'source');
  const realRead = fs.readFileSync.bind(fs);
  const busy = Object.assign(new Error('file held open'), { code: 'EBUSY' });
  const read = vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) => {
    if (file === heldPath) throw busy;
    return realRead(file, options);
  });
  expect(() => folder.read('held')).toThrow(busy);
  expect(read).toHaveBeenCalledTimes(2);
  vi.setSystemTime(Date.now() + 19);
  expect(() => folder.read('held')).toThrow(busy);
  expect(read).toHaveBeenCalledTimes(3);
  vi.setSystemTime(Date.now() + 1);
  expect(() => folder.read('held')).toThrow(busy);
  expect(read).toHaveBeenCalledTimes(5);
  expect(wait.mock.calls.map(([, , , delay]) => delay)).toEqual([1, 1]);
});

it('streams rows again when their bytes exceed the configured vector cache budget', async () => {
  const storage = await openMeaningFile(path.join(tmp(), 'vectors.bin'), 2);
  const writer = storage.begin('document');
  try {
    writer.append(Float32Array.of(1, 0));
    writer.commit();
  } finally {
    writer.cancel();
  }
  const ids = new Set(['document']);
  const first = [...storage.rows(ids)][0].vectors;
  const second = [...storage.rows(ids)][0].vectors;
  expect(second).toEqual(Float32Array.of(1, 0));
  expect(second).not.toBe(first);
});

it('sends each window in configured groups, including the remainder', async () => {
  const batches: (readonly string[])[] = [];
  const unused = async (): Promise<never> => {
    throw new Error('Unexpected meaning search operation');
  };
  const search: MeaningSearch = {
    needs: async () => true,
    put: async (_dealId, _docId, windows) => {
      for await (const batch of windows) batches.push(batch);
    },
    cover: unused,
    rank: unused,
    endIngestion: unused,
    close: unused,
  };
  expect(await ingestMeaning(search, 'deal', 'doc', windowsFromUnits([
    'Credit agreement', 'Lease schedule', 'Board minutes',
  ]))).toBe(true);
  expect(batches).toEqual([['Credit agreement', 'Lease schedule'], ['Board minutes']]);
});

it('reconverts the older workbook when only one conversion is kept', async () => {
  let sheetReads = 0;
  const convert = Object.assign(standInConverter().convert, {
    sheets: async () => [{ name: 'Terms', grid: [['Covenant'], [String(++sheetReads)]] }],
  });
  const codec = libreOfficeSheets(convert);
  const read = async (content: string) => val(await codec.read(Buffer.from(`PK${content}`), 'Terms.xlsx'));
  const first = await read('Credit');
  await read('Lease');
  expect(await read('Credit')).not.toEqual(first);
  expect(sheetReads).toBe(6);
});

it('trims search memos to the configured retained count at the configured threshold', () => {
  const deals = new Map<string, number>();
  rememberDeal(deals, 'credit', 1);
  rememberDeal(deals, 'lease', 2);
  expect([...deals.keys()]).toEqual(['credit', 'lease']);
  rememberDeal(deals, 'minutes', 3);
  expect([...deals.keys()]).toEqual(['minutes']);
});

it('relists tracked changes when the configured cache evicts the previous listing', async () => {
  const root = tmp();
  const room = path.join(root, 'vdr');
  const first = 'Credit agreement';
  const second = 'Lease schedule';
  put(room, 'Credit.docx', first);
  put(room, 'Lease.docx', second);
  const list = vi.fn(async () => ({ tracked: 0, passages: [], complete: true }));
  const convert = Object.assign(standInConverter().convert, { changes: list });
  const office = pc(root, 'office', undefined, { convert });
  await indexAll(office, room);
  const { docs } = office;
  const initial = val(await docs.changes('d1', idOf(first)));
  val(await docs.changes('d1', idOf(second)));
  expect(val(await docs.changes('d1', idOf(first)))).toEqual(initial);
  expect(list).toHaveBeenCalledTimes(3);
});
