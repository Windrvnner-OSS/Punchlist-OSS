import fs from 'node:fs';
import { processDeadlines } from '../setup/processDeadlines';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { expect, it, vi } from 'vitest';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { meaningSession, type MeaningEncoder } from '../../src/backend/meaningSearch';
import { dealId, fakeEncoder, fill, ids, localPath, passages, start } from './meaningIndexKit';
import { processTimeout } from '../deadlines';

it('recovers a complete generation when its manifest is corrupt', async () => {
  const original = start();
  await fill(original);
  await original.close();
  fs.writeFileSync(path.join(localPath, `meaning-manifest-${dealId}.json`), 'garbage');
  const replacement = start('small');
  expect((await replacement.rank(dealId, 'Loan maturity', ids)).status?.serving).toBe('medium');
}, processTimeout);

it('publishes a replacement with unreadable documents still pending', async () => {
  const original = start();
  await fill(original);
  await original.close();
  const replacement = start('small');
  await replacement.put(dealId, ids[0], passages());
  const coverage = { docIds: ids, unreadableIds: [ids[1]], completeListing: true };
  await replacement.cover(dealId, coverage, 1);
  expect((await replacement.rank(dealId, 'Loan maturity', ids)).status).toEqual({
    serving: 'small', indexed: 1, total: 2, unembedded: 1,
  });
  expect(await replacement.needs(dealId, ids[1], 1)).toBe(true);
});

it('retires a partial alternate index after the requested model finishes', async () => {
  const small = start('small');
  await small.put(dealId, ids[0], passages());
  await small.close();
  await fill(start());
  expect(fs.existsSync(path.join(localPath, `meaning1-small-${dealId}.bin`))).toBe(false);
});

it('stops requesting extraction after the requested model is found missing', async () => {
  const encoder = fakeEncoder();
  const index = start('small', encoder);
  encoder.encode.mockRejectedValue(Object.assign(new Error('Missing weights'), { code: 'missingModel' }));
  await expect(index.put(dealId, ids[0], passages())).rejects.toThrow('Missing weights');
  await index.endIngestion();
  expect(await index.needs(dealId, ids[1], 1)).toBe(false);
  expect((await index.rank(dealId, 'Loan maturity', ids)).result).toMatchObject({
    ok: false, error: { message: 'Missing weights' },
  });
});

// Unreachable buffers awaiting collection are not retained memory: collect before each sample.
v8.setFlagsFromString('--expose-gc');
const collect = vm.runInNewContext('gc') as () => void;
const heldBuffers = () => {
  collect();
  return process.memoryUsage().arrayBuffers;
};

it('writes and ranks 100,000 windows of one document with bounded extra vector memory', async () => {
  const batch = Array<string>(32).fill('The revolver matures in five years.');
  const encoder: MeaningEncoder = {
    async encode(_model, _kind, texts) {
      const vectors = new Float32Array(texts.length * 384);
      for (let offset = 0; offset < vectors.length; offset += 384) vectors[offset] = 1;
      return vectors;
    },
    async dispose() {},
  };
  const baseline = heldBuffers();
  let peak = 0;
  async function* largeDocument() {
    for (let number = 0; number < 3125; number++) {
      yield batch;
      if (number % 125 === 0) peak = Math.max(peak, heldBuffers() - baseline);
    }
  }
  const index = start('small', encoder);
  await index.put(dealId, ids[0], largeDocument());
  expect(peak).toBeLessThan(48 * 1024 * 1024);
  const read = fs.readSync.bind(fs);
  const beforeRank = heldBuffers();
  let rankPeak = 0;
  let reads = 0;
  const disk = vi.spyOn(fs, 'readSync').mockImplementation((...args: Parameters<typeof fs.readSync>) => {
    if (reads++ % 25 === 0) rankPeak = Math.max(rankPeak, heldBuffers() - beforeRank);
    return read(...args);
  });
  try {
    expect((await start('small').rank(dealId, 'Loan maturity', ids)).result).toEqual({
      ok: true, value: new Map([[ids[0], 1]]),
    });
    expect(rankPeak).toBeLessThan(48 * 1024 * 1024);
  } finally {
    disk.mockRestore();
  }
}, processTimeout);

it('reports no serving index when a corrupt manifest only has a partial candidate', async () => {
  const partial = start('small');
  await partial.put(dealId, ids[0], passages());
  await partial.close();
  fs.writeFileSync(path.join(localPath, `meaning-manifest-${dealId}.json`), 'garbage');
  const replacement = start('small');
  expect(await replacement.rank(dealId, 'Loan maturity', ids)).toEqual({
    result: { ok: true, value: new Map() },
    status: { serving: null, indexed: 1, total: 2, unembedded: 2 },
  });
  await fill(replacement);
  expect((await replacement.rank(dealId, 'Loan maturity', ids)).status?.serving).toBe('small');
}, processTimeout);

