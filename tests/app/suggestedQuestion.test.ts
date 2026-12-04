// @vitest-environment node
// The suggested open question under a chat answer is the one the model proposed when the answer finished (#1120);
// code picks the candidates and keeps one question per answer, the newest answer winning.
import { expect, it, vi } from 'vitest';
import {
  CreateQuestion, DeleteQuestion, EditQuestionField, SetQuestionStatus, SetResponse,
} from '../../src/app/commands/questions';
import { answerPickerTags, ask, convKey, type Scope } from '../../src/app/conversations';
import { suggestedCards, suggestedInPane } from '../../src/app/suggestedQuestion';
import type { Message } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { localConversations } from '../../src/app/threads';
import { windowCatalog } from '../../src/app/windowCatalog';
import { conversationLog } from '../../src/backend/conversationLog';
import { fail, ok } from '../../src/domain/result';
import type { AiService, ConversationStore } from '../../src/ports';
import { Mem } from '../adapters/memRepo';
import { val } from '../backend/reviewKit';
import { gate } from '../fixtures/gate';
import { deal, make } from './importKit';
import { runNoticeAction } from './runNoticeAction';

type Suggest = NonNullable<AiService['suggestQuestion']>;
/** the ids of the offered questions with these texts, as a stand-in model names them */
const named = (questions: { id: string; text: string }[], ...texts: string[]) =>
  questions.filter((q) => texts.includes(q.text)).map((q) => q.id);
const OPERATING = 'Confirm the operating assumption in the base case and where the technical advisor sets it.';
const INSURANCE = 'Provide the insurance certificates for the construction period.';
/** the operating answer shares many words with the operating question */
const ANSWER = 'The base case operating assumption follows the technical advisor, who sets it at 98% availability.';

async function fixture(suggest: Suggest, conversations?: (local: Store['services']['local']) => ConversationStore) {
  const { store: browser } = make();
  const services = browser.services;
  const store = conversations ? new Store({ ...services, conversations: conversations(services.local) }) : browser;
  const dealId = await deal(store);
  store.services.ai.answer = async () => ok({ text: ANSWER, sources: [] });
  store.services.ai.suggestQuestion = suggest;
  val(await store.dispatch(CreateQuestion, { dealId, text: INSURANCE }));
  val(await store.dispatch(CreateQuestion, { dealId, text: OPERATING }));
  const byText = (text: string) => Object.values(store.get().questions).find((q) => q.text === text)!;
  const scope: Scope = { kind: 'deal', dealId };
  const answers = () => (store.get().threads[convKey(scope)] ?? []).filter((m) => m.role === 'ai');
  const cards = (on = store) => suggestedCards(on.get(), convKey(scope)).cards;
  return { store, dealId, scope, byText, answers, cards };
}

it('dispatches the selected model proposal through the window catalog', async () => {
  const env = await fixture(async ({ questions }) => ok(named(questions, OPERATING)));
  const catalog = windowCatalog(env.store);
  const dispatch = vi.spyOn(catalog, 'dispatch');
  try {
    await ask(env.store, env.scope, 'What does the base case assume?');
    const [answer] = env.answers();
    const question = env.byText(OPERATING);
    expect(dispatch).toHaveBeenCalledWith({
      name: 'KeepSuggestionProposal',
      input: {
        conversation: convKey(env.scope), answerId: answer.id, answer: ANSWER,
        questionId: question.id, text: OPERATING, order: 0,
      },
    });
    expect(env.cards().get(answer.id)?.map(({ question }) => question.id)).toEqual([question.id]);
  } finally {
    dispatch.mockRestore();
  }
});

it('keeps a proposal from an admitted answer while the Store drains', async () => {
  const started = gate<void>();
  const finish = gate<void>();
  const env = await fixture(async ({ questions }) => {
    started.resolve();
    await finish.promise;
    return ok(named(questions, OPERATING));
  });
  const asking = ask(env.store, env.scope, 'What does the base case assume?');
  await started.promise;
  const drained = env.store.quiesce();
  finish.resolve();
  await asking;
  await drained;
  const [answer] = env.answers();
  const question = env.byText(OPERATING);
  const saved = val(await localConversations(env.store.services.local).loadSuggested());
  expect(saved[convKey(env.scope)]).toEqual([
    { answer: answer.id, question: question.id, text: question.text, proposed: true, order: 0 },
  ]);
});

