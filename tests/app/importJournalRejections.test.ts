import { expectOk } from '../expectOk';
import { expect, it, vi } from 'vitest';
import { findQaImportStep, resumeQaImportStep } from '../../src/app/qaImportJournal';
import { ok } from '../../src/domain/result';
import { make } from './dealKit';

it('reports a refused journal read when releasing an import', async () => {
  const { store, repo } = make();
  vi.spyOn(repo, 'list').mockRejectedValue(new Error('Journal unavailable'));
  await expect(store.releaseImportResult('saved-import')).resolves.toMatchObject({ ok: false });
});

it('reports a refused journal write when releasing an import', async () => {
  const { store, repo } = make();
  const operation = {
    id: 'op_01HXXXXXXXXXXXXXXXXV000001', command: 'ImportQuestions', input: {}, targets: [],
    state: 'succeeded', startedAt: '2026-11-09T16:00:00.000Z', idempotencyKey: 'saved-import',
  };
  expectOk(await repo.transaction({
    writes: [{ kind: 'op', id: operation.id, data: operation, expectedRev: null }],
  }));
  const write = vi.spyOn(repo, 'transaction').mockRejectedValue(new Error('Disk unavailable'));
  await expect(store.releaseImportResult('saved-import')).resolves.toMatchObject({ ok: false });
  expect(write).toHaveBeenCalledOnce();
});

it('reports a refused journal read outside the action boundary and does not resubmit', async () => {
  const { store, repo } = make();
  vi.spyOn(repo, 'list').mockRejectedValue(new Error('Journal unavailable'));
  const failed = { ok: false, error: { kind: 'failed', message: 'Journal unavailable' } };
  const fresh = vi.fn(async () => ok(undefined));
  await expect(findQaImportStep(store, 'saved-import', 'ImportQuestions')).resolves.toEqual(failed);
  await expect(resumeQaImportStep(store, 'saved-import', 'ImportQuestions', fresh)).resolves.toEqual(failed);
  expect(fresh).not.toHaveBeenCalled();
});

it('uses the clock with its receiver when discarding an unfinished import', async () => {
  const { store, repo } = make();
  const clock = {
    stamp: '2026-11-09T16:00:00.000Z',
    now() { return this.stamp; },
  };
  store.services.clock = clock;
  const operation = {
    id: 'op_01HXXXXXXXXXXXXXXXXV000001', command: 'ImportQuestions', input: {}, targets: [],
    state: 'failed', startedAt: clock.stamp, idempotencyKey: 'saved-import',
  };
  expectOk(await repo.transaction({
    writes: [{ kind: 'op', id: operation.id, data: operation, expectedRev: null }],
  }));
  expect(await store.releaseImportResult('saved-import', { abandon: true })).toMatchObject({ ok: true, value: true });
  expect(store.get().ops[operation.id]).toMatchObject({ state: 'discarded', settledAt: clock.stamp });
});
