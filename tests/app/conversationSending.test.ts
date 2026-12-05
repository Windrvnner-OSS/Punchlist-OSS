// @vitest-environment node
import { applyShownAnswer, shownAnswer } from '../../src/app/shownAnswer';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { CreateFinding, DeleteFinding } from '../../src/app/commands/findings';
import { CreateQuestion, DeleteQuestion, SetResponse } from '../../src/app/commands/questions';
import {
  answerQuestionChoices, answerText, answerWasUsed, convKey, findingFromAnswer,
  questionFromAnswer, responseToReplace, scopeHash, scopeValid,
  type Scope,
} from '../../src/app/conversations';
import { initializeKeptText, saveKeptDrafts } from '../../src/app/keptText';
import { initialState, type Attachment, type Message } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { Deal, Question } from '../../src/domain/model';
import { fail, ok } from '../../src/domain/result';
import { KEPT_TEXT_KEY } from '../../src/ports';
import { answer, at, clock, id, instructions, sources, start } from './conversationSendingKit';
import { copyRecoveryDisk, holdRecoveryWrite, operationWrite, recoveryApp, recoveryDeal } from './recoveryKit';

const local = new MemoryLocal();
initializeKeptText(local);
const { answerCardDraft, saveAnswerFinding } = await import('../../src/app/answerDrafts');
afterEach(saveKeptDrafts);
it('builds answer actions with the original citation and replacement semantics, including undo', async () => {
  const { store, scope, dealId } = await start();
  await store.dispatch(CreateQuestion, { dealId, text: instructions[21] });
  const question = () => Object.values(store.get().questions)[0];
  const questionId = question().id;
  const response = 'The agreement covers the contracted capacity.\n\nReview the offtake finding.';
  expect(answerText(answer)).toBe(response);
  expect(questionFromAnswer(scope, answer, instructions[21])).toBe(instructions[21]);
  expect(questionFromAnswer({ kind: 'finding', dealId, findingId: id('f', 1) }, answer, '')).toBe(response);
  const finding = findingFromAnswer(answer);
  expect(finding).toMatchObject({ preview: response, title: 'The agreement covers the contracted capacity' });
  const sent = { text: finding.title, ws: 'Commercial' };
  const saved = await saveAnswerFinding(store, {
    dealId, text: finding.text, sources, draft: answerCardDraft(new Map(), answer.id, sent), sent,
    cancelled: () => false,
  });
  expect(saved).toMatchObject({ kind: 'saved', made: {
    body: ['The agreement covers the contracted capacity. [1]', 'Review the offtake finding.'], sources,
  } });

  store.setThread(convKey(scope), [answer]);
  const used = await applyShownAnswer(store, shownAnswer(question(), convKey(scope), answer));
  expect(answerWasUsed(question(), answer)).toBe(true);
  expect(question()).toMatchObject({ response, status: 'open', provenance: { origin: 'chat', sources } });
  if (!used.ok || used.value.kind !== 'command') throw new Error('Response was refused');
  expect((await store.undo(used.value.opId)).ok).toBe(true);
  expect(responseToReplace(question())).toBeNull();
  expect(answerWasUsed(question(), answer)).toBe(false);
});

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

it('counts open questions before applying the picker search', () => {
  const state = initialState();
  const dealId = id('d', 1);
  for (const [index, text] of instructions.entries()) {
    const questionId = id('q', index + 1);
    state.questions[questionId] = Question.parse({
      id: questionId, dealId, rev: 1, createdAt: at, updatedAt: at, n: index + 1, text,
      status: index % 2 === 0 ? 'open' : 'answered',
    });
  }
  const open = answerQuestionChoices(state, dealId, 'q120', false);
  const all = answerQuestionChoices(state, dealId, 'q120', true);
  expect(all.rows[0].n).toBe(120);
  expect(open.rows.map((q) => q.n)).not.toContain(120);
  expect(open.openCount).toBe(Math.ceil(instructions.length / 2));
  expect(all.openCount).toBe(open.openCount);
  expect(open.hasQuestions).toBe(true);
});