it('restores the exact proposal under its answer in a new Store', async () => {
  const env = await fixture(async ({ questions }) => ok(named(questions, OPERATING)));
  await ask(env.store, env.scope, 'What does the base case assume?');
  const [answer] = env.answers();
  const question = env.byText(OPERATING);
  const second = new Store(env.store.services);
  await second.boot();
  await second.loadDeal(env.dealId);
  val(await second.conversationsRestored());
  expect([...env.cards(second).keys()]).toEqual([answer.id]);
  expect(env.cards(second).get(answer.id)).toMatchObject([{ question: { id: question.id } }]);
  expect(val(await localConversations(second.services.local).loadSuggested())).toEqual({
    [convKey(env.scope)]: [{ answer: answer.id, question: question.id, text: question.text, proposed: true, order: 0 }],
  });
});

it.each(['browser reload', 'two-PC fold'])('keeps the model’s proposal order after a %s', async (mode) => {
  const shared = new Mem();
  const pc = (installId: string) => conversationLog({
    shared, local: new Mem(), installId, user: () => 'reader',
  });
  const onDesktop = mode === 'two-PC fold';
  const model: Suggest = async ({ questions }) => ok(questions.map(({ id }) => id).sort().reverse());
  const env = await fixture(model, onDesktop ? () => pc('office') : undefined);
  await ask(env.store, env.scope, 'What does the base case assume?');
  const [answer] = env.answers();
  const expected = [env.byText(OPERATING).id, env.byText(INSURANCE).id];
  const home = onDesktop ? pc('home') : undefined;
  if (home) {
    val(await home.saveSuggested(convKey(env.scope), {
      answer: answer.id, question: expected[0], text: OPERATING, verdict: { verdict: 'yes', why: 'Confirmed.' },
    }));
  }
  const second = new Store({ ...env.store.services, conversations: home });
  await second.boot();
  await second.loadDeal(env.dealId);
  val(await second.conversationsRestored());
  expect(env.cards(second).get(answer.id)?.map(({ question }) => question.id)).toEqual(expected);
});

it.each(['replaced answer', 'changed person'])('discards a late proposal after a %s', async (change) => {
  const entered = gate<void>();
  const held = gate<void>();
  const env = await fixture(async ({ questions }) => {
    entered.resolve();
    await held.promise;
    return ok(named(questions, OPERATING));
  });
  const asking = ask(env.store, env.scope, 'What does the base case assume?');
  try {
    await entered.promise;
    const key = convKey(env.scope);
    const original = env.store.get().threads[key];
    if (change === 'replaced answer') {
      env.store.setThread(key, original.map((message) =>
        message.role === 'ai' ? { ...message, text: 'The base case is still being revised.' } : message));
    } else {
      const session = env.store.services.session;
      const previous = val(await session.load());
      vi.spyOn(session, 'load').mockResolvedValue(ok({
        ...previous, user: { ...previous.user, name: 'replacement.account' },
      }));
      await env.store['reloadSession']();
      val(await env.store.conversationsRestored());
      expect(env.store.get().threads[key]).toEqual(original);
    }
  } finally {
    held.resolve();
    await asking;
  }
  expect(env.cards().size).toBe(0);
  expect(val(await localConversations(env.store.services.local).loadSuggested())).toEqual({});
});

