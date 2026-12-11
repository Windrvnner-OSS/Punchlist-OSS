import { expectOk } from '../expectOk';
import { describe, it, expect, vi } from 'vitest';
import { CreateFinding, EditFinding } from '../../src/app/commands/findings';
import { planUndo } from '../../src/app/commands/undo';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { CreateQuestion, SetQuestionStatus, SetQuestionsStatus } from '../../src/app/commands/questions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { resultValue } from '../../src/domain/result';
import { dealFindings, dealQuestions } from '../../src/app/state';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { deal, make, opId } from './decisionsKit';

describe('Undo of an older action', () => {
  it('names the changed finding by its current title', async () => {
    const fixture = make();
    const dealId = await deal(fixture, 'Proseware');
    const { store } = fixture;
    const created = await store.dispatch(CreateFinding, { dealId, title: 'Lock-up differs', workstream: 'Financial' });
    expectOk(created);
    const [finding] = dealFindings(store.get(), dealId);
    const edited = await store.dispatch(EditFinding, {
      dealId, findingId: finding.id, title: 'Lock-up ratio below covenant', workstream: 'Financial',
      body: finding.body,
    });
    expectOk(edited);
    const result = await store.undo(opId(created));
    expect(result).toMatchObject({
      ok: false,
      error: {
        message: 'Not undone: “New finding” still stands because “Lock-up ratio below covenant” changed since.',
        recordId: finding.id,
      },
    });
    expect(store.get().findings[finding.id]?.title).toBe('Lock-up ratio below covenant');
  });

  it('names the bulk mark action and three changed questions, and counts the rest', async () => {
    const fixture = make();
    const dealId = await deal(fixture, 'Proseware');
    const { store } = fixture;
    for (const text of [
      'Is there a decommissioning bond?', 'Provide the executed EPC contract.', 'When does the lease expire?',
      'Who maintains the access road?', 'Are all easements recorded?', 'Is grid capacity reserved?',
    ]) {
      expectOk(await store.dispatch(CreateQuestion, { dealId, text }));
    }
    const questions = dealQuestions(store.get(), dealId);
    const marked = await store.dispatch(SetQuestionsStatus, {
      dealId, set: questions.map(({ id }) => ({ questionId: id, status: 'closed' as const })),
    });
    expectOk(marked);
    for (const { id } of questions.slice(1)) {
      expectOk(await store.dispatch(SetQuestionStatus, { dealId, questionId: id, status: 'open' }));
    }
    const before = dealQuestions(store.get(), dealId);
    const result = await store.undo(opId(marked));
    expect(result).toMatchObject({
      ok: false,
      error: {
        message: 'Not undone: “Mark questions” still stands because '
          + '“Q2”, “Q3”, “Q4” and 2 more changed since.',
      },
    });
    expect(dealQuestions(store.get(), dealId)).toEqual(before);
  });

  it('names only three of 350 changed questions when refusing a 2,000-question bulk Undo', async () => {
    const { store, dealId } = await importedPortfolio();
    const questions = dealQuestions(store.get(), dealId);
    expect(questions).toHaveLength(2000);
    const marked = resultValue(await store.dispatch(SetQuestionsStatus, {
      dealId, set: questions.map(({ id }) => ({ questionId: id, status: 'closed' as const })),
    }));
    resultValue(await store.dispatch(SetQuestionsStatus, {
      dealId, set: questions.slice(1, 351).map(({ id }) => ({ questionId: id, status: 'open' as const })),
    }));
    const before = dealQuestions(store.get(), dealId);
    const started = performance.now();
    const result = await store.undo(marked.opId);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(result).toMatchObject({
      ok: false,
      error: {
        message: 'Not undone: “Mark questions” still stands because '
          + '“Q2”, “Q3”, “Q4” and 347 more changed since.',
      },
    });
    expect(dealQuestions(store.get(), dealId)).toEqual(before);
  }, 30_000);
});

async function importedPortfolio() {
  const fixture = make();
  const dealId = await deal(fixture, 'Proseware');
  const { store } = fixture;
  const rows = portfolioQuestions().slice(0, 2000).map((text, index) => ({
    n: index + 1, text, askedBy: 'Lender counsel', received: '2026-11-02',
    workstream: '', priority: '' as const, response: '', respondedBy: '', responded: '', status: '' as const,
  }));
  resultValue(await store.dispatch(ImportQuestions, { dealId, rows }));
  return { store, dealId };
}

it('names the record rejected by the repository during Undo', async () => {
  const fixture = make();
  const { store, repo } = fixture;
  const dealId = await deal(fixture, 'Proseware');
  const created = resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Is the EPC contract signed?' }));
  const [question] = dealQuestions(store.get(), dealId);
  const transaction = repo.transaction.bind(repo);
  const peer = createCatalogSession(store);
  const concurrentText = 'What date was the EPC contract signed?';
  const race = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
    if (tx.deletes?.some(({ id }) => id === question.id)) {
      resultValue(await transaction({ writes: [{
        kind: 'question', id: question.id, data: { ...question, text: concurrentText }, expectedRev: question.rev,
      }] }));
    }
    return transaction(tx);
  });
  try {
    expect(await peer.dispatch({ name: 'Undo', input: { opId: created.opId } })).toMatchObject({
      ok: false, error: {
        kind: 'conflict', recordId: question.id,
        message: 'Not undone: “New question” still stands because “Q1” changed since.',
      },
    });
    const failed = Object.values(store.get().ops).find(({ command, state }) =>
      command === 'Undo' && state === 'failed');
    expect(failed).toBeDefined();
    const saved = resultValue(await repo.get('op', failed!.id));
    expect(saved?.envelope.data).toMatchObject({
      command: 'Undo', state: 'failed', error: 'Changed on another PC since it was read, so nothing was changed',
    });
    const current = resultValue(await repo.get('question', question.id));
    expect(current?.envelope.data).toMatchObject({ text: concurrentText });
  } finally {
    race.mockRestore();
    peer.dispose();
  }
});

it('does not report the missing Undo operation as a record', async () => {
  const { store } = make();
  const missing = 'op_01HZZZZZZZZZZZZZZZZ0000001';
  expect(await store.undo(missing)).toMatchObject({
    ok: false, error: { recordId: undefined, message: 'That action is no longer available to undo' },
  });
});

it('identifies the affected record when Undo cannot find its inverse', async () => {
  const fixture = make();
  const dealId = await deal(fixture, 'Proseware');
  const { store } = fixture;
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Is the lease signed?' }));
  const [question] = dealQuestions(store.get(), dealId);
  const { opId } = resultValue(await store.dispatch(SetQuestionStatus, {
    dealId, questionId: question.id, status: 'closed',
  }));
  const state = store.get();
  const operation = { ...state.ops[opId], inverse: { command: 'Unregistered', input: {} } };
  expect(planUndo(state, operation, {
    opId, at: question.updatedAt, actor: '', firm: '', ids: store.services.ids, commands: new Map(),
  })).toMatchObject({ ok: false, error: { recordId: question.id, message: 'Unknown inverse Unregistered' } });
});
