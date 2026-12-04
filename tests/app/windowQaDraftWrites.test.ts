// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { CreateQuestion } from '../../src/app/commands/questions';
import { openQuestionFor } from '../../src/app/qaView';
import { windowCatalog } from '../../src/app/windowCatalog';
import { fail, resultValue } from '../../src/domain/result';
import { derivedId } from '../../src/domain/derivedId';
import { deal, make } from './conversationsKit';

test('keeps the latest Q&A selection across a refused write, retry and immediate departure', async () => {
  const { store, local } = make();
  try {
    const dealId = await deal(store);
    const other = await deal(store, 'Other');
    for (const [owner, text] of [[dealId, 'First'], [dealId, 'Second'], [other, 'Other question']]) {
      resultValue(await store.dispatch(CreateQuestion, { dealId: owner, text }));
    }
    const [first, second, foreign] = Object.values(store.get().questions);
    const catalog = windowCatalog(store);
    const select = (owner: string, questionId: string | null) =>
      catalog.dispatch({ name: 'PatchPreferences', input: { dealId: owner, questionId } });
    const write = vi.spyOn(local, 'write');
    const initial = select(dealId, first.id);
    expect(openQuestionFor(store.get(), dealId)).toBe(first.id);
    expect((await initial).ok).toBe(true);
    expect((await select(other, foreign.id)).ok).toBe(true);
    write.mockClear();
    expect((await select(dealId, first.id)).ok).toBe(true);
    expect(write).not.toHaveBeenCalled();
    expect(await select(dealId, foreign.id)).toMatchObject({ ok: false });
    write.mockReturnValueOnce(fail({ kind: 'storageFull', message: 'Full' }));
    expect(await select(dealId, second.id)).toMatchObject({ ok: false });
    const intentId = store.get().ui.toasts.at(-1)?.action?.intentId;
    expect(intentId).toBeTruthy();
    expect((await select(dealId, first.id)).ok).toBe(true);
    await catalog.dispatch({ name: 'RunNotice', input: { intentId } });
    expect(openQuestionFor(store.get(), dealId)).toBe(first.id);
    const clear = select(dealId, null);
    expect(openQuestionFor(store.get(), dealId)).toBeNull();
    expect((await clear).ok).toBe(true);
    expect(store.get().prefs.qaOpen).toEqual({ [other]: foreign.id });
  } finally {
    await store.quiesce();
  }
});

test('starts one window draft and reports an early refusal once', async () => {
  const { gate } = await import('../fixtures/gate');
  const reply = gate<ReturnType<typeof successfulDraft>>();
  const draft = vi.fn(() => reply.promise);
  const { store } = make({ ai: { draft } });
  try {
    const dealId = await deal(store);
    const { requestDraft } = await import('../../src/app/windowDraftRequests');
    requestDraft(store, { id: derivedId('q', ['absent']), dealId });
    const refusals = () => store.get().ui.toasts.filter(({ text }) => text === 'Question not found');
    await vi.waitFor(() => expect(refusals()).toHaveLength(1));
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What is the agreement?' }));
    const [target] = Object.values(store.get().questions);
    const request = { name: 'RequestQuestionDraft', input: { dealId, questionId: target.id } } as const;
    const result = resultValue(await windowCatalog(store).dispatch(request));
    expect(result.kind).toBe('command');
    await vi.waitFor(() => expect(draft).toHaveBeenCalledTimes(1));
    expect(store.get().questions[target.id].draft).toMatchObject({ status: 'pending' });
    await windowCatalog(store).dispatch(request);
    expect(draft).toHaveBeenCalledTimes(1);
    reply.resolve(successfulDraft());
    if (result.kind !== 'command') throw new Error('Expected a started draft');
    await store.settled(result.opId);
    expect(store.get().questions[target.id].draft).toMatchObject({ status: 'found', opId: result.opId });
  } finally {
    reply.resolve(successfulDraft());
    await store.quiesce();
  }
});

const successfulDraft = () => ({
  ok: true as const, value: { status: 'found' as const, text: 'The agreement is in the room.', sources: [] },
});

test('accepts after saving a whitespace-only replacement and undoes to the saved value', async () => {
  const { SetResponse } = await import('../../src/app/commands/questions');
  const { store } = make({ ai: { draft: async () => successfulDraft() } });
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What is the agreement?' }));
    const [questionId] = Object.keys(store.get().questions);
    const input = { dealId, questionId };
    resultValue(await store.dispatch(SetResponse, { ...input, response: 'Prior response' }));
    const catalog = windowCatalog(store);
    const request = resultValue(await catalog.dispatch({ name: 'RequestQuestionDraft', input }));
    if (request.kind !== 'command') throw new Error('Expected a started draft');
    await store.settled(request.opId);
    const shown = store.get().questions[questionId];
    if (!shown.draft) throw new Error('Expected a ready draft');
    const base = { rev: shown.rev, response: shown.response, draft: shown.draft, linkedFinding: null };
    const accepted = resultValue(await catalog.dispatch({
      name: 'AcceptDraft', base, input: { ...input, replacement: { typed: '  \t ', over: shown.response } },
    }));
    if (accepted.kind !== 'command') throw new Error('Expected an accepted draft');
    expect(store.get().questions[questionId].response).toBe(successfulDraft().value.text);
    expect(await store.undo(accepted.opId)).toMatchObject({ ok: true });
    expect(store.get().questions[questionId]).toMatchObject({ response: '', draft: shown.draft });
    const restored = store.get().questions[questionId];
    const plain = resultValue(await catalog.dispatch({
      name: 'AcceptDraft', input, base: { ...base, rev: restored.rev, response: restored.response },
    }));
    if (plain.kind !== 'command') throw new Error('Expected a plain acceptance');
    expect(store.get().ui.toasts.at(-1)?.action).toMatchObject({ label: 'Undo', opId: plain.opId });
  } finally {
    await store.quiesce();
  }
});

