// @vitest-environment node
import { applyShownAnswer, shownAnswer } from './shownAnswerFixture';
import { expect, it } from 'vitest';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import { convKey } from '../../src/app/conversations';
import { answer, instructions, start } from './conversationSendingKit';

it('requires replacement of the specific response the person confirmed', async () => {
  const { store, scope, dealId } = await start();
  await store.dispatch(CreateQuestion, { dealId, text: instructions[28] });
  const question = () => Object.values(store.get().questions)[0];
  const questionId = question().id;
  const update = (response: string) => store.dispatch(SetResponse, { dealId, questionId, response });
  await update('Counsel is checking the executed agreement.');
  const conversation = convKey(scope);
  store.setThread(conversation, [answer]);
  const approved = shownAnswer(question(), conversation, answer);
  expect(approved.input.over).toBe('Counsel is checking the executed agreement.');
  expect((await applyShownAnswer(store, { ...approved, input: { ...approved.input, over: '' } })).ok).toBe(false);
  await update('Counsel filed the signed variation in the legal folder.');
  expect((await applyShownAnswer(store, approved)).ok).toBe(false);
  expect(question().response).toBe('Counsel filed the signed variation in the legal folder.');
  expect((await applyShownAnswer(store, shownAnswer(question(), conversation, answer))).ok).toBe(true);
});
