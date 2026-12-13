// @vitest-environment node
// #90: a finding deleted while its linked question receives a response, then restored, is marked for reassessment
// as it would have been had the response been saved while it was live. Restore keeps the person's status and review.
import { describe, expect, it } from 'vitest';
import {
  CreateFinding, DeleteFinding, ReviewFinding, RestoreFinding, SetFindingStatus,
} from '../../src/app/commands/findings';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import { resultValue } from '../../src/domain/result';
import { recoveryApp, recoveryDeal } from './recoveryKit';

const response = 'The waiver was refused by Atlas.';

async function reviewedFinding(status: 'open' | 'closed') {
  const app = recoveryApp();
  const { store } = app;
  const dealId = await recoveryDeal(app);
  const findingId = resultValue(await store.dispatch(CreateFinding, {
    dealId, title: 'No waiver', body: ['No waiver was provided before the review.'], workstream: 'Legal',
  })).created!.id;
  const questionId = resultValue(await store.dispatch(CreateQuestion, {
    dealId, text: 'Was a waiver given?', linkedFinding: findingId,
  })).created!.id;
  resultValue(await store.dispatch(ReviewFinding, { dealId, findingId, reviewed: true }));
  if (status === 'closed') {
    resultValue(await store.dispatch(SetFindingStatus, { dealId, findingId, status: 'closed' }));
  }
  return { store, dealId, findingId, questionId };
}

describe('#90 restore applies the response-marking rule to a response saved while the finding was deleted', () => {
  const statuses = ['open', 'closed'] as const;
  it.each(statuses)('%s reviewed finding: the response saved while live marks it', async (status) => {
    const w = await reviewedFinding(status);
    resultValue(await w.store.dispatch(SetResponse, { dealId: w.dealId, questionId: w.questionId, response }));
    expect(w.store.get().findings[w.findingId].updated).toBe(true);
  });

  it.each(['open', 'closed'] as const)('%s reviewed finding: deleted, answered, restored is marked', async (status) => {
    const w = await reviewedFinding(status);
    const { dealId, findingId, questionId } = w;
    resultValue(await w.store.dispatch(DeleteFinding, { dealId, findingId }));
    resultValue(await w.store.dispatch(SetResponse, { dealId, questionId, response }));
    resultValue(await w.store.dispatch(RestoreFinding, { dealId, findingId }));
    const restored = w.store.get().findings[findingId];
    expect(restored.status).toBe(status);
    expect(restored.reviewed).toBeTruthy();
    expect(restored.updated).toBe(true);
    expect(restored.updatedOn).toEqual({ questions: [questionId] });
  });

  it('a response saved before the delete is not marked again by the restore', async () => {
    const w = await reviewedFinding('open');
    const { dealId, findingId, questionId } = w;
    resultValue(await w.store.dispatch(SetResponse, { dealId, questionId, response }));
    resultValue(await w.store.dispatch(DeleteFinding, { dealId, findingId }));
    resultValue(await w.store.dispatch(RestoreFinding, { dealId, findingId }));
    expect(w.store.get().findings[findingId].updatedOn).toEqual({ questions: [questionId] });
  });
});