it('retries all exact proposals after a local refusal and a reload', async () => {
  const env = await fixture(async ({ questions }) => ok(questions.map(({ id }) => id)));
  const local = env.store.services.local;
  const write = local.write.bind(local);
  const refusal = vi.spyOn(local, 'write').mockImplementation((key, value) => key === 'threadsSuggested'
    ? fail({ kind: 'storageFull', message: 'Browser storage is full' }) : write(key, value));
  await ask(env.store, env.scope, 'What does the base case assume?');
  const [answer] = env.answers();
  const key = convKey(env.scope);
  expect(val(await localConversations(local).loadSuggested())).toEqual({});
  val(await env.store.loadConversations());
  expect(env.cards().get(answer.id)?.map(({ question }) => question.id)).toEqual(
    [INSURANCE, OPERATING].map((text) => env.byText(text).id),
  );
  const notice = env.store.get().ui.toasts.find(({ text }) => text.startsWith('Conversation not saved'));
  expect(notice).toMatchObject({ sticky: true, action: { label: 'Retry' } });
  refusal.mockRestore();
  val(await runNoticeAction(env.store, notice?.action));
  const expected = [INSURANCE, OPERATING].map((text, order) => ({
    answer: answer.id, question: env.byText(text).id, text, proposed: true, order,
  }));
  expect(val(await localConversations(local).loadSuggested())).toEqual({ [key]: expected });
});

it('publishes a proposal committed on this PC while the shared folder is unavailable', async () => {
  const env = await fixture(async ({ questions }) => ok(named(questions, OPERATING)), (local) => {
    const port = localConversations(local);
    return {
      ...port,
      async saveSuggested(key, entry) {
        val(await port.saveSuggested(key, entry));
        return { ...fail({ kind: 'unreachable', message: 'Folder unavailable' }), keptLocally: true };
      },
    };
  });
  await ask(env.store, env.scope, 'What does the base case assume?');
  expect(env.cards().size).toBe(1);
  expect(env.store.get().ui.toasts).toContainEqual(expect.objectContaining({
    text: expect.stringContaining('It is kept on this PC'), sticky: true, action: undefined,
  }));
});

it('suggests the question the model named, given the open questions by id and text only', async () => {
  const asked: Parameters<Suggest>[0][] = [];
  const env = await fixture(async (input) => {
    asked.push(input);
    return ok(named(input.questions, OPERATING));
  });
  await ask(env.store, env.scope, 'What does the base case assume?');
  const [answer] = env.answers();
  expect([...env.cards().keys()]).toEqual([answer.id]);
  expect(env.cards().get(answer.id)).toMatchObject([{ question: { id: env.byText(OPERATING).id } }]);
  expect(asked).toEqual([{
    dealId: env.dealId, answer: ANSWER,
    questions: [INSURANCE, OPERATING].map((text) => ({ id: env.byText(text).id, text })),
  }]);
});

it('no proposal, a place out of range, or a failed call gives no card, however many words they share', async () => {
  for (const reply of [ok([]), ok(['q_not_offered']), fail({ kind: 'failed' as const, message: 'no' })]) {
    const env = await fixture(async () => reply);
    await ask(env.store, env.scope, 'What does the base case assume?');
    expect(env.cards().size).toBe(0);
    // a failed call is not saved as a verdict of its own
    expect(env.store.get().suggested).toEqual({});
  }
});

it('offers each question under the newest answer that proposed it, and never one already answered here', async () => {
  const env = await fixture(async ({ questions }) => ok(named(questions, OPERATING)));
  await ask(env.store, env.scope, 'What does the base case assume?');
  await ask(env.store, env.scope, 'And who sets it?');
  const [first, second] = env.answers();
  const operating = env.byText(OPERATING);
  expect([...env.cards().keys()]).toEqual([second.id]);
  expect(env.cards().get(second.id)).toMatchObject([{ question: { id: operating.id } }]);
  val(await windowCatalog(env.store).dispatch({
    name: 'DismissSuggestion',
    input: { conversation: convKey(env.scope), answerId: second.id, questionId: operating.id },
  }));
  expect(env.cards().size).toBe(0);
  val(await env.store.dispatch(SetResponse, { dealId: env.dealId, questionId: operating.id, response: ANSWER }));
  expect(env.cards().size).toBe(0);
  expect(env.store.get().suggested[convKey(env.scope)]).toContainEqual({
    answer: first.id, question: operating.id, text: OPERATING, proposed: true, order: 0,
  });
});

