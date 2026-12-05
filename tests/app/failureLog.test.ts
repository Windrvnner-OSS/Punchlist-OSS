import { describe, expect, it, vi } from 'vitest';

// The debug log is off by default; this file turns it on with a small cap to see the oldest lines trimmed.
vi.mock('../../src/control', async (original) => {
  const real = await original<typeof import('../../src/control')>();
  return { ...real, control: { ...real.control, debug: { failureLog: true, failureLogBytes: 900 } } };
});

import { MemoryLocal } from '../../src/adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession } from '../../src/adapters/mocks';
import { RequestDraft } from '../../src/app/commands/drafts';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion } from '../../src/app/commands/questions';
import { Store } from '../../src/app/store';
import { resultValue } from '../../src/domain/result';
import { memRepo, disk } from '../adapters/memRepo';
import { ListFailures } from '../../src/app/actions/readFailures';
import { readFailures, recordFailure } from '../../src/app/failureLog';

const entry = (n: number) => ({
  at: `2026-12-05T10:00:${String(n).padStart(2, '0')}Z`, what: 'draft', id: `q_${n}`, cause: `HTTP 429 number ${n}`,
});

describe('the failure log', () => {
  it('keeps what a failure said, newest last', () => {
    const local = new MemoryLocal();
    recordFailure(local, entry(1));
    recordFailure(local, entry(2));
    expect(readFailures(local).map((line) => line.id)).toEqual(['q_1', 'q_2']);
    expect(readFailures(local)[0]).toMatchObject({ what: 'draft', cause: 'HTTP 429 number 1' });
  });

  it('trims the oldest lines once the log is over its size cap, and keeps the newest', () => {
    const local = new MemoryLocal();
    for (let n = 0; n < 60; n++) recordFailure(local, entry(n));
    const kept = readFailures(local);
    expect(JSON.stringify(kept).length).toBeLessThanOrEqual(900);
    expect(kept.at(-1)?.id).toBe('q_59');
    expect(kept[0].id).not.toBe('q_0');
    expect(kept.length).toBeGreaterThan(3);
  });

  it('is read by a public action, newest last', async () => {
    const local = new MemoryLocal();
    recordFailure(local, entry(1));
    const store = { services: { local } } as never;
    expect(await ListFailures.run(store, {})).toEqual({ ok: true, value: [entry(1)] });
  });

  it('keeps what the service said when a draft fails, and a person reads it through the action', async () => {
    const opts = { latency: [0, 0] as [number, number] };
    const failure = { kind: 'failed' as const, message: 'The service did not answer', cause: 'HTTP 429: rate limit' };
    let tick = 0;
    const clock = { now: () => new Date(Date.UTC(2026, 11, 5, 10, 0, tick++)).toISOString() };
    let seq = 0;
    const ids = { next: (prefix: string) => `${prefix}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };
    const store = new Store({
      repo: memRepo(clock.now, disk()), ai: { ...mockAi(opts), draft: async () => ({ ok: false, error: failure }) },
      docs: mockDocuments(opts), fs: { pickFolders: null, pathFor: null }, sheets: csvCodec, session: mockSession(opts),
      local: new MemoryLocal(), clock, ids,
    });
    await store.boot();
    await store.dispatch(CreateDeal, { name: 'Datum', folders: [] });
    const dealId = Object.keys(store.get().deals)[0];
    await store.dispatch(CreateQuestion, { dealId, text: 'Please confirm the lock-up test.' });
    const questionId = Object.keys(store.get().questions)[0];
    await store.settled(resultValue(await store.dispatch(RequestDraft, { dealId, questionId })).opId);
    const listed = await ListFailures.run(store, {});
    expect(listed).toMatchObject({
      ok: true, value: [{ what: 'draft', id: questionId, cause: expect.stringContaining('HTTP 429') }],
    });
  });
});
