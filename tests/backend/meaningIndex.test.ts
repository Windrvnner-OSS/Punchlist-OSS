import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { meaningWindows } from '../../src/backend/meaningChunks';
import { openMeaningIndex } from '../../src/backend/meaningIndex';
import { meaningModelSpec } from '../../src/backend/meaningModels';
import type { MeaningEncoder, MeaningSearch } from '../../src/backend/meaningSearch';
import type { MeaningModel } from '../../src/domain/meaningSearch';
import { deferred } from '../fixtures/deferred';
import { buildEnglishRoom } from './searchRelevance/englishRoom';

let localPath: string;
const opened: MeaningSearch[] = [];
const dealId = 'acquisition';
const ids = ['credit-agreement', 'disclosure-schedule'];

beforeEach(() => {
  localPath = fs.mkdtempSync(path.join(os.tmpdir(), 'meaning-index-'));
});
afterEach(async () => {
  for (const index of opened.splice(0)) await index.close();
  fs.rmSync(localPath, { recursive: true, force: true });
});

function unit(model: MeaningModel) {
  const vector = new Float32Array(meaningModelSpec(model).dimensions);
  vector[0] = 1;
  return vector;
}

function fakeEncoder() {
  return {
    encode: vi.fn(async (model: MeaningModel, _kind: 'query' | 'passage', _texts: readonly string[]) => unit(model)),
    dispose: vi.fn(async () => {}),
  };
}

function start(model: MeaningModel = 'medium', encoder: MeaningEncoder = fakeEncoder(), idleMs = 60_000) {
  const index = openMeaningIndex({ localPath, model, encoder, idleMs, retry: { waitMs: 0 } });
  opened.push(index);
  return index;
}

async function* passages() {
  yield ['Borrowings mature five years from closing.'];
}

async function fill(index: MeaningSearch) {
  for (const docId of ids) await index.put(dealId, docId, passages());
  await index.cover(dealId, { docIds: ids, completeListing: true });
}

it('serves partial requested-model coverage on the first build', async () => {
  const index = start();
  await index.put(dealId, ids[0], passages());
  expect(await index.rank(dealId, 'Loan maturity', ids)).toEqual({
    result: { ok: true, value: new Map([[ids[0], 1]]) },
    status: { serving: 'medium', indexed: 1, total: 2, unembedded: 1 },
  });
});

it('selects the published model after restart', async () => {
  const original = start();
  await fill(original);
  await original.close();
  const candidate = start('small');
  expect(await candidate.rank(dealId, 'Loan maturity', ids)).toMatchObject({
    status: { serving: 'medium', indexed: 0, total: 2, unembedded: 0 },
  });
});

it('pins the serving model and rows across publication during a query', async () => {
  const original = start();
  await fill(original);
  await original.close();
  const encoder = fakeEncoder();
  const candidate = start('small', encoder);
  for (const docId of ids) await candidate.put(dealId, docId, passages());
  const entered = deferred<MeaningModel>();
  const resume = deferred<void>();
  encoder.encode.mockImplementationOnce(async (model) => {
    entered.resolve(model);
    await resume.promise;
    return unit(model);
  });
  const pending = candidate.rank(dealId, 'Loan maturity', ids);
  expect(await entered.promise).toBe('medium');
  await candidate.cover(dealId, { docIds: ids, completeListing: true });
  const oldFile = path.join(localPath, `meaning1-medium-${dealId}.bin`);
  expect(fs.existsSync(oldFile)).toBe(true);
  resume.resolve();
  expect(await pending).toEqual({
    result: { ok: true, value: new Map(ids.map((id) => [id, 1])) },
    status: { serving: 'medium', indexed: 2, total: 2, unembedded: 0 },
  });
  expect(fs.existsSync(oldFile)).toBe(false);
  expect((await candidate.rank(dealId, 'Loan maturity', ids)).status?.serving).toBe('small');
});

