// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { directWorkbookReader } from '../../src/backend/modelDocuments';
import { StandInService } from '../../src/backend/service';
import { fromStoreName, StoreKeeper } from '../../src/backend/storeKeeper';
import { memoryFolder } from '../adapters/memoryFolder';

const docId = 'doc_000000000000000000000001';
const name = 'Revenue__2026.xlsx';
const uploadName = `${name}.txt`;
const text = (value: string) => new TextEncoder().encode(value);
const whole = { docId, name, read: () => text('Whole workbook') };
const firstRange = { ...whole, variant: 'a'.repeat(64), uploadName, read: () => text('First range') };
const secondRange = { ...whole, variant: 'b'.repeat(64), uploadName, read: () => text('Second range') };
const thirdRange = { ...whole, variant: 'c'.repeat(64), uploadName, read: () => text('Third range') };
const other = { docId: 'doc_000000000000000000000002', name: 'Notes.txt', read: () => text('Other document') };

function setup(limit = 4) {
  const service = Object.assign(new StandInService(), { prepareWorkbook: directWorkbookReader() });
  const local = memoryFolder();
  const folder = { ...local, write: (key: string, value: string) => { local.files.set(key, value); } };
  let tick = 0;
  const clock = () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();
  return { service, keeper: new StoreKeeper(service, folder, { limit, clock, recheckMs: 0 }) };
}

describe('workbook variants in the model store', () => {
  it('uploads distinct ranges of the same workbook as separate files', async () => {
    const { service, keeper } = setup();
    const first = await keeper.ensure([firstRange]);
    const second = await keeper.ensure([secondRange]);

    expect(second[docId]).not.toBe(first[docId]);
    expect(service.uploads).toBe(2);
    expect([...service.files.entries()]).toEqual([
      [first[docId], { name: `${docId}~${firstRange.variant}__${uploadName}`, bytes: text('First range') }],
      [second[docId], { name: `${docId}~${secondRange.variant}__${uploadName}`, bytes: text('Second range') }],
    ]);
  });

  it('reuses the same range after another range was uploaded', async () => {
    const { service, keeper } = setup();
    const first = await keeper.ensure([firstRange]);
    await keeper.ensure([secondRange]);
    expect(service.uploads).toBe(2);

    expect(await keeper.ensure([firstRange])).toEqual(first);
    expect(service.uploads).toBe(2);
  });

  it('evicts the least recently used variant at the file limit', async () => {
    const { service, keeper } = setup(3);
    const workbook = await keeper.ensure([whole]);
    const first = await keeper.ensure([firstRange]);
    const second = await keeper.ensure([secondRange]);
    await keeper.ensure([firstRange]);
    await keeper.ensure([whole]);
    const third = await keeper.ensure([thirdRange]);

    expect(service.removed).toEqual([second[docId]]);
    expect([...service.files.keys()]).toEqual([workbook[docId], first[docId], third[docId]]);
  });

  it('removes all variants when their original workbook is gone', async () => {
    const { service, keeper } = setup();
    const workbook = await keeper.ensure([whole]);
    const first = await keeper.ensure([firstRange]);
    const second = await keeper.ensure([secondRange]);
    const unrelated = await keeper.ensure([other]);

    const removed = await keeper.trim((ids) => {
      expect(ids.sort()).toEqual([docId, other.docId]);
      return new Set([docId]);
    });

    expect(removed).toBe(3);
    expect(service.removed).toEqual([workbook[docId], first[docId], second[docId]]);
    expect([...service.files.keys()]).toEqual([unrelated[other.docId]]);
  });

  it('discovers old and whole-workbook files from another PC and keeps the smallest id per key', async () => {
    const { service, keeper } = setup();
    const oldName = `${docId}__${name}`;
    const workbookName = `${docId}~workbook__${uploadName}`;
    service.files.set('file_4', { name: oldName, bytes: text('Old duplicate') });
    service.files.set('file_1', { name: oldName, bytes: text('Old original') });
    service.files.set('file_2', { name: workbookName, bytes: text('Numbered original') });
    service.files.set('file_3', { name: workbookName, bytes: text('Numbered duplicate') });

    expect(await keeper.ensure([whole])).toEqual({ [docId]: 'file_2' });
    expect(service.uploads).toBe(0);
    expect(service.removed).toEqual(['file_4', 'file_3']);
    expect(await service.list()).toEqual([
      { id: 'file_1', name: oldName },
      { id: 'file_2', name: workbookName },
    ]);
    expect(keeper.loaded()).toEqual([docId]);
  });

  it.each(['', '~workbook', `~${'a'.repeat(64)}`])('recovers the document id and name from %j', (suffix) => {
    expect(fromStoreName(`${docId}${suffix}__${name}`)).toEqual({ docId, name });
  });
});
