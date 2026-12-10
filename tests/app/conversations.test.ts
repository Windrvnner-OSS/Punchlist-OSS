import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { prepareImport, questionsSheet, suggestMapping } from '../../src/domain/importExport';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { ask } from './conversationFixtures';
import { applyShownAnswer, shownAnswer } from './shownAnswerFixture';
import { describe, it, expect, onTestFinished, vi } from 'vitest';
import { deferred } from '../fixtures/deferred';
import { disk } from '../adapters/memRepo';
import { MemoryLocal } from '../adapters/local';
import { mockAi, mockFirstPass } from '../adapters/mocks';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion, SetResponse, UseAsResponse } from '../../src/app/commands/questions';
import { CreateFinding } from '../../src/app/commands/findings';
import { convKey, answerText, type Scope } from '../../src/app/conversations';
import { checkedOffer } from '../../src/app/answerOffer';
import { dealFindings, type Message } from '../../src/app/state';
import type { AiService, Loaded } from '../../src/ports';
import { ok, resultValue } from '../../src/domain/result';
import type { SuggestedEntry } from '../../src/domain/suggested';
import { deal, make } from './conversationsKit';
import { dealList } from '../backend/dealList';
import { qid, val } from '../backend/reviewKit';
import { proposeQuestion, suggestedCards } from '../../src/app/suggestedQuestion';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** the operating question, and a stand-in model that proposes it under every answer while it is open (#1120) */
const OPERATING = 'Confirm the operating assumption in the base case, and whether the technical advisor and the'
  + ' information memorandum agree.';
const proposing = (text: string): Partial<AiService> => ({
  suggestQuestion: async ({ questions }) => ok(questions.filter((q) => q.text === text).map((q) => q.id)),
});

describe('conversations', () => {
  it('asked before the models have loaded (just after a sign-in, say), the question goes to the person’s default or the standard tier, never with no model', async () => {
    const models: string[] = [];
    const { store } = make({ ai: { answer: async (i) => { models.push(i.model); return ok({ text: 'It is 1.25x.', sources: [] }); } } });
    const dealId = await deal(store);
    (store as unknown as { set: (x: unknown) => void }).set({ ...store.get(), models: [], model: '' });   // as after a start with nobody signed in
    await ask(store, { kind: 'deal', dealId }, 'lock-up');
    (store as unknown as { set: (x: unknown) => void }).set({ ...store.get(), prefs: { ...store.get().prefs, model: 'thorough' } });   // a default the person chose is kept
    await ask(store, { kind: 'deal', dealId }, 'and the test date?');
    expect(models).toEqual(['standard', 'thorough']);
  });
  it('follows the chat agent’s steps while it works, and keeps them with the answer, also across a restart', async () => {
    const local = new MemoryLocal(); const kv = disk(); let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const steps = { steps: [{ kind: 'search' as const, text: 'Searched documents, findings and Q&A for “lock-up”', result: '', done: false }], ms: 900 };
    const asked: string[] = [];
    const ai: Partial<AiService> = {
      answer: async () => {
        await gate;
        return ok({ text: 'It is 1.25x.', sources: [], research: {
          steps: [{ ...steps.steps[0], done: true, result: '3 listed · 1 opened · 0 passages' }],
          ms: 1800,
        } });
      },
      research: async (runId) => { asked.push(runId); return ok(steps); },
    };
    const { store } = make({ kv, local, ai }); const dealId = await deal(store); const scope: Scope = { kind: 'deal', dealId };
    // the poll's 700 ms waits run on a test clock: only setTimeout is faked, from here to the end of the case (#101)
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const p = ask(store, scope, 'lock-up'); await vi.advanceTimersByTimeAsync(800);
    const pending = store.get().threads[convKey(scope)][1]; expect(pending.state).toBe('pending');
    expect(asked[0]).toBe(pending.id); expect(store.get().ui.researching[pending.id]).toEqual(steps);   // asked by the pending message's id, and shown
    release(); await p;
    const done = store.get().threads[convKey(scope)][1]; expect(done.research?.steps[0]).toMatchObject({ done: true, result: '3 listed · 1 opened · 0 passages' }); expect(store.get().ui.researching).toEqual({});
    // and no longer asked once answered
    const n = asked.length; await vi.advanceTimersByTimeAsync(800); expect(asked.length).toBe(n);
    // the restart runs on real time
    vi.useRealTimers();
    const again = make({ kv, local }); await again.store.boot(); expect(again.store.get().threads[convKey(scope)][1].research?.ms).toBe(1800);
  });

  it('carries on the model service’s conversation: the last answer’s goes with the next question, and the new one is kept, also across a restart', async () => {
    const local = new MemoryLocal(); const kv = disk(); const given: unknown[] = []; let n = 0;
    const ai: Partial<AiService> = {
      answer: async (i) => {
        given.push(i.thread);
        n++;
        const opened = [{ dealId: 'd', docId: 'x', listed: true }];
        const thread = {
          id: 'conv_1', model: i.model, tokens: 100 * n, opened, questions: ['q_1'], listedHandles: ['doc_unread'],
        };
        return ok({ text: `Answer ${n}`, sources: [], thread });
      },
    };
    const { store } = make({ kv, local, ai }); const dealId = await deal(store); const scope: Scope = { kind: 'deal', dealId };
    await ask(store, scope, 'first'); await ask(store, scope, 'second');
    expect(given[0]).toBeUndefined();
    expect(given[1]).toMatchObject({ id: 'conv_1', tokens: 100, questions: ['q_1'], listedHandles: ['doc_unread'] });
    const again = make({ kv, local });
    await again.store.boot();
    const saved = again.store.get().threads[convKey(scope)][3].thread;
    expect(saved).toMatchObject({ id: 'conv_1', tokens: 200, questions: ['q_1'], listedHandles: ['doc_unread'] });
  });

  it('two windows asking in one conversation keep both questions and both answers', async () => {
    const local = new MemoryLocal();
    const kv = disk();
    const entered = deferred<void>();
    const requests = ['Asked in window A', 'Asked in window B'];
    const gates = new Map(requests.map((message) => [message, deferred<void>()]));
    const seen: string[] = [];
    const slow: Partial<AiService> = { answer: async ({ message }) => {
      seen.push(message);
      if (seen.length === 2) entered.resolve();
      await gates.get(message)!.promise;
      return ok({ text: `Answer to: ${message}`, sources: [] });
    } };
    const { store: a, repo } = make({ kv, local, ai: slow });
    const dealId = await deal(a);
    await mockFirstPass(repo, dealId);
    const { store: b } = make({ kv, local, ai: slow, repo });
    await b.boot();
    const scope: Scope = { kind: 'deal', dealId, conv: 'c1' };
    const pa = ask(a, scope, requests[0]);
    const pb = ask(b, scope, requests[1]);
    const completion = Promise.allSettled([pa, pb]);
    try {
      await entered.promise;
      expect(seen).toEqual(requests);
      gates.get(requests[0])!.resolve();
      await pa;
    } finally {
      for (const gate of gates.values()) gate.resolve();
      await completion;
    }
    await pb;
    const { store: c } = make({ kv, local });
    await c.boot();
    const th = c.get().threads[convKey(scope)].map((m) => `${m.role}:${m.state}:${m.text}`);
    expect(th).toEqual(['me:done:Asked in window A', 'ai:done:Answer to: Asked in window A', 'me:done:Asked in window B', 'ai:done:Answer to: Asked in window B']);
  });

  it('the deal is the boundary: an answer on one deal never cites another deal’s documents', async () => {
    const { store, repo } = make(); const a = await deal(store, 'Datum');
    await store.dispatch(CreateDeal, { name: 'Empty', folders: [] }); const b = Object.values(store.get().deals).find((d) => d.name === 'Project Empty')!.id;
    await mockFirstPass(repo, a);
    await sleep(20);
    await ask(store, { kind: 'deal', dealId: b }, 'What supports the lock-up ratio?');
    const m = store.get().threads[convKey({ kind: 'deal', dealId: b })][1];
    expect(m.sources ?? []).toEqual([]); expect(m.text).toMatch(/Nothing in the documents/);
  });

  it('an answer pending when the session ended is shown as failed on the next start', async () => {
    const local = new MemoryLocal(); const kv = disk();
    const { store } = make({ kv, local, ai: { answer: () => new Promise(() => {}) } }); const dealId = await deal(store);
    void ask(store, { kind: 'deal', dealId }, 'never answered'); await sleep(5);
    const { store: s2 } = make({ kv, local }); await s2.boot();
    expect(s2.get().threads[convKey({ kind: 'deal', dealId })][1].state).toBe('failed');
  });

  it('use as response records the text with chat provenance and leaves the status for a person ' +
    '', async () => {
    const { store } = make(); const dealId = await deal(store);
    await store.dispatch(CreateQuestion, { dealId, text: 'Please confirm.' }); const q = Object.values(store.get().questions)[0];
    const r = await store.dispatch(UseAsResponse, { dealId, questionId: q.id, text: 'Confirmed in the IM.', sources: [{ doc: 'IM.pdf', loc: 'p. 2', docId: 'doc_im' }] });
    expect(r.ok).toBe(true);
    expect(store.get().questions[q.id]).toMatchObject({ response: 'Confirmed in the IM.', status: 'open' });
    expect(store.get().questions[q.id].provenance?.origin).toBe('chat');
    await store.undo((r as any).value.opId);
    expect(store.get().questions[q.id].response).toBe('');
  });
  it('a typed response leaves the status for a person too, with no responder or date filled in ' +
    '', async () => {
    const { store } = make(); const dealId = await deal(store);
    await store.dispatch(CreateQuestion, { dealId, text: 'Please confirm.' }); const q = Object.values(store.get().questions)[0];
    expect((await store.dispatch(SetResponse, { dealId, questionId: q.id, response: 'Confirmed.' })).ok).toBe(true);
    expect(store.get().questions[q.id]).toMatchObject({ response: 'Confirmed.', status: 'open', respondedBy: '', responded: '' });
  });
  it('suggests an open question under the newest answer that may address it, and only a person uses it', async () => {
    const { store, repo } = make({ ai: proposing(OPERATING) });
    const dealId = await deal(store);
    await mockFirstPass(repo, dealId);
    await sleep(20);
    await store.loadDeal(dealId);
    await store.dispatch(CreateQuestion, { dealId, text: 'Confirm the operating assumption in the base case, and whether the technical advisor and the information memorandum agree.' });
    await store.dispatch(CreateQuestion, { dealId, text: 'Provide the insurance certificates.' });
    const q = Object.values(store.get().questions).find((x) => x.n === 1)!;
    const scope: Scope = { kind: 'deal', dealId };
    await ask(store, scope, 'What are the three biggest issues?'); await ask(store, scope, 'Which of these would hold up financial close?');
    const key = convKey(scope);
    const [, first, , second] = store.get().threads[key];
    const cards = suggestedCards(store.get(), key).cards;
    expect([...cards.keys()]).toEqual([second.id]);
    expect(cards.get(second.id)).toMatchObject([{ question: { id: q.id } }]);
    const questionKey = convKey({ kind: 'question', dealId, questionId: q.id });
    expect(suggestedCards(store.get(), questionKey).cards.size).toBe(0);
    expect(store.get().questions[q.id].response).toBe('');                         // suggesting changes nothing
    await applyShownAnswer(store, shownAnswer(q, convKey(scope), second));
    expect(store.get().questions[q.id]).toMatchObject({ response: answerText(second), status: 'open' });
    expect(suggestedCards(store.get(), key).cards.size).toBe(0);
    expect(first.text).toMatch(/\{[^|}]+\|f_/);                                   // the first answer names findings: links leave as words
    expect(answerText(first)).not.toMatch(/[{}|]|f_[0-9A-Z]{26}/);
  });
  it('hides a suggestion when the cited chat answer is used verbatim as the response', async () => {
    const text = 'It is 1.25x. [1]';
    const sources = [{ doc: 'Credit Agreement.pdf', loc: 'p. 1', docId: 'doc_credit' }];
    const { store } = make({
      ai: { ...proposing(OPERATING), answer: async () => ok({ text, sources }) },
    });
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: OPERATING }));
    const scope: Scope = { kind: 'deal', dealId };
    const key = convKey(scope);
    await ask(store, scope, 'What is the lock-up?');
    const [, answer] = store.get().threads[key];
    expect(suggestedCards(store.get(), key).kept[answer.id]).toMatchObject([{ visible: true }]);

    const q = Object.values(store.get().questions).find((row) => row.text === OPERATING)!;
    resultValue(await store.dispatch(UseAsResponse, { dealId, questionId: q.id, text, sources }));
    expect(store.get().questions[q.id]).toMatchObject({ response: text, status: 'open' });
    expect(suggestedCards(store.get(), key).kept[answer.id]).toMatchObject([{ visible: false, putAway: false }]);
  });
  it('a question whose response differs from an answer only by a space is still suggested for it', async () => {
    const { store, repo } = make({ ai: proposing(OPERATING) });
    const dealId = await deal(store);
    await mockFirstPass(repo, dealId);
    await sleep(20);
    await store.loadDeal(dealId);
    await store.dispatch(CreateQuestion, { dealId, text: OPERATING });
    const q = Object.values(store.get().questions)[0];
    const scope: Scope = { kind: 'deal', dealId };
    await ask(store, scope, 'Which of these would hold up financial close?');
    const answer = store.get().threads[convKey(scope)][1];
    await store.dispatch(SetResponse, { dealId, questionId: q.id, response: `${answerText(answer)} ` });
    const cards = suggestedCards(store.get(), convKey(scope)).cards;
    expect([...cards.keys()]).toEqual([answer.id]);
    expect(cards.get(answer.id)).toMatchObject([{ question: { id: q.id } }]);
  });
  it('restores 2,500 proposal pairs across 100 answers and a 2,400-question deal', async () => {
    const { store, kv, local } = make();
    const dealId = await deal(store);
    const scope = { kind: 'deal', dealId, conv: 'cduediligence' } as const;
    const key = convKey(scope);
    const loadedAt = '2026-12-04T11:00:00.000Z';
    const questions = dealList().items.map((text, index) => ({
      id: qid(index + 1), dealId, n: index + 1, text, rev: 0, createdAt: loadedAt, updatedAt: loadedAt,
    }));
    expect(questions).toHaveLength(2400);
    const messages = Array.from({ length: 100 }, (_, index): Message[] => {
      const at = new Date(Date.UTC(2026, 11, 4, 12, index)).toISOString();
      const topic = questions[index * 24].text;
      return [
        { id: `ask-${index}`, role: 'me', state: 'done', at, text: `What support is available? ${topic}` },
        { id: `answer-${index}`, role: 'ai', state: 'done', at, text: `The deal folder provides support. ${topic}` },
      ];
    }).flat();
    const entries = Array.from({ length: 2500 }, (_, index): SuggestedEntry => {
      const answerIndex = Math.floor(index / 25);
      const order = index % 25;
      const question = questions[(answerIndex * 24 + order) % questions.length];
      return { answer: `answer-${answerIndex}`, question: question.id, text: question.text, proposed: true, order };
    });
    val(local.write('threads', { [key]: messages }));
    val(local.write('threadsSuggested', { [key]: entries }));

    const { store: reopened, repo } = make({ kv, local });
    const loaded: Loaded[] = questions.map((data) => ({
      kind: 'question', id: data.id, rev: 0,
      envelope: { schema: 1, kind: 'question', rev: 0, updatedAt: loadedAt, data },
    }));
    const list = repo.list.bind(repo);
    vi.spyOn(repo, 'list').mockImplementation(async (kind, id) =>
      kind === 'question' && id === dealId ? ok(loaded) : list(kind, id));
    await reopened.boot();
    await reopened.loadDeal(dealId, { gaps: false });
    val(await reopened.conversationsRestored());
    const byPair = (first: SuggestedEntry, second: SuggestedEntry) =>
      first.answer.localeCompare(second.answer) || first.question.localeCompare(second.question);
    expect([...reopened.get().suggested[key]].sort(byPair)).toEqual(entries.sort(byPair));
    const shown = suggestedCards(reopened.get(), key).cards;
    expect(shown.size).toBe(100);
    const shownIds = [...shown.values()].flat().map(({ question }) => question.id);
    expect(new Set(shownIds)).toEqual(new Set(questions.map(({ id }) => id)));
  });
  it('the stand-in model says yes, partly or no by how much of the question the answer speaks to', async () => {
    const ai = mockAi({ latency: [0, 0] }); const question = 'Which lock-up ratio was agreed in the credit agreement?';
    expect((await ai.addresses!({ dealId: 'd', question, answer: 'The credit agreement sets the lock-up ratio at 1.25x, as agreed.' }) as any).value.verdict).toBe('yes');
    expect((await ai.addresses!({ dealId: 'd', question, answer: 'The lock-up ratio is 1.25x.' }) as any).value).toEqual({ verdict: 'partly', why: 'It gives some of what the question asks for, not all of it.' });
    expect((await ai.addresses!({ dealId: 'd', question, answer: 'Insurance is in place.' }) as any).value.verdict).toBe('no');
  });
  it('a question about the open questions is asked of the model like any other (#1054)', async () => {
    const asked: string[] = [];
    const { store, repo } = make({ ai: { answer: async (i) => {
      asked.push(i.message);
      return ok({ text: `Answered: ${i.message}`, sources: [] });
    } } });
    const dealId = await deal(store);
    await mockFirstPass(repo, dealId);
    await sleep(20);
    await store.loadDeal(dealId);
    const scope: Scope = { kind: 'deal', dealId };
    await ask(store, scope, 'Which of these would hold up financial close?');
    await ask(store, scope, 'Does this answer any of our open questions?');
    const list = store.get().threads[convKey(scope)];
    const second = 'Does this answer any of our open questions?';
    expect(asked).toEqual(['Which of these would hold up financial close?', second]);
    expect(list[3]).toMatchObject({ role: 'ai', state: 'done', text: `Answered: ${second}` });
  });

});