it('resumes replacement, ignores incomplete listings and requires changed content', async () => {
  const medium = start();
  await fill(medium);
  await medium.close();

  const partial = start('small');
  await partial.put(dealId, ids[0], passages());
  await partial.cover(dealId, { docIds: ids, completeListing: true });
  await partial.close();

  const encoder = fakeEncoder();
  const resumed = start('small', encoder);
  expect(await resumed.needs(dealId, ids[0])).toBe(false);
  expect(await resumed.needs(dealId, ids[1])).toBe(true);
  expect((await resumed.rank(dealId, 'Loan maturity', ids)).status).toEqual({
    serving: 'medium', indexed: 1, total: 2, unembedded: 0,
  });
  await resumed.put(dealId, ids[1], passages());
  await resumed.cover(dealId, { docIds: ids, completeListing: false });
  expect((await resumed.rank(dealId, 'Loan maturity', ids)).status?.serving).toBe('medium');

  const replacement = 'amended-credit-agreement';
  const current = [replacement, ids[1]];
  await resumed.cover(dealId, { docIds: current, completeListing: true });
  expect(await resumed.rank(dealId, 'Loan maturity', current)).toEqual({
    result: { ok: true, value: new Map([[ids[1], 1]]) },
    status: { serving: 'medium', indexed: 1, total: 2, unembedded: 1 },
  });
  await resumed.put(dealId, replacement, passages());
  await resumed.cover(dealId, { docIds: current, completeListing: true });
  expect((await resumed.rank(dealId, 'Loan maturity', current)).status?.serving).toBe('small');
  expect(encoder.encode).toHaveBeenLastCalledWith('small', 'query', ['Loan maturity']);
  expect(fs.existsSync(path.join(localPath, `meaning1-medium-${dealId}.bin`))).toBe(false);
  expect(await resumed.needs(dealId, replacement)).toBe(false);
  expect(await resumed.needs(dealId, ids[1])).toBe(false);
});

it('reopens a published generation and resumes interrupted retirement', async () => {
  const medium = start();
  await fill(medium);
  await medium.close();
  const oldFile = path.join(localPath, `meaning1-medium-${dealId}.bin`);
  const oldBytes = fs.readFileSync(oldFile);

  const small = start('small');
  await fill(small);
  await small.close();
  // Disk state after interruption between publishing the manifest and removing the old file.
  fs.writeFileSync(oldFile, oldBytes);
  fs.writeFileSync(path.join(localPath, `meaning-manifest-${dealId}.json`),
    JSON.stringify({ version: 1, model: 'small', superseded: 'medium' }));
  const switchBack = start();
  expect(await switchBack.needs(dealId, ids[0])).toBe(true);
  expect(fs.existsSync(oldFile)).toBe(false);
  expect((await switchBack.rank(dealId, 'Loan maturity', ids)).status?.serving).toBe('small');
  await fill(switchBack);
  expect((await switchBack.rank(dealId, 'Loan maturity', ids)).status?.serving).toBe('medium');
});

it('retries failed and empty query encodes and returns a typed failure with pinned counts on exhaustion', async () => {
  const encoder = fakeEncoder();
  const index = start('medium', encoder);
  await fill(index);
  encoder.encode.mockClear();
  encoder.encode.mockRejectedValueOnce(new Error('Temporarily unavailable'));
  encoder.encode.mockResolvedValueOnce(new Float32Array());
  expect((await index.rank(dealId, 'Loan maturity', ids)).result.ok).toBe(true);
  expect(encoder.encode).toHaveBeenCalledTimes(3);

  encoder.encode.mockClear();
  encoder.encode.mockRejectedValue(new Error('Encoder unavailable'));
  expect(await index.rank(dealId, 'Loan maturity', ids)).toEqual({
    result: { ok: false, error: { kind: 'failed', message: 'Encoder unavailable' } },
    status: { serving: 'medium', indexed: 2, total: 2, unembedded: 0 },
  });
  expect(encoder.encode).toHaveBeenCalledTimes(3);
});

