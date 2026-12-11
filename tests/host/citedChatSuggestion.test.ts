import { expect, it } from 'vitest';
import { CreateQuestion } from '../../src/app/commands/questions';
import { convKey } from '../../src/app/conversationScope';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { dealQuestions } from '../../src/app/state';
import { ok, resultValue } from '../../src/domain/result';
import { sessionReply } from '../../src/host/catalogPeer';
import { ask } from '../app/conversationFixtures';
import { deal, make } from '../app/conversationsKit';

it('hides a suggestion through the host catalog when the cited answer is used verbatim', async () => {
  const answer = 'The agreement sets the ratio at 1.25x. [1]';
  const sources = [{ doc: 'Credit Agreement.pdf', loc: 'p. 1', docId: 'doc_credit' }];
  const { store } = make({
    ai: {
      answer: async () => ok({ text: answer, sources }),
      suggestQuestion: async ({ questions }) => ok(questions.map(({ id }) => id)),
    },
  });
  const dealId = await deal(store);
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Confirm the lock-up ratio.' }));
  const [question] = dealQuestions(store.get(), dealId);
  const scope = { kind: 'deal', dealId } as const;
  const conversation = convKey(scope);
  await ask(store, scope, 'What is the ratio?');
  const [, reply] = store.get().threads[conversation];
  expect(reply).toMatchObject({ role: 'ai', state: 'done', text: answer });

  const session = createCatalogSession(store);
  const dispatch = async (name: string, input: object) => {
    const result = await sessionReply(session, 'catalog.dispatch', { name, input });
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  };
  const read = () => dispatch('ReadSuggestions', { conversation });
  try {
    expect(await read()).toMatchObject({ kind: 'action', data: {
      [reply.id]: [{ questionId: question.id, visible: true, putAway: false }],
    } });
    await dispatch('UseAsResponse', { dealId, questionId: question.id, text: reply.text, sources });
    expect(store.get().questions[question.id].response).toBe(answer);
    expect(await read()).toMatchObject({ kind: 'action', data: {
      [reply.id]: [{ questionId: question.id, visible: false, putAway: false }],
    } });
  } finally {
    session.dispose();
    store.dispose();
  }
});