it('a staged chat file joins a finding only on request, once, and can be undone', async () => {
  const { store } = make();
  const dealId = await deal(store);
  resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Original', workstream: 'Legal' }));
  const [finding] = dealFindings(store.get(), dealId);
  const session = createCatalogSession(store);
  try {
    const doc = 'Side letter.pdf';
    const attached = resultValue(await session.dispatch({
      name: 'AttachChatFile', input: { dealId, finding: finding.id }, fileGrant: 'selection',
    }, () => ok({ name: doc, arrayBuffer: async () => Uint8Array.of(1).buffer })));
    if (attached.kind !== 'action') throw new Error('Expected attached metadata');
    const { docId } = attached.data as { docId: string };
    expect(store.get().findings[finding.id]).toEqual(finding);
    const request = { name: 'AttachDocumentToFinding', input: { dealId, findingId: finding.id, doc, docId } };
    const added = resultValue(await session.dispatch(request));
    if (added.kind !== 'command') throw new Error('Expected a finding write');
    expect(store.get().findings[finding.id].sources).toEqual([{ doc, loc: '', docId }]);
    await session.dispatch(request);
    expect(store.get().findings[finding.id].sources).toHaveLength(1);
    expect(await session.dispatch({ name: 'Undo', input: { opId: added.opId } })).toMatchObject({ ok: true });
    expect(store.get().findings[finding.id].sources).toEqual([]);
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

describe('actions the model offers under its answer (#1054)', () => {
  const answering = (offer: unknown) => ({ answer: async () => ok({ text: 'Here it is.', sources: [], offer }) });
  it('keeps only an offer that checks out against the deals and the conversation', async () => {
    const { store } = make(); const dealId = await deal(store, 'Kestrel');
    const deals: Scope = { kind: 'deal', dealId }; const home: Scope = { kind: 'all' };
    const finding: Scope = { kind: 'finding', dealId, findingId: 'f_1' };
    const check = (raw: unknown, scope: Scope = deals) => checkedOffer(store.get(), scope, raw);
    expect(check({ action: 'new deal' }, home)).toBeUndefined();
    expect(check({ action: 'open page', page: 'qa' })).toEqual({ kind: 'page', dealId, page: 'qa' });
    expect(check({ action: 'open page', deal: 'Project Kestrel', page: 'findings' }, home))
      .toEqual({ kind: 'page', dealId, page: 'findings' });
    expect(check({ action: 'add unresolved' })).toEqual({ kind: 'unresolved', dealId });
    expect(check({ action: 'log question', question: 'Is the permit final?' }))
      .toEqual({ kind: 'question', text: 'Is the permit final?' });
    for (const [raw, scope] of [
      [{ action: 'open page', page: 'qa' }, home], [{ action: 'open page', deal: 'Osprey', page: 'qa' }, deals],
      [{ action: 'open page', page: 'memo' }, deals], [{ action: 'add unresolved' }, home],
      [{ action: 'add unresolved' }, finding], [{ action: 'log question', question: '  ' }, deals],
      [{ action: 'log question' }, deals], [{ action: 'delete deal' }, deals], ['new deal', deals], [null, deals],
    ] as [unknown, Scope][]) expect(check(raw, scope)).toBeUndefined();
  });
  it('an answer keeps its checked offer across a reload; a malformed one is dropped and the answer kept', async () => {
    const kv = disk(); const local = new MemoryLocal();
    const { store } = make({ kv, local, ai: answering({ action: 'open page', page: 'checklist' }) });
    const dealId = await deal(store, 'Kestrel'); const scope: Scope = { kind: 'deal', dealId };
    await ask(store, scope, 'Take me to the checklist');
    expect(store.get().threads[convKey(scope)][1].offer).toEqual({ kind: 'page', dealId, page: 'checklist' });
    const { store: again } = make({ kv, local }); await again.boot();
    expect(again.get().threads[convKey(scope)][1].offer).toEqual({ kind: 'page', dealId, page: 'checklist' });
    const { store: odd } = make({ ai: answering({ action: 'open page', page: 42 }) });
    const oddDeal = await deal(odd, 'Osprey'); const oddScope: Scope = { kind: 'deal', dealId: oddDeal };
    await ask(odd, oddScope, 'Take me to the checklist');
    expect(odd.get().threads[convKey(oddScope)][1]).toMatchObject({ text: 'Here it is.', state: 'done' });
    expect(odd.get().threads[convKey(oddScope)][1].offer).toBeUndefined();
  });
});

it('does not suggest an answer for the question logged from it, including after reload', async () => {
  const text = 'A rewritten question';
  const ai = proposing(text);
  const { store, kv, local } = make({ ai });
  const dealId = await deal(store);
  const scope: Scope = { kind: 'deal', dealId };
  await ask(store, scope, 'What needs a follow-up?');
  const key = convKey(scope);
  const answer = store.get().threads[key][1];
  const input = { dealId, text, answerOrigin: answer.id };
  const session = createCatalogSession(store);
  expect(await session.dispatch({ name: 'CreateQuestion', input })).toMatchObject({ ok: true });
  const [headers, ...rows] = questionsSheet(Object.values(store.get().questions)).map((row) => row.map(String));
  expect(rows.flat()).not.toContain(answer.id);
  const imported = prepareImport(rows, suggestMapping(headers));
  expect((await store.dispatch(ImportQuestions, { dealId, rows: imported.rows })).ok).toBe(true);
  await proposeQuestion(store, key, dealId, answer, new Set());
  expect(suggestedCards(store.get(), key).cards.has(answer.id)).toBe(false);

  const { store: reloaded } = make({ ai, kv, local });
  await reloaded.boot();
  await reloaded.loadDeal(dealId);
  expect(Object.values(reloaded.get().questions)).toMatchObject([{ text, answerOrigin: answer.id }]);
  await proposeQuestion(reloaded, key, dealId, answer, new Set());
  expect(suggestedCards(reloaded.get(), key).cards.has(answer.id)).toBe(false);
});

it('carries an unfinished reply\'s research notes, labelled, into the next question\'s history', async () => {
  const histories: { role: string; text: string }[][] = [];
  let calls = 0;
  const ai: Partial<AiService> = {
    answer: async (input) => {
      histories.push(input.history);
      return ok(calls++ === 0
        ? { ending: 'ranOut', sources: [], text: '', notes: 'One question remains.' }
        : { sources: [], text: 'Done.' });
    },
  };
  const { store } = make({ ai });
  const dealId = await deal(store);
  const session = createCatalogSession(store);
  await session.dispatch({ name: 'Chat', input: { dealId, message: 'Find the evidence.' } });
  const key = Object.keys(store.get().threads)[0];
  await session.dispatch({ name: 'Chat', input: { dealId, chat: key, message: 'Continue.' } });
  const earlier = histories[1].find((m) => m.role === 'ai');
  expect(earlier?.text).toContain('One question remains.');
  expect(earlier?.text).toContain('Research notes');
});

it('returns an unfinished reply with a separate notice and notes from ask and chats after reload', async () => {
  const ai: Partial<AiService> = {
    answer: async () => ok({ ending: 'ranOut', sources: [], text: '', notes: 'One question remains.' }),
  };
  const { store, kv, local } = make({ ai });
  const dealId = await deal(store);
  const session = createCatalogSession(store);
  const expected = {
    ending: 'ranOut', notice: 'Stopped before an answer: ran out of turns',
    text: '', notes: 'One question remains.', sources: [],
  };
  const reply = await session.dispatch({ name: 'Chat', input: { dealId, message: 'Find the evidence.' } });
  expect(reply).toMatchObject({ ok: true, value: { data: expected } });
  const key = Object.keys(store.get().threads)[0];
  const { store: reloaded } = make({ ai, kv, local });
  await reloaded.boot();
  const transcript = await createCatalogSession(reloaded).dispatch({
    name: 'Chats', input: { deal: dealId, chat: key },
  });
  expect(transcript).toMatchObject({ ok: true, value: { data: { messages: [{ role: 'me' }, expected] } } });
});

it('rejects a question carrying a chat answer from another deal', async () => {
  const { store } = make({ ai: proposing('A follow-up question') });
  const original = await deal(store, 'Kestrel');
  const dealId = await deal(store, 'Osprey');
  const scope: Scope = { kind: 'deal', dealId: original };
  await ask(store, scope, 'What needs a follow-up?');
  const answerOrigin = store.get().threads[convKey(scope)][1].id;
  const session = createCatalogSession(store);
  const result = await session.dispatch({
    name: 'CreateQuestion', input: { dealId, text: 'A follow-up question', answerOrigin },
  });
  expect(result).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(Object.values(store.get().questions)).toEqual([]);
});

it('does not store an ending for an ordinary answer', async () => {
  const ai: Partial<AiService> = {
    answer: async () => ok({ ending: 'answered', sources: [], text: 'An ordinary answer.' }),
  };
  const { store } = make({ ai });
  const dealId = await deal(store);
  const scope: Scope = { kind: 'deal', dealId };
  await ask(store, scope, 'What did you find?');
  const answer = store.get().threads[convKey(scope)][1];
  expect(answer.text).toBe('An ordinary answer.');
  expect(answer).not.toHaveProperty('ending');
});