it('keeps the failed batch during retries and discards partial and canceled documents', async () => {
  const encoder = fakeEncoder();
  const index = start('medium', encoder);
  const failedBatch = ['The facility has a mandatory prepayment provision.'];
  async function* twoBatches() {
    yield* passages();
    yield failedBatch;
  }
  encoder.encode.mockImplementation(async (model, _kind, texts) => {
    if (texts === failedBatch) throw new Error('Encoder unavailable');
    return unit(model);
  });
  await expect(index.put(dealId, ids[0], twoBatches())).rejects.toThrow('Encoder unavailable');
  expect(encoder.encode.mock.calls.slice(1).map(([, , texts]) => texts)).toEqual(Array(3).fill(failedBatch));
  expect(await index.needs(dealId, ids[0])).toBe(true);
  await index.put(dealId, ids[0], passages());
  expect(await index.needs(dealId, ids[0])).toBe(false);

  async function* canceled() {
    yield* passages();
    throw new Error('Folder closed');
  }
  await expect(index.put(dealId, ids[1], canceled())).rejects.toThrow('Folder closed');
  expect(await index.needs(dealId, ids[1])).toBe(true);
});

it('disposes at ingestion end, idle and close and recreates the session on demand', async () => {
  const encoder = fakeEncoder();
  let loaded = false;
  let creations = 0;
  encoder.encode.mockImplementation(async (model) => {
    if (!loaded) creations++;
    loaded = true;
    return unit(model);
  });
  encoder.dispose.mockImplementation(async () => {
    loaded = false;
  });
  const index = start('medium', encoder, 10);
  await fill(index);
  await index.endIngestion();
  expect(encoder.dispose).toHaveBeenCalledTimes(1);
  await index.rank(dealId, 'Loan maturity', ids);
  await vi.waitFor(() => expect(encoder.dispose).toHaveBeenCalledTimes(2));
  await index.rank(dealId, 'Loan maturity', ids);
  await index.close();
  expect(encoder.dispose).toHaveBeenCalledTimes(3);
  expect(creations).toBe(3);
});

it('counts zero text as indexed and has no serving model before the first frame', async () => {
  const index = start();
  expect((await index.rank(dealId, 'Loan maturity', ids)).status).toEqual({
    serving: null, indexed: 0, total: 2, unembedded: 2,
  });
  async function* noText() {}
  await index.put(dealId, ids[0], noText());
  expect(await index.rank(dealId, 'Loan maturity', ids)).toEqual({
    result: { ok: true, value: new Map() },
    status: { serving: 'medium', indexed: 1, total: 2, unembedded: 2 },
  });
});

it('compacts stale vectors only when the current listing is complete', async () => {
  const index = start();
  await fill(index);
  const file = path.join(localPath, `meaning1-medium-${dealId}.bin`);
  const initialSize = fs.statSync(file).size;
  const current = [ids[1]];
  await index.cover(dealId, { docIds: current, completeListing: false });
  expect(fs.statSync(file).size).toBe(initialSize);
  await index.cover(dealId, { docIds: current, completeListing: true });
  expect(fs.statSync(file).size).toBeLessThan(initialSize);
  expect(await index.rank(dealId, 'Loan maturity', current)).toMatchObject({
    result: { ok: true, value: new Map([[ids[1], 1]]) },
    status: { serving: 'medium', indexed: 1, total: 1, unembedded: 0 },
  });
});

it('serves the published generation while an old file cannot be deleted', async () => {
  const medium = start();
  await fill(medium);
  await medium.close();
  const remove = fs.rmSync.bind(fs);
  const oldFile = path.join(localPath, `meaning1-medium-${dealId}.bin`);
  const held = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
    if (file === oldFile) throw new Error('File held by another process');
    remove(file, options);
  });
  const small = start('small');
  await fill(small);
  expect((await small.rank(dealId, 'Loan maturity', ids)).status?.serving).toBe('small');
  await small.close();
  const switchBack = start();
  expect(await switchBack.needs(dealId, ids[0])).toBe(true);
  expect((await switchBack.rank(dealId, 'Loan maturity', ids)).status).toEqual({
    serving: 'small', indexed: 0, total: 2, unembedded: 0,
  });
  await expect(switchBack.put(dealId, ids[0], passages())).rejects.toThrow('retirement');
  held.mockRestore();
  await switchBack.put(dealId, ids[0], passages());
  expect(await switchBack.needs(dealId, ids[0])).toBe(false);
});

