// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { CreateQuestion, EditQuestionField } from '../../src/app/commands/questions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { ok, resultValue } from '../../src/domain/result';
import { ELSEWHERE, refuse, toAQuestion } from '../adapters/memRepo';
import { deal, make } from './conversationsKit';
import { runIntent } from './runNoticeAction';

test('hosted draft retry reuses the durable reply and original operation', async () => {
  const draft = vi.fn(async () => ok({ status: 'found' as const, text: 'Signed agreement', sources: [] }));
  const { store, repo } = make({ ai: { draft } });
  const catalog = createCatalogSession(store);
  let restore = () => {};
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What was signed?' }));
    const [questionId] = Object.keys(store.get().questions);
    Object.assign(store.replyWait, { first: 10, max: 30 });
    restore = refuse(repo.shared, (text) => toAQuestion(text) && text.includes('"status":"found"'),
      () => Object.assign(new Error('Write unavailable'), { code: 'EIO' }));
    const request = { name: 'RequestQuestionDraft', input: { dealId, questionId } } as const;
    expect(resultValue(await catalog.dispatch(request))).toMatchObject({ kind: 'action' });
    const opId = store.get().questions[questionId].draft?.opId;
    if (!opId) throw new Error('Expected an operation for the draft');
    await vi.waitFor(() => expect(store.hasKeptReply(opId)).toBe(true));
    expect(store.get().questions[questionId].draft?.status).toBe('failed');

    restore();
    expect(resultValue(await catalog.dispatch(request))).toMatchObject({ kind: 'action' });
    await vi.waitFor(() => expect(store.get().questions[questionId].draft).toMatchObject({
      status: 'found', text: 'Signed agreement', opId,
    }));
    expect(draft).toHaveBeenCalledTimes(1);
  } finally {
    restore();
    catalog.dispose();
    await store.quiesce();
  }
});

test('retry identifies the question whose saved revision is stale', async () => {
  const { store, repo } = make();
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Before?' }));
    const [question] = Object.values(store.get().questions);
    const restore = refuse(repo.shared, () => true,
      () => Object.assign(new Error('Write unavailable'), { code: 'EIO' }));
    try {
      expect(await store.dispatch(EditQuestionField, {
        dealId, questionId: question.id, field: 'text', value: 'Mine?',
      })).toMatchObject({ ok: false });
    } finally {
      restore();
    }
    repo.peer.change('question', question.id, { ...question, text: 'Theirs?' }, ELSEWHERE);
    await repo.sync();
    const action = store.get().ui.toasts.find((notice) => notice.action?.label === 'Retry')?.action;
    expect(await runIntent(store, action?.intentId)).toMatchObject({
      ok: false, error: { recordId: question.id },
    });
  } finally {
    store.dispose();
    await repo.close();
  }
});
