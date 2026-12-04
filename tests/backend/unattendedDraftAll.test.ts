// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { runDraftAll } from '../../src/app/actions/draftAll';
import { holdDraftEdit } from '../../src/app/draftEditPresence';
import { composeBackend } from '../../src/backend/compose';
import { Question } from '../../src/domain/model';
import { ok, resultValue } from '../../src/domain/result';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { KEPT_TEXT_KEY } from '../../src/ports';
import { base, fixture, seed } from '../desktop/hostLifecycleHarness';
import { seedPortfolio } from '../desktop/hostLifecyclePortfolio';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';

async function portfolio(options: ReturnType<typeof fixture>) {
  const peer = fixture();
  const input = await seed(options);
  const office = composeBackend(options.backendOptions(options.folder));
  const home = composeBackend(peer.backendOptions(peer.folder));
  try {
    const { last, lastFinding } = await seedPortfolio(
      office, home, options.folder, peer.folder, input.dealId, input.questionId, new Date(base).toISOString(),
    );
    const questions = resultValue(await office.repo.list('question', input.dealId));
    const findings = resultValue(await office.repo.list('finding', input.dealId));
    return { ...input, last, lastFinding, questions, findings };
  } finally {
    await Promise.all([office.close(), home.close()]);
  }
}

test('draft all protects held edits and reaches the last eligible portfolio question', async () => {
  const options = fixture();
  const before = await portfolio(options);
  const answer = 'The required conditions are stated in the credit agreement.';
  const sources = [{ doc: 'Credit agreement.pdf', loc: 'p. 2', docId: 'credit-agreement' }];
  const draft = vi.fn(async (_request: { questionId: string }) =>
    ok({ status: 'found' as const, text: answer, sources }));
  const host = resultValue(await startHost({
    ...options,
    storeServices(backend) {
      return { ...hostServices(backend), ai: { ...backend.ai, draft } };
    },
  }));
  try {
    const { dealId } = before;
    const runtime = host.active()!;
    const { store, backend } = runtime;
    await store.loadDeal(dealId, { gaps: false });
    const [first, second] = Object.values(store.get().questions)
      .filter((q) => !store.get().conflicts[q.id] && q.id !== before.last.id);
    const peer = new AbortController();
    holdDraftEdit(store, { dealId, questionId: first.id, field: 'response' }, peer.signal);
    holdDraftEdit(store, { dealId, questionId: second.id, field: 'response' }, peer.signal);
    const kept = { text: 'The answer is still being written.', base: '', rev: second.rev };
    const drafts = { 'edit-field': [[`${second.id}:response`, kept]] };
    resultValue(store.services.local.write(KEPT_TEXT_KEY, drafts));
    peer.abort();
    const held = holdDraftEdit(store, { dealId, questionId: first.id, field: 'response' });
    const result = resultValue(await host.accept(() => runDraftAll(store, dealId)));
    held();
    const outcomes = new Map(result.map(({ questionId, outcome }) => [questionId, outcome]));
    expect(outcomes.size).toBe(portfolioQuestions().length);
    expect(outcomes.get(first.id)).toBe('skipped');
    expect(outcomes.get(second.id)).toBe('skipped');
    expect(outcomes.get(before.last.id)).toBe('drafted');
    expect(store.services.local.read(KEPT_TEXT_KEY)).toEqual(drafts);
    const called = draft.mock.calls.map(([request]) => request.questionId);
    const eligible = before.questions.filter(({ id, conflict }) => !conflict && id !== first.id && id !== second.id);
    expect(called.sort()).toEqual(eligible.map(({ id }) => id).sort());
    const records = resultValue(await backend.repo.list('question', dealId));
    const protectedIds = new Set([first.id, second.id]);
    expect(records.filter(({ id, conflict }) => conflict || protectedIds.has(id)))
      .toEqual(before.questions.filter(({ id, conflict }) => conflict || protectedIds.has(id)));
    const final = records.find(({ id }) => id === before.last.id)!;
    expect(Question.parse(final.envelope.data).draft).toMatchObject({ text: answer, sources });
    expect(resultValue(await backend.repo.list('finding', dealId))).toEqual(before.findings);
  } finally {
    await host.close();
  }
}, 240_000);
