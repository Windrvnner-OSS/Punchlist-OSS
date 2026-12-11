// @vitest-environment node
// A recovered deal copy carries the kept suggestions (proposals, put-aways, verdicts) to its copied questions.
import { afterAll, describe, it, expect, vi } from 'vitest';
import { conversationLog } from '../../src/backend/conversationLog';
import { type Message, dealQuestions } from '../../src/app/state';
import { convKey } from '../../src/app/conversationScope';
import { DeleteDeal } from '../../src/app/commands/deals';
import { CreateQuestion } from '../../src/app/commands/questions';
import { recoveredId } from '../../src/domain/recovered';
import { fail } from '../../src/domain/result';
import type { SuggestedEntry } from '../../src/domain/suggested';
import { steppedRun } from '../fixtures/steppedRun';
import { Mem } from '../adapters/memRepo';
import { val } from '../backend/reviewKit';
import { world, run, syncAll, until, copyOf, type PC } from './deletedElsewhereKit';

function exchanges(at: string): Message[] {
  return Array.from({ length: 100 }, (_, index): Message[] => {
    const askedAt = new Date(Date.parse(at) + index * 2).toISOString();
    const answeredAt = new Date(Date.parse(askedAt) + 1).toISOString();
    return [
      { id: `prompt-${index}`, role: 'me', state: 'done', text: 'What did the counterparty provide?', at: askedAt },
      { id: `answer-${index}`, role: 'ai', state: 'done', text: 'The signed agreement.', at: answeredAt },
    ];
  }).flat();
}

async function retryRecoveryRead(pc: PC) {
  const warning = 'Couldn’t keep your changes to Project Proseware yet · trying again';
  expect(pc.store.get().ui.toasts.some(({ text }) => text === warning)).toBe(true);
  expect(copyOf(pc)).toBeUndefined();
  const now = vi.spyOn(pc.store, 'now').mockReturnValue(pc.store.now() + 30_000);
  try {
    await pc.store.refreshSync();
  } finally {
    now.mockRestore();
  }
}

type RecoveryCase = { questionCount: number; dismissalCount: number; refuseRead: boolean };

const copyBatch = 400;

function pauseCopiedSuggestions(
  port: NonNullable<PC['store']['services']['conversations']>,
  pause: () => Promise<void>,
) {
  const save = port.saveSuggested.bind(port);
  let copied = 0;
  return vi.spyOn(port, 'saveSuggested').mockImplementation(async (key, entry, mode) => {
    if (mode === 'copy' && copied++ % copyBatch === 0) await pause();
    return save(key, entry, mode);
  });
}

async function recoverSuggestions(
  { questionCount, dismissalCount, refuseRead }: RecoveryCase, pause: () => Promise<void>,
) {
  await pause();
  const { A, B, dealId } = await world({ questions: questionCount });
  const questions = dealQuestions(B.store.get(), dealId);
  const thread = exchanges('2026-11-17T10:00:00.000Z');
  const scope = { kind: 'deal', dealId, conv: 'cdiligence' } as const;
  const key = convKey(scope);
  const copiedKey = convKey({ ...scope, dealId: recoveredId(dealId, B.id) });
  const port = B.store.services.conversations!;
  val(await port.save(key, thread));
  if (!refuseRead) val(await port.save(copiedKey, thread));
  const dismissals = Array.from({ length: dismissalCount }, (_, index): SuggestedEntry => ({
    answer: `answer-${Math.floor(index / 25)}`,
    question: questions[index % questions.length].id,
    putAway: true,
  }));
  for (const [index, entry] of dismissals.entries()) {
    if (index % 500 === 0) await pause();
    val(await port.saveSuggested(key, entry));
  }
  await pause();
  const { answer, question } = dismissals[0];
  const proposal = { answer, question, text: questions[0].text, proposed: true, order: 0 } as const;
  const verdict = { verdict: 'partly', why: 'The agreement is signed but the schedule is missing.' } as const;
  val(await port.saveSuggested(key, proposal));
  val(await port.saveSuggested(key, { answer, question, text: proposal.text, verdict }));
  await run(B, CreateQuestion, { dealId, text: 'Work saved before the other PC sees it' });
  await run(A, DeleteDeal, { dealId, typedName: 'Project Proseware' });
  const refusal = fail({ kind: 'unreachable', message: 'Read refused' });
  if (refuseRead) vi.spyOn(port, 'loadSnapshot').mockResolvedValueOnce(refusal);
  const copies = pauseCopiedSuggestions(port, pause);
  try {
    await syncAll(A, B);
    if (refuseRead) await retryRecoveryRead(B);
  } finally {
    copies.mockRestore();
  }
  const notice = 'adoe deleted Project Proseware · a copy is kept here';
  await until(() => B.store.get().ui.toasts.some(({ text }) => text === notice), 'B finished keeping the copy');

  await pause();
  const copyId = copyOf(B)!.id;
  await B.store.loadDeal(copyId, { gaps: false });
  const byNumber = new Map(dealQuestions(B.store.get(), copyId).map((question) => [question.n, question.id]));
  const ids = new Map(questions.map((question) => [question.id, byNumber.get(question.n)]));
  expect(ids.size).toBe(questionCount);
  const reader = conversationLog({ shared: B.shared, local: new Mem(), binding: 'fixture', user: () => B.user });
  expect(val(await reader.load())[copiedKey]).toMatchObject(thread);
  const saved = val(await reader.loadSuggested());
  const pairs = (entries: SuggestedEntry[]) => entries.map(({ answer, question }) => `${answer}:${question}`).sort();
  expect(pairs(saved[copiedKey])).toEqual(pairs(dismissals.map((entry) => ({
    ...entry, question: ids.get(entry.question)!,
  }))));
  expect(saved[copiedKey].every((entry) => entry.putAway)).toBe(true);
  expect(saved[copiedKey]).toContainEqual({ ...proposal, question: ids.get(question), putAway: true, verdict });
  expect(saved[key]).toContainEqual({ ...proposal, putAway: true, verdict });
}

describe('a deal deleted on one PC with changes on another', () => {
  describe('copies all kept suggestions to recovered question IDs at deal scale', () => {
    let workflow: ReturnType<typeof steppedRun<void>>;
    afterAll(() => workflow?.close());
    const dismissalCount = 2500;
    const copies = Array.from({ length: Math.ceil(dismissalCount / copyBatch) }, (_, batch) =>
      `copy suggestion batch ${batch + 1}`);
    const phases = ['import questions', 'save 1–500', 'save 501–1000', 'save 1001–1500', 'save 1501–2000',
      'save 2001–2500', 'recover the deal', ...copies, 'verify the copied history'];
    for (const phase of phases) {
      const timeout = phase === copies[4] || phase === copies[5] ? 10_000 : undefined;
      it(phase, { timeout }, async () => {
        workflow ??= steppedRun((pause) => recoverSuggestions(
          { questionCount: 2025, dismissalCount, refuseRead: false }, pause,
        ));
        await workflow.advance(phase === phases.at(-1));
      });
    }
  });

  it('copies all kept suggestions after a refused history read', async () => {
    await recoverSuggestions({ questionCount: 5, dismissalCount: 1, refuseRead: true }, async () => {});
  });
});