it('recovers the latest complete generation when both files survive retirement', async () => {
  const original = start();
  await fill(original);
  await original.close();

  const remove = fs.rmSync.bind(fs);
  const oldFile = path.join(localPath, `meaning1-medium-${dealId}.bin`);
  const held = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
    if (file === oldFile) throw new Error('File held by another process');
    remove(file, options);
  });
  const amended = ['amended-credit-agreement', ids[1]];
  try {
    const replacement = start('small');
    for (const docId of amended) await replacement.put(dealId, docId, passages());
    await replacement.cover(dealId, { docIds: amended, completeListing: true }, 1);
    await replacement.close();
  } finally {
    held.mockRestore();
  }

  fs.writeFileSync(path.join(localPath, `meaning-manifest-${dealId}.json`), 'garbage');
  expect((await start().rank(dealId, 'Loan maturity', amended)).status).toEqual({
    serving: 'small', indexed: 1, total: 2, unembedded: 0,
  });
  // The formerly serving model is requested again and can reuse its surviving rows.
  expect(fs.existsSync(oldFile)).toBe(true);
}, processTimeout);

it('keeps a held previous generation if the published replacement is damaged', async () => {
  const original = start();
  await fill(original);
  await original.close();

  const remove = fs.rmSync.bind(fs);
  const oldFile = path.join(localPath, `meaning1-medium-${dealId}.bin`);
  const held = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
    if (file === oldFile) throw new Error('File held by another process');
    remove(file, options);
  });
  try {
    const replacement = start('small');
    await fill(replacement);
    await replacement.close();
  } finally {
    held.mockRestore();
  }

  const replacementFile = path.join(localPath, `meaning1-small-${dealId}.bin`);
  const bytes = fs.readFileSync(replacementFile);
  bytes[bytes.indexOf(ids[0])] = 0;
  fs.writeFileSync(replacementFile, bytes);
  const restarted = start('small');
  expect(await restarted.needs(dealId, ids[0], 1)).toBe(true);
  expect(fs.existsSync(oldFile)).toBe(true);
  await fill(restarted);
  expect(fs.existsSync(oldFile)).toBe(false);
}, processTimeout);

it('keeps the serving generation when every candidate document is locked and the model is missing', async () => {
  const original = start();
  await fill(original);
  await original.close();
  const encoder = fakeEncoder();
  const check = async () => {
    throw Object.assign(new Error('Small model files are missing'), { code: 'missingModel' });
  };
  const replacement = start('small', { ...encoder, check });
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    await replacement.cover(dealId, { docIds: ids, unreadableIds: ids, completeListing: true }, 1);
    expect((await replacement.rank(dealId, 'Loan maturity', ids)).status?.serving).toBe('medium');
    expect(await replacement.needs(dealId, ids[0], 1)).toBe(false);
    expect(notes).toEqual([expect.objectContaining({ text: 'Small model files are missing' })]);
  } finally {
    installErrorNotes(undefined);
  }
});

it('recovers and retires the older model after compacting a serving generation', async () => {
  const original = start();
  await fill(original);
  await original.close();

  const oldFile = path.join(localPath, `meaning1-medium-${dealId}.bin`);
  const manifest = path.join(localPath, `meaning-manifest-${dealId}.json`);
  const remove = fs.rmSync.bind(fs);
  const held = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
    if (file === oldFile) throw new Error('File held by another process');
    remove(file, options);
  });
  try {
    const replacement = start('small');
    await fill(replacement);
    await replacement.cover(dealId, { docIds: [ids[0], 'new-doc'], completeListing: true }, 1);
    await replacement.close();
  } finally {
    held.mockRestore();
  }

  expect(fs.existsSync(oldFile)).toBe(true);
  fs.writeFileSync(manifest, 'garbage');
  const recovered = start('small');
  expect(await recovered.rank(dealId, 'Loan maturity', ids)).toEqual({
    result: { ok: true, value: new Map([[ids[0], 1]]) },
    status: { serving: 'small', indexed: 1, total: 2, unembedded: 1 },
  });
  expect(fs.existsSync(oldFile)).toBe(false);
}, processTimeout);

it.each(['medium', 'small'] as const)('keeps the serving file on an empty listing requesting %s', async (model) => {
  const original = start();
  await fill(original);
  await original.close();
  const file = path.join(localPath, `meaning1-medium-${dealId}.bin`);
  const before = fs.statSync(file).size;

  const index = start(model);
  await index.cover(dealId, { docIds: [], completeListing: true }, 1);
  expect(fs.statSync(file).size).toBe(before);
  expect((await index.rank(dealId, 'Loan maturity', ids)).status).toMatchObject({
    serving: 'medium', unembedded: 0,
  });

  await index.cover(dealId, { docIds: [ids[0]], completeListing: false }, 1);
  expect(fs.statSync(file).size).toBe(before);
  if (model === 'small') await index.put(dealId, ids[0], passages());
  await index.cover(dealId, { docIds: [ids[0]], completeListing: true }, 1);
  expect((await index.rank(dealId, 'Loan maturity', ids)).result).toEqual({
    ok: true, value: new Map([[ids[0], 1]]),
  });
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;

it('keeps encoder availability failures distinct from a missing model', async () => {
  const cause = Object.assign(new Error('encoder access denied'), { code: 'EACCES' });
  const session = meaningSession({
    ...fakeEncoder(),
    check: async () => { throw cause; },
  });
  await expect(session.available('small')).rejects.toBe(cause);
});