it('a question answered by this conversation is not offered to the model again', async () => {
  const asked: string[][] = [];
  const env = await fixture(async ({ questions }) => {
    asked.push(questions.map((q) => q.text));
    return ok([]);
  });
  // the response is word for word the answer the conversation is about to give
  const operating = env.byText(OPERATING);
  val(await env.store.dispatch(SetResponse, { dealId: env.dealId, questionId: operating.id, response: ANSWER }));
  await ask(env.store, env.scope, 'What does the base case assume?');
  expect(asked).toEqual([[INSURANCE]]);
});

it('a question edited to another meaning while the call is pending, or after it, is not suggested', async () => {
  const LOCKUP = 'Which lock-up ratio was agreed in the credit agreement draft?';
  for (const when of ['pending', 'after'] as const) {
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const env = await fixture(async (input) => {
      if (when === 'pending') await gate;
      return ok(named(input.questions, OPERATING));
    });
    const q = env.byText(OPERATING);
    const edit = () => env.store.dispatch(EditQuestionField, {
      dealId: env.dealId, questionId: q.id, field: 'text', value: LOCKUP,
    });
    const asking = ask(env.store, env.scope, 'What does the base case assume?');
    if (when === 'pending') {
      await new Promise((resolve) => setTimeout(resolve, 20));
      val(await edit());
      release();
    }
    await asking;
    if (when === 'after') {
      expect(env.cards().size).toBe(1);
      val(await edit());
    }
    expect(env.store.get().questions[q.id].text).toBe(LOCKUP);
    expect(env.cards().size).toBe(0);
    // a stale proposal is dropped when the reply arrives, never kept to be hidden later
    if (when === 'pending') expect(env.store.get().suggested).toEqual({});
  }
});

it('a question closed or deleted while the call is pending, or after it, is not suggested', async () => {
  for (const change of ['closed', 'deleted'] as const) {
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const env = await fixture(async (input) => {
      await gate;
      return ok(named(input.questions, OPERATING));
    });
    const q = env.byText(OPERATING);
    const asking = ask(env.store, env.scope, 'What does the base case assume?');
    await new Promise((resolve) => setTimeout(resolve, 20));
    val(change === 'closed'
      ? await env.store.dispatch(SetQuestionStatus, { dealId: env.dealId, questionId: q.id, status: 'closed' })
      : await env.store.dispatch(DeleteQuestion, { dealId: env.dealId, questionId: q.id }));
    release();
    await asking;
    expect(env.cards().size).toBe(0);
    expect(env.store.get().suggested).toEqual({});
  }
});

it('edited back to the same text, the proposal holds again; a dismissal stays by answer and question', async () => {
  const env = await fixture(async (input) => ok(named(input.questions, OPERATING)));
  await ask(env.store, env.scope, 'What does the base case assume?');
  const [answer] = env.answers();
  const q = env.byText(OPERATING);
  const edit = (value: string) => env.store.dispatch(EditQuestionField, {
    dealId: env.dealId, questionId: q.id, field: 'text', value,
  });
  val(await edit('Which lock-up ratio was agreed?'));
  expect(env.cards().size).toBe(0);
  val(await edit(OPERATING));
  expect(env.cards().get(answer.id)?.map(({ question }) => question.id)).toEqual([q.id]);
  // put away, then reworded and put back: it was put away for this answer and question, so it stays away
  val(await windowCatalog(env.store).dispatch({
    name: 'DismissSuggestion', input: { conversation: convKey(env.scope), answerId: answer.id, questionId: q.id },
  }));
  val(await edit('Which lock-up ratio was agreed?'));
  val(await edit(OPERATING));
  expect(env.cards().size).toBe(0);
});

it('every question the model named is suggested under the answer, each with its own freshness', async () => {
  const env = await fixture(async ({ questions }) => ok(questions.map((q) => q.id)));
  await ask(env.store, env.scope, 'What does the base case assume?');
  const [answer] = env.answers();
  const both = [env.byText(INSURANCE).id, env.byText(OPERATING).id];
  expect(env.cards().get(answer.id)?.map(({ question }) => question.id)).toEqual(both);
  // one is edited to another meaning: only the other is still offered
  val(await env.store.dispatch(EditQuestionField, {
    dealId: env.dealId, questionId: both[0], field: 'text', value: 'When does the EPC guarantee expire?',
  }));
  expect(env.cards().get(answer.id)?.map(({ question }) => question.id)).toEqual([both[1]]);
});

