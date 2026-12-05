// @vitest-environment node
import { shownAnswer } from './shownAnswerFixture';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { preview } from './recordCatalogFixture';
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
  const session = createCatalogSession(store, { kind: 'outside' });
  const request = shownAnswer(question(), conversation, answer);
  const approved = await preview(session, request);
  await update('Counsel filed the signed variation in the legal folder.');
  expect(await session.confirm(approved.receipt, { kind: 'approve' })).toMatchObject({ ok: false });
  expect(question().response).toBe('Counsel filed the signed variation in the legal folder.');
  const fresh = await preview(session, request);
  expect(await session.confirm(fresh.receipt, { kind: 'approve' })).toMatchObject({ ok: true });
  session.dispose();
});
