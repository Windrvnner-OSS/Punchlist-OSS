// @vitest-environment node
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { localMeaningEncoder } from '../../src/backend/meaningEncoder';
import { meaningRecords } from '../../src/backend/meaningRecords';
import type { MeaningSearch } from '../../src/backend/meaningSearch';
import { sha256 } from '../../src/domain/sha256';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { dealId, fakeEncoder, localPath, passages, start } from './meaningIndexKit';

const questions = [
  { id: 'credit', text: 'Deliver the credit agreement.' },
  { id: 'permit', text: 'Deliver the environmental permit.' },
];

test('gap search uses keywords when a missing replacement leaves the serving index incomplete', async () => {
  const previous = start();
  await meaningRecords(previous)(dealId, 'asked', 'credit', questions.slice(0, 1));
  await previous.close();

  const modelPath = path.join(localPath, 'models');
  const local = localMeaningEncoder(modelPath);
  const old = fakeEncoder();
  const replacement = start('small', {
    ...local,
    encode: (model, kind, texts) => model === 'medium'
      ? old.encode(model, kind, texts)
      : local.encode(model, kind, texts),
  });
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    const rank = meaningRecords(replacement);
    await expect(rank(dealId, 'asked', 'permit', questions)).resolves.toBeNull();
    expect(notes).toContainEqual({
      what: 'Gap search used keyword ranking',
      text: expect.stringContaining(path.join(modelPath, 'small')),
    });
    expect(await rank(dealId, 'asked', 'credit', questions.slice(0, 1))).toEqual(new Map([['credit', 1]]));
  } finally {
    installErrorNotes(undefined);
  }
});

test.each(['qa', 'findings', 'asked'] as const)('%s search notes a missing serving model before using keywords',
  async (kind) => {
    const modelPath = path.join(localPath, 'models');
    const index = start('small', localMeaningEncoder(modelPath));
    // Warm up another scope so ingestion skips the known-missing model in this scope.
    await index.rank(dealId, 'credit', ['document']);
    const notes: ErrorNote[] = [];
    installErrorNotes((note) => notes.push(note));
    try {
      await expect(meaningRecords(index)(dealId, kind, 'credit', questions)).resolves.toBeNull();
      expect(notes).toEqual([expect.objectContaining({
        text: expect.stringContaining(path.join(modelPath, 'small')),
      })]);
    } finally {
      installErrorNotes(undefined);
    }
  });

test('fresh gap search checks a staged replacement before ranking with an incomplete serving index', async () => {
  const previous = start();
  await meaningRecords(previous)(dealId, 'asked', 'credit', questions.slice(0, 1));
  await previous.close();

  // Simulate a restart after all replacement frames were written but before publication.
  const staged = start('small');
  for (const { id, text } of questions) {
    const frame = sha256(JSON.stringify([id, text]));
    await staged.put(`${dealId}-records-asked`, frame, passages());
  }
  await staged.close();

  const modelPath = path.join(localPath, 'models');
  const local = localMeaningEncoder(modelPath);
  const old = fakeEncoder();
  const fresh = start('small', {
    ...local,
    encode: (model, kind, texts) => model === 'medium'
      ? old.encode(model, kind, texts)
      : local.encode(model, kind, texts),
  });
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    await expect(meaningRecords(fresh)(dealId, 'asked', 'permit', questions)).resolves.toBeNull();
    expect(old.encode.mock.calls.map(([model, kind]) => [model, kind])).toEqual([['medium', 'query']]);
    expect(notes).toContainEqual({
      what: 'Gap search used keyword ranking',
      text: expect.stringContaining(path.join(modelPath, 'small')),
    });
  } finally {
    installErrorNotes(undefined);
  }
});

test('missing model does not report readable questions as unreadable in meaning coverage', async () => {
  const index = start('small', localMeaningEncoder(path.join(localPath, 'models')));
  const cover = vi.spyOn(index, 'cover');
  await expect(meaningRecords(index)(dealId, 'asked', 'permit', questions)).resolves.toBeNull();
  for (const [, coverage] of cover.mock.calls) {
    expect(coverage.unreadableIds ?? []).toEqual([]);
  }
});

test('keeps the ranking failure as the cause when records cannot be ranked', async () => {
  const refusal = {
    kind: 'failed',
    message: 'Could not rank records',
    cause: 'Encoder: model refused input',
  } as const;
  const search: MeaningSearch = {
    needs: async () => false,
    missing: async () => [],
    adopt: async () => [],
    put: async () => undefined,
    cover: async () => undefined,
    async scoreCandidatePairs() {
      throw new Error('Unexpected meaning pair scoring');
    },
    rank: async () => ({ result: { ok: false, error: refusal }, status: null }),
    endPass: async () => undefined,
    endIngestion: async () => undefined,
    close: async () => undefined,
  };
  const ranked = meaningRecords(search)('d1', 'qa', 'insurance', [{ id: 'q1', text: 'Insurance coverage' }]);
  await expect(ranked).rejects.toMatchObject({ cause: refusal });
});
