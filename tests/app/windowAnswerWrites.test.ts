// @vitest-environment node
import { expect, test } from 'vitest';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import { convKey } from '../../src/app/conversationScope';
import type { Message } from '../../src/app/state';
import { windowCatalog } from '../../src/app/windowCatalog';
import { resultValue } from '../../src/domain/result';
import { deal, make } from './conversationsKit';

test('refuses stale replacement and an answer from another conversation', async () => {
  const { store, repo } = make();
  try {
    const dealId = await deal(store);
    const foreign = await deal(store, 'Foreign');
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'The question' }));
    const [questionId] = Object.keys(store.get().questions);
    resultValue(await store.dispatch(SetResponse, { dealId, questionId, response: 'Existing response' }));
    const question = () => store.get().questions[questionId];
    const conversation = convKey({ kind: 'deal', dealId });
    const other = convKey({ kind: 'deal', dealId: foreign });
    const answer: Message = {
      id: 'answer', at: question().updatedAt, role: 'ai', state: 'done', text: 'Shown answer',
      sources: [{ docId: 'report', doc: 'Report.pdf', loc: 'p. 1' }],
    };
    store.setThread(conversation, [answer]);
    store.setThread(other, [answer]);
    const input = { dealId, questionId, text: answer.text, sources: answer.sources ?? [], over: question().response };
    const base = { conversation, answerId: answer.id, linkedFinding: null };
    const request = { name: 'UseAsResponse', input, base } as const;
    const session = windowCatalog(store);
    const journal = await repo.list('op');
    expect(await session.dispatch({ ...request, base: { ...base, conversation: other } })).toMatchObject({ ok: false });
    store.setThread(conversation, [{ ...answer, text: 'Regenerated answer' }]);
    expect(await session.dispatch(request)).toMatchObject({ ok: false });
    store.setThread(conversation, [{ ...answer, sources: [] }]);
    expect(await session.dispatch(request)).toMatchObject({ ok: false });
    expect(await repo.list('op')).toEqual(journal);
    expect(question().response).toBe(input.over);
    store.setThread(conversation, [answer]);
    const outcome = resultValue(await session.dispatch(request));
    expect(outcome.kind).toBe('command');
    expect(question()).toMatchObject({ response: answer.text, provenance: { sources: answer.sources } });
    if (outcome.kind !== 'command') throw new Error('Expected a response write');
    expect((await store.undo(outcome.opId)).ok).toBe(true);
    expect(question().response).toBe(input.over);
  } finally {
    await store.quiesce();
  }
});
