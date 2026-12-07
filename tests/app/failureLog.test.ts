import { afterEach, describe, expect, it, vi } from 'vitest';

const debug = vi.hoisted(() => ({ failureLog: true, failureLogBytes: 20_000_000 }));

vi.mock('../../src/control', async (original) => {
  const real = await original<typeof import('../../src/control')>();
  return { ...real, control: { ...real.control, debug } };
});

import { MemoryFailures } from '../adapters/failures';
import { MemoryLocal } from '../adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { RequestDraft } from '../../src/app/commands/drafts';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion } from '../../src/app/commands/questions';
import { Store } from '../../src/app/store';
import { resultValue } from '../../src/domain/result';
import { memRepo, disk } from '../adapters/memRepo';
import { ListFailures } from '../../src/app/actions/readFailures';
import { readFailures, recordFailure } from '../../src/app/failureLog';

const entry = (n: number) => ({
  at: '2026-12-05T10:00:00Z',
  what: 'draft',
  id: `q_${n}`,
  cause: `HTTP 429 number ${n}`,
});

afterEach(() => { debug.failureLog = true; });

describe('the failure log', () => {
  it('does not write when explicitly switched off', () => {
    debug.failureLog = false;
    const failures = new MemoryFailures();
    recordFailure(failures, entry(1));
    expect(failures.lines).toEqual([]);
  });

  it('keeps what a failure said, newest last', () => {
    const failures = new MemoryFailures();
    recordFailure(failures, entry(1));
    recordFailure(failures, entry(2));
    expect(readFailures(failures).map((line) => line.id)).toEqual(['q_1', 'q_2']);
    expect(readFailures(failures)[0]).toMatchObject({ what: 'draft', cause: 'HTTP 429 number 1' });
  });

  it('reports a log that could not be written', () => {
    const failures = new MemoryFailures();
    const refused = { ok: false as const, error: { kind: 'storageFull' as const, message: 'The disk is full' } };
    failures.refuse = refused;
    expect(recordFailure(failures, entry(1))).toEqual(refused);
  });

  it('is read by a public action even after logging is switched off', async () => {
    const failures = new MemoryFailures();
    recordFailure(failures, entry(1));
    debug.failureLog = false;
    const store = { services: { failures } } as never;
    expect(await ListFailures.run(store, {})).toEqual({ ok: true, value: [entry(1)] });
  });

  it('never writes the failure into the preferences', async () => {
    const local = new MemoryLocal();
    const { store } = await draftFailing(local, new MemoryFailures());
    expect(store.services.failures?.read()).toHaveLength(1);
    expect([...local.map.keys()].filter((key) => key.includes('failure'))).toEqual([]);
  });

  const draftFailing = async (local: MemoryLocal, failures: MemoryFailures, draft?: () => Promise<unknown>) => {
    const opts = { latency: [0, 0] as [number, number] };
    const failure = { kind: 'failed' as const, message: 'The service did not answer', cause: 'HTTP 429: rate limit' };
    let tick = 0;
    const clock = { now: () => new Date(Date.UTC(2026, 11, 5, 10, 0, tick++)).toISOString() };
    let seq = 0;
    const ids = { next: (prefix: string) => `${prefix}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };
    const store = new Store({
      repo: memRepo(clock.now, disk()), ai: { ...mockAi(opts), draft: (draft ?? (async () => ({ ok: false, error: failure }))) as never },
      docs: mockDocuments(opts), fs: {}, sheets: csvCodec, session: mockSession(opts),
      local, failures, clock, ids,
    });
    await store.boot();
    await store.dispatch(CreateDeal, { name: 'Datum', folders: [] });
    const dealId = Object.keys(store.get().deals)[0];
    await store.dispatch(CreateQuestion, { dealId, text: 'Please confirm the lock-up test.' });
    const questionId = Object.keys(store.get().questions)[0];
    await store.settled(resultValue(await store.dispatch(RequestDraft, { dealId, questionId })).opId);
    return { store, questionId };
  };

  it('keeps what the service said when a draft fails, and a person reads it through the action', async () => {
    const { store, questionId } = await draftFailing(new MemoryLocal(), new MemoryFailures());
    const listed = await ListFailures.run(store, {});
    expect(listed).toMatchObject({
      ok: true, value: [{ what: 'draft', id: questionId, cause: 'The service did not answer (HTTP 429: rate limit)' }],
    });
  });

  it('logs a draft the service returned but that is too long to keep', async () => {
    const tooLong = async () => ({ ok: true, value: { status: 'found', text: 'x'.repeat(40_000), sources: [] } });
    const { store, questionId } = await draftFailing(new MemoryLocal(), new MemoryFailures(), tooLong);
    expect(store.get().questions[questionId].draft?.status).toBe('failed');
    expect(await ListFailures.run(store, {})).toMatchObject({
      ok: true, value: [{ what: 'draft', id: questionId, cause: expect.stringContaining('longer than one cell') }],
    });
  });

  it('still records the draft failure, and says so, when the log cannot be written', async () => {
    const failures = new MemoryFailures();
    failures.refuse = { ok: false, error: { kind: 'storageFull', message: 'The disk is full' } };
    const { store, questionId } = await draftFailing(new MemoryLocal(), failures);
    expect(store.get().questions[questionId].draft).toMatchObject({
      status: 'failed', error: expect.stringContaining('failure log could not be written: The disk is full'),
    });
  });
});
