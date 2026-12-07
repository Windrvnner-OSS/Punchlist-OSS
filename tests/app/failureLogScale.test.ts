import { expect, it } from 'vitest';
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
import { readFailures } from '../../src/app/failureLog';

/** At the scale of a real log: 2,000 questions, the first 120 drafted, every one failing for its own reason. */
it('keeps each failed draft’s own cause, with provider and model id, in its reason and in the failure log', async () => {
  const opts = { latency: [0, 0] as [number, number] };
  const causeOf = (n: number) => `claude (claude-haiku-5-5): HTTP 400: reason ${n}`;
  const failures = new MemoryFailures();
  let tick = 0;
  const clock = { now: () => new Date(Date.UTC(2026, 11, 5, 10, 0, 0, tick++)).toISOString() };
  let seq = 0;
  const ids = { next: (prefix: string) => `${prefix}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };
  const draft = async ({ questionText }: { questionText: string }) => ({
    ok: false as const,
    error: { kind: 'failed' as const, message: 'The documents could not be read', cause: causeOf(Number(questionText.split(' ')[1])) },
  });
  const store = new Store({
    repo: memRepo(clock.now, disk()), ai: { ...mockAi(opts), draft: draft as never }, docs: mockDocuments(opts), fs: {},
    sheets: csvCodec, session: mockSession(opts), local: new MemoryLocal(), failures, clock, ids,
  });
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Datum', folders: [] });
  const dealId = Object.keys(store.get().deals)[0];
  for (let n = 0; n < 2000; n++) await store.dispatch(CreateQuestion, { dealId, text: `Question ${n} about the lock-up test.` });
  const questions = Object.values(store.get().questions).filter((q) => /^Question \d+ /.test(q.text)).slice(0, 120);
  const requested = [];
  for (const q of questions) {
    requested.push(resultValue(await store.dispatch(RequestDraft, { dealId, questionId: q.id })).opId);
  }
  for (const opId of requested) await store.settled(opId);
  const logged = readFailures(failures);
  expect(logged).toHaveLength(120);
  for (const q of questions) {
    const n = Number(q.text.split(' ')[1]);
    const after = store.get().questions[q.id].draft;
    expect(after?.status).toBe('failed');
    expect(after?.error).toContain(causeOf(n));
    expect(logged.find((line) => line.id === q.id)?.cause).toContain(causeOf(n));
  }
}, 120_000);
