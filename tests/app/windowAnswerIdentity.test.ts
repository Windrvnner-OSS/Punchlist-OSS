// @vitest-environment node
import { expect, test } from 'vitest';
import { CreateFinding } from '../../src/app/commands/findings';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import { convKey } from '../../src/app/conversationScope';
import { shownAnswer } from '../../src/app/shownAnswer';
import { windowCatalog } from '../../src/app/windowCatalog';
import { resultValue } from '../../src/domain/result';
import { ELSEWHERE } from '../adapters/memRepo';
import { deal, make } from './conversationsKit';

test('a changed linked finding refuses the shown answer, while a fresh duplicate writes just once', async () => {
  const { store, repo } = make();
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Finding', workstream: 'Legal' }));
    const [findingId] = Object.keys(store.get().findings);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What was signed?' }));
    const [questionId] = Object.keys(store.get().questions);
    resultValue(await store.dispatch(SetResponse, { dealId, questionId, response: 'Prior response' }));
    const question = store.get().questions[questionId];
    const conversation = convKey({ kind: 'deal', dealId });
    const answer = {
      id: 'answer', at: question.updatedAt, role: 'ai' as const, state: 'done' as const, text: 'Shown answer',
      sources: [{ docId: 'agreement', doc: 'Agreement.pdf', loc: 'p. 1' }],
    };
    store.setThread(conversation, [answer]);
    const stale = shownAnswer(question, conversation, answer);
    repo.peer.change('question', questionId, { ...question, linkedFinding: findingId }, ELSEWHERE);
    resultValue(await repo.sync());
    const before = await repo.list('op');
    const catalog = windowCatalog(store);
    expect(await catalog.dispatch(stale)).toMatchObject({
      ok: false, error: { message: 'The question’s finding changed' },
    });
    expect(await repo.list('op')).toEqual(before);
    expect(store.get().findings[findingId].updated).toBe(false);

    const request = shownAnswer(store.get().questions[questionId], conversation, answer);
    const first = catalog.dispatch(request);
    const second = catalog.dispatch(request);
    const outcome = resultValue(await first);
    await second;
    if (outcome.kind !== 'command') throw new Error('Expected a response write');
    const writes = Object.values(store.get().ops).filter((op) => op.command === 'UseAsResponse');
    expect(writes).toMatchObject([{ state: 'succeeded', idempotencyKey: 'use-answer' }]);
    expect(store.get().questions[questionId]).toMatchObject({
      response: answer.text, linkedFinding: findingId, provenance: { sources: answer.sources },
    });
    expect(await store.undo(outcome.opId)).toMatchObject({ ok: true });
    expect(store.get().questions[questionId].response).toBe('Prior response');
  } finally {
    await store.quiesce();
  }
});