it('returns the inventory counts when a pinned vector file cannot be loaded', async () => {
  const index = start();
  await fill(index);
  const read = fs.readSync.bind(fs);
  const fault = vi.spyOn(fs, 'readSync').mockImplementation((...args: Parameters<typeof fs.readSync>) => {
    if (typeof args[1] === 'object' && 'byteLength' in args[1] && args[1].byteLength === 3072) {
      throw new Error('Vector file could not be read');
    }
    return read(...args);
  });
  try {
    expect(await index.rank(dealId, 'Loan maturity', ids)).toEqual({
      result: { ok: false, error: { kind: 'failed', message: 'Vector file could not be read' } },
      status: { serving: 'medium', indexed: 2, total: 2, unembedded: 0 },
    });
  } finally {
    fault.mockRestore();
  }
  expect((await index.rank(dealId, 'Loan maturity', ids)).result.ok).toBe(true);
});

it('rejects nonfinite or nonunit rows before anything can be committed', async () => {
  const encoder = fakeEncoder();
  const index = start('medium', encoder);
  const nonfinite = unit('medium');
  nonfinite[10] = Number.NaN;
  const nonunit = unit('medium');
  nonunit[10] = 1;
  encoder.encode.mockResolvedValueOnce(nonfinite).mockResolvedValue(nonunit);
  await expect(index.put(dealId, ids[0], passages())).rejects.toThrow('invalid vectors');
  expect(await index.needs(dealId, ids[0])).toBe(true);
});

it('keeps the last page searchable through storage and a reopened index at deal scale', async () => {
  const { docs } = buildEnglishRoom(1);
  const docIds = docs.map((doc) => doc.id);
  const target = docs[docs.length - 1];
  const evidence = 'The revolver terminates on the first business day after the fifth anniversary.';
  target.pages[target.pages.length - 1] += `\n${evidence}`;
  const encoder = fakeEncoder();
  let consumed = 0;
  encoder.encode.mockImplementation(async (model, kind, texts) => {
    const vector = unit(model);
    if (kind === 'passage') {
      consumed += texts.length;
      vector[0] = texts.at(-1)?.endsWith(evidence) ? 1 : -1;
    }
    return vector;
  });
  const index = start('small', encoder);
  for (const doc of docs) {
    async function* windows() {
      yield doc.pages.flatMap((page) => [...meaningWindows(page.split('\n'))]);
    }
    await index.put(dealId, doc.id, windows());
  }
  await index.cover(dealId, { docIds, completeListing: true });
  await index.close();

  expect(docIds).toHaveLength(1_000);
  expect(docs.reduce((count, doc) => count + doc.pages.length, 0)).toBeGreaterThan(14_000);
  expect(consumed).toBeGreaterThan(14_000);
  const reopened = start('small');
  const { result, status } = await reopened.rank(dealId, 'When does the revolver end?', docIds);
  expect(status).toEqual({ serving: 'small', indexed: 1_000, total: 1_000, unembedded: 0 });
  expect(result).toEqual({ ok: true, value: new Map(docIds.map((id) => [id, id === target.id ? 1 : -1])) });
});

it('waits for inference during close and leaves the interrupted document missing', async () => {
  const encoder = fakeEncoder();
  const index = start('medium', encoder);
  const entered = deferred<void>();
  const release = deferred<void>();
  encoder.encode.mockImplementationOnce(async (model) => {
    entered.resolve();
    await release.promise;
    return unit(model);
  });
  const pending = index.put(dealId, ids[0], passages());
  const discarded = expect(pending).rejects.toThrow('Meaning search is closed');
  await entered.promise;
  const close = index.close();
  expect(encoder.dispose).not.toHaveBeenCalled();
  release.resolve();
  await discarded;
  await close;
  expect(encoder.dispose).toHaveBeenCalledOnce();
  await expect(index.cover(dealId, { docIds: [], completeListing: true })).rejects.toThrow('closed');
  await expect(index.needs(dealId, ids[0])).rejects.toThrow('closed');
  expect(await start().needs(dealId, ids[0])).toBe(true);
});
