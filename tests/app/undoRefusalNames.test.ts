import { describe, it, expect } from 'vitest';
import { CreateFinding, EditFinding } from '../../src/app/commands/findings';
import { CreateQuestion, SetQuestionStatus, SetQuestionsStatus } from '../../src/app/commands/questions';
import { dealFindings, dealQuestions } from '../../src/app/state';
import { deal, make, opId } from './decisionsKit';

describe('Undo of an older action', () => {
  it('names the changed finding by its current title', async () => {
    const fixture = make();
    const dealId = await deal(fixture, 'Proseware');
    const { store } = fixture;
    const created = await store.dispatch(CreateFinding, { dealId, title: 'Lock-up differs', workstream: 'Financial' });
    expect(created.ok).toBe(true);
    const [finding] = dealFindings(store.get(), dealId);
    const edited = await store.dispatch(EditFinding, {
      dealId, findingId: finding.id, title: 'Lock-up ratio below covenant', workstream: 'Financial',
      body: finding.body,
    });
    expect(edited.ok).toBe(true);
    const result = await store.undo(opId(created));
    expect(result).toMatchObject({
      ok: false,
      error: {
        message: 'Not undone: “New finding” still stands because “Lock-up ratio below covenant” changed since.',
      },
    });
    expect(store.get().findings[finding.id]?.title).toBe('Lock-up ratio below covenant');
  });

  it('names only three changed questions and counts the remaining changed questions', async () => {
    const fixture = make();
    const dealId = await deal(fixture, 'Proseware');
    const { store } = fixture;
    for (const text of [
      'Is there a decommissioning bond?', 'Provide the executed EPC contract.', 'When does the lease expire?',
      'Who maintains the access road?', 'Are all easements recorded?', 'Is grid capacity reserved?',
    ]) {
      expect((await store.dispatch(CreateQuestion, { dealId, text })).ok).toBe(true);
    }
    const questions = dealQuestions(store.get(), dealId);
    const closed = await store.dispatch(SetQuestionsStatus, {
      dealId, set: questions.map(({ id }) => ({ questionId: id, status: 'closed' as const })),
    });
    expect(closed.ok).toBe(true);
    for (const { id } of questions.slice(1)) {
      expect((await store.dispatch(SetQuestionStatus, { dealId, questionId: id, status: 'open' })).ok).toBe(true);
    }
    const before = dealQuestions(store.get(), dealId);
    const result = await store.undo(opId(closed));
    expect(result).toMatchObject({
      ok: false,
      error: {
        message: 'Not undone: “Close settled questions” still stands because '
          + '“Q2”, “Q3”, “Q4” and 2 more changed since.',
      },
    });
    expect(dealQuestions(store.get(), dealId)).toEqual(before);
  });
});