let unofferedId = '';
it('an id the model names that was not offered is not suggested, though that question is open', async () => {
  const env = await fixture(async ({ questions }) => ok([...named(questions, OPERATING), unofferedId]));
  val(await env.store.dispatch(CreateQuestion, { dealId: env.dealId, text: 'Which permits are open?' }));
  const q = Object.values(env.store.get().questions).find((x) => x.text === 'Which permits are open?')!;
  unofferedId = q.id;
  // its response is word for word the answer about to be given, so it is not offered to the model again
  val(await env.store.dispatch(SetResponse, { dealId: env.dealId, questionId: q.id, response: ANSWER }));
  await ask(env.store, env.scope, 'What does the base case assume?');
  const [answer] = env.answers();
  expect(env.cards().get(answer.id)?.map(({ question }) => question.id)).toEqual([env.byText(OPERATING).id]);
  // the id that was not offered is never kept
  expect(env.store.get().suggested[convKey(env.scope)].map((entry) => entry.question)).toEqual([
    env.byText(OPERATING).id,
  ]);
});

it('an id named twice is kept once', async () => {
  const env = await fixture(async ({ questions }) => {
    const operating = named(questions, OPERATING);
    return ok([...operating, ...operating]);
  });
  await ask(env.store, env.scope, 'What does the base case assume?');
  const [answer] = env.answers();
  expect(env.store.get().suggested[convKey(env.scope)]).toEqual([
    { answer: answer.id, question: env.byText(OPERATING).id, text: OPERATING, proposed: true, order: 0 },
  ]);
});

it('supplies resolved cards in the order the model proposed them', async () => {
  const env = await fixture(async ({ questions }) =>
    ok([...named(questions, INSURANCE), ...named(questions, OPERATING)]));
  await ask(env.store, env.scope, 'What do we need to confirm?');
  const [answer] = env.answers();
  const { cards } = suggestedCards(env.store.get(), convKey(env.scope));
  expect(cards.get(answer.id)?.map(({ question }) => question)).toEqual([
    env.byText(INSURANCE), env.byText(OPERATING),
  ]);
});

it('supplies no cards when the conversation has no deal available', async () => {
  const env = await fixture(async ({ questions }) => ok(named(questions, OPERATING)));
  await ask(env.store, env.scope, 'What is the operating assumption?');
  const state = env.store.get();
  const withoutDeal = { ...state, deals: {} };
  expect(suggestedCards(withoutDeal, convKey(env.scope)).cards.size).toBe(0);
  expect(suggestedCards(state, 'all').cards.size).toBe(0);
});

it('offers question-picker tags in status and response order', async () => {
  const env = await fixture(async () => ok([]));
  const question = env.byText(OPERATING);
  expect(answerPickerTags({ ...question, status: 'answered', response: ANSWER })).toEqual(['Answered']);
  expect(answerPickerTags({ ...question, status: 'closed', response: ANSWER })).toEqual(['Closed', 'Has a response']);
  expect(answerPickerTags({ ...question, status: 'closed', response: '  ' })).toEqual(['Closed']);
  expect(answerPickerTags({ ...question, status: 'open', response: ANSWER })).toEqual(['Has a response']);
  expect(answerPickerTags({ ...question, status: 'open', response: '' })).toEqual([]);
});

it('opens the suggested question with the exact completed message', async () => {
  const env = await fixture(async () => ok([]));
  const question = env.byText(OPERATING);
  const answer: Message = { id: 'answer', role: 'ai', state: 'done', text: ANSWER, at: question.createdAt };
  const another = { ...answer, id: 'other' };
  const pending: Message = { ...answer, state: 'pending' };
  const resolve = (thread: Message[], questionId = question.id) =>
    suggestedInPane(env.store.get(), thread, questionId, answer.id);
  expect(resolve([another, answer])).toEqual({ question, answer });
  expect(resolve([another, pending])).toEqual({ question, answer: undefined });
  expect(resolve([another])).toEqual({ question, answer: undefined });
  expect(resolve([answer], 'q_missing')).toEqual({ question: undefined, answer });
});
