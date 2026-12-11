import { expect, it } from 'vitest';
import { MemoryFailures } from '../adapters/failures';
import { MemoryLocal } from '../adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { RequestDraft } from '../../src/app/commands/drafts';
import { CreateDeal } from '../../src/app/commands/deals';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { Store } from '../../src/app/store';
import { resultValue } from '../../src/domain/result';
import { memRepo, disk } from '../adapters/memRepo';
import { diligenceQuestions } from '../backend/dealList';
import { readFailures } from '../../src/app/failureLog';

/** At the scale of a real log: 2,000 questions, the first 120 drafted, every one failing for its own reason. */
it('keeps each failed draft’s own cause in its reason and in the failure log', async () => {
  const opts = { latency: [0, 0] as [number, number] };
  const causeOf = (id: string) => `claude (claude-haiku-5-5): HTTP 400: source refused draft for ${id}`;
  const causesByText = new Map<string, string>();
  const failures = new MemoryFailures();
  let tick = 0;
  const clock = { now: () => new Date(Date.UTC(2026, 11, 5, 10, 0, 0, tick++)).toISOString() };
  let seq = 0;
  const ids = { next: (prefix: string) => `${prefix}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };
  const draft = async ({ questionText }: { questionText: string }) => {
    const cause = causesByText.get(questionText);
    if (cause === undefined) throw new Error(`Unexpected draft question: ${questionText}`);
    return {
      ok: false as const,
      error: { kind: 'failed' as const, message: 'The documents could not be read', cause },
    };
  };
  const store = new Store({
    repo: memRepo(clock.now, disk()), ai: { ...mockAi(opts), draft: draft as never }, docs: mockDocuments(opts), fs: {},
    sheets: csvCodec, session: mockSession(opts), local: new MemoryLocal(), failures, clock, ids,
  });
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Datum', folders: [] });
  const dealId = Object.keys(store.get().deals)[0];
  const wording = diligenceQuestions().slice(0, 2_000);
  const rows = wording.map((text, index) => ({
    n: index + 1, text,
    askedBy: '', received: '', workstream: '', priority: '' as const,
    response: '', respondedBy: '', responded: '', status: '' as const,
  }));
  resultValue(await store.dispatch(ImportQuestions, { dealId, rows }));
  const questions = Object.values(store.get().questions);
  expect(questions).toHaveLength(2_000);
  expect(questions.map(({ text }) => text)).toEqual(wording);
  const requested = [];
  const drafted = questions.slice(0, 120);
  for (const q of drafted) causesByText.set(q.text, causeOf(q.id));
  for (const q of drafted) {
    requested.push(resultValue(await store.dispatch(RequestDraft, { dealId, questionId: q.id })).opId);
  }
  for (const opId of requested) await store.settled(opId);
  const logged = readFailures(failures);
  expect(logged).toHaveLength(120);
  for (const q of drafted) {
    const after = store.get().questions[q.id].draft;
    expect(after?.status).toBe('failed');
    expect(after?.error).toContain(causeOf(q.id));
    expect(logged.find((line) => line.id === q.id)?.cause).toContain(causeOf(q.id));
  }
});
