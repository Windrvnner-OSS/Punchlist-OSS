// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { inJobFiles } from '../../src/backend/issuedFiles';
import { openAiService } from '../../src/backend/openai';
import { StandInService } from '../../src/backend/service';
import { wantedSection, wantedWorkbook } from '../../src/backend/modelSourceLoading';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { memoryFolder } from '../adapters/memoryFolder';

const limit = vi.hoisted(() => ({ fileMB: 1 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get fileMB() { return limit.fileMB; } };
  return { ...actual, control: { ...actual.control, limits } };
});
afterEach(() => {
  limit.fileMB = 1;
});

const atLimit = 1_048_576;
const oversized = atLimit + 1;
const refusal = 'Document 1.pdf is 1048577 bytes, which exceeds the maximum allowed 1048576 bytes (limits.fileMB);'
  + ' it was not sent';

function document(size: number, number = 1) {
  const docId = `doc_${String(number).padStart(24, '0')}`;
  return {
    docId,
    name: `Document ${number}.pdf`,
    source: { from: { dealId: 'd1' }, docId },
    size,
    read: () => new Uint8Array(1),
    sent: vi.fn(),
  };
}

function storeFolder() {
  const folder = memoryFolder();
  return {
    ...folder,
    write(name: string, contents: string) {
      folder.files.set(name, contents);
    },
  };
}

function setup(storeLimit?: number) {
  const service = new StandInService();
  const keeper = new StoreKeeper(service, storeFolder(), storeLimit ? { limit: storeLimit, recheckMs: 0 } : undefined);
  return { service, keeper };
}

it('uploads a document exactly at the size limit', async () => {
  const { service, keeper } = setup();
  const doc = document(atLimit);
  expect(await keeper.ensure([doc])).toHaveProperty(doc.docId);
  expect(service.uploads).toBe(1);
  expect(doc.sent).toHaveBeenCalledExactlyOnceWith({ ok: true });
});

it('reports a one-byte excess without uploading or recording a send', async () => {
  const { service, keeper } = setup();
  const doc = document(oversized);
  const onFailure = vi.fn();
  expect(await keeper.ensure([doc], onFailure)).toEqual({});
  expect(onFailure).toHaveBeenCalledExactlyOnceWith(doc, expect.objectContaining({
    code: 'rejected',
    message: refusal,
  }));
  expect(service.uploads).toBe(0);
  expect(doc.sent).not.toHaveBeenCalled();
});

it('continues uploading other documents after a size refusal', async () => {
  const { service, keeper } = setup();
  const small = document(1, 2);
  const ids = await keeper.ensure([document(oversized), small], vi.fn());
  expect(Object.keys(ids)).toEqual([small.docId]);
  expect(service.uploads).toBe(1);
});

it('reads the limit again on the next run and uploads when the limit is raised', async () => {
  const { service, keeper } = setup();
  const doc = document(oversized);
  await expect(keeper.ensure([doc])).rejects.toThrow(refusal);
  limit.fileMB = 2;
  expect(await keeper.ensure([doc])).toHaveProperty(doc.docId);
  expect(service.uploads).toBe(1);
  expect(doc.sent).toHaveBeenCalledExactlyOnceWith({ ok: true });
});

it('refuses to restore a lost file above the current limit', () => inJobFiles(async () => {
  const { service, keeper } = setup();
  const doc = document(oversized);
  limit.fileMB = 2;
  const { [doc.docId]: lost } = await keeper.ensure([doc]);
  limit.fileMB = 1;
  service.files.delete(lost);
  keeper.reread = async () => doc;
  await expect(keeper.restore([lost])).rejects.toThrow(refusal);
  expect(service.uploads).toBe(1);
  expect(doc.sent).toHaveBeenCalledExactlyOnceWith({ ok: true });
}));

it('refuses an oversized file before preparing it for inline model input', async () => {
  const service = openAiService({
    route: 'azure',
    base: 'https://models.example/',
    key: 'test-key',
    models: { fast: 'fast', standard: 'standard', thorough: 'thorough' },
  });
  const keeper = new StoreKeeper(service, storeFolder());
  await expect(keeper.ensure([document(oversized)])).rejects.toThrow(refusal);
  expect(await service.list()).toEqual([]);
});

it('does not let a refused file take a cached copy out of a full store', async () => {
  const { service, keeper } = setup(1);
  const cached = document(1, 2);
  await keeper.ensure([cached]);
  const onFailure = vi.fn();
  expect(await keeper.ensure([document(oversized)], onFailure)).toEqual({});
  expect(onFailure).toHaveBeenCalledOnce();
  expect(service.removed).toEqual([]);
  expect(keeper.loaded()).toEqual([cached.docId]);
});

it('uploads the small file of a call whose other file is refused, in a store with room for one', async () => {
  const { service, keeper } = setup(1);
  const small = document(1, 2);
  const ids = await keeper.ensure([document(oversized), small], vi.fn());
  expect(Object.keys(ids)).toEqual([small.docId]);
  expect(service.uploads).toBe(1);
});

it('does not refuse a cut of a large file, which is sent as its own smaller file', () => {
  const big = { ...document(oversized), name: 'Big.pdf' };
  expect(wantedSection(big, { from: 1, to: 2 }).size).toBeUndefined();
  expect(wantedWorkbook(big, { text: 'cells', partial: true } as never).size).toBeUndefined();
});

it('keeps using a stored copy after the limit is lowered below its size', async () => {
  const { service, keeper } = setup();
  const doc = document(oversized);
  limit.fileMB = 2;
  const first = await keeper.ensure([doc]);
  limit.fileMB = 1;
  const onFailure = vi.fn();
  expect(await keeper.ensure([doc], onFailure)).toEqual(first);
  expect(onFailure).not.toHaveBeenCalled();
  expect(service.uploads).toBe(1);
});

it('refuses an oversized file whose peer copy turned out to be gone, rather than uploading it', async () => {
  const service = new StandInService();
  const keeper = new StoreKeeper(service, storeFolder(), { limit: 3, recheckMs: 0 });
  const doc = document(oversized);
  const theirs = await service.upload({ name: keeper['uploadName'](doc), bytes: new Uint8Array([1]) });
  await keeper.ensure([document(1, 2)]);
  keeper['recheckMs'] = 60_000;
  service.files.delete(theirs);
  service.ready = async () => { throw Object.assign(new Error('No such file.'), { status: 404 }); };
  const onFailure = vi.fn();
  expect(await keeper.ensure([doc], onFailure)).toEqual({});
  expect(onFailure).toHaveBeenCalledOnce();
  expect(service.uploads).toBe(2);
});