test('reports a catalog parse refusal from the draft control exactly once', async () => {
  const { store } = make();
  try {
    const dealId = await deal(store);
    const questionId = '';
    const request = { name: 'RequestQuestionDraft', input: { dealId, questionId } } as const;
    const result = await windowCatalog(store).dispatch(request);
    if (result.ok) throw new Error('Expected a parse refusal');
    const { requestDraft } = await import('../../src/app/windowDraftRequests');
    requestDraft(store, { dealId, id: questionId });
    const reports = () => store.get().ui.toasts.filter(({ text }) => text === result.error.message);
    await vi.waitFor(() => expect(reports()).toHaveLength(1));
  } finally {
    await store.quiesce();
  }
});

test.each(['SetResponse', 'AcceptDraft'])('keeps a draft and reports a refused %s write', async (command) => {
  const { SetResponse } = await import('../../src/app/commands/questions');
  const { Operation } = await import('../../src/domain/model');
  const { store, repo } = make({ ai: { draft: async () => successfulDraft() } });
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What is the agreement?' }));
    const [questionId] = Object.keys(store.get().questions);
    const input = { dealId, questionId };
    resultValue(await store.dispatch(SetResponse, { ...input, response: 'Prior response' }));
    const catalog = windowCatalog(store);
    const request = resultValue(await catalog.dispatch({ name: 'RequestQuestionDraft', input }));
    if (request.kind !== 'command') throw new Error('Expected a started draft');
    await store.settled(request.opId);
    const shown = store.get().questions[questionId];
    if (!shown.draft) throw new Error('Expected a ready draft');
    const base = { rev: shown.rev, response: shown.response, draft: shown.draft, linkedFinding: null };
    const transact = repo.transaction.bind(repo);
    vi.spyOn(repo, 'transaction').mockImplementation((tx) => {
      const refused = tx.writes.some((write) => {
        if (write.kind !== 'op') return false;
        const operation = Operation.safeParse(write.data);
        return operation.success && operation.data.command === command && operation.data.state === 'succeeded';
      });
      return refused ? Promise.resolve(fail({ kind: 'storageFull', message: 'Refused write' })) : transact(tx);
    });
    const typed = '  The signed agreement is in the room.  ';
    const result = resultValue(await catalog.dispatch({
      name: 'AcceptDraft', input: { ...input, replacement: { typed, over: shown.response } }, base,
    }));
    const savingFailed = command === 'SetResponse';
    expect(result).toMatchObject({
      kind: 'draftAcceptanceRefused', refusal: savingFailed ? 'textNotSaved' : 'refused',
    });
    expect(store.get().questions[questionId]).toMatchObject({
      response: savingFailed ? shown.response : typed, draft: shown.draft,
    });
  } finally {
    await store.quiesce();
  }
});

test('a cold question draft cannot start after its window retires during loading', async () => {
  const { gate } = await import('../fixtures/gate');
  const { retireWindowCatalog } = await import('../../src/app/windowCatalog');
  const first = make();
  const draft = vi.fn(async () => successfulDraft());
  const reopened = make({ kv: first.kv, ai: { draft } });
  const { store } = reopened;
  const entered = gate<void>();
  const release = gate<void>();
  try {
    const dealId = await deal(first.store);
    resultValue(await first.store.dispatch(CreateQuestion, { dealId, text: 'Where is the agreement?' }));
    const [questionId] = Object.keys(first.store.get().questions);
    await store.boot();
    expect(store.get().dealLoad[dealId]).toBeUndefined();
    const load = store.loadDeal.bind(store);
    vi.spyOn(store, 'loadDeal').mockImplementation(async (...args) => {
      entered.resolve();
      await release.promise;
      return load(...args);
    });
    const request = windowCatalog(store).dispatch({ name: 'RequestQuestionDraft', input: { dealId, questionId } });
    await entered.promise;
    retireWindowCatalog(store);
    release.resolve();
    expect(await request).toMatchObject({ ok: false });
    expect(draft).not.toHaveBeenCalled();
    expect(store.get().questions[questionId]?.draft).toBeUndefined();
  } finally {
    release.resolve();
    await Promise.all([store.quiesce(), first.store.quiesce()]);
  }
});
