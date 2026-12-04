// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { CHECK_RUNNING } from '../../src/app/actions/checkEverything';
import { AcceptDraft, RequestDraft } from '../../src/app/commands/drafts';
import { CreateFinding, Reassess } from '../../src/app/commands/findings';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { SetResponse } from '../../src/app/commands/questions';
import { useQuestionDraft } from '../../src/app/drafting';
import type { Store } from '../../src/app/store';
import { prepareImport, suggestMapping } from '../../src/domain/importExport';
import type { Question } from '../../src/domain/model';
import { readCsv } from '../../src/domain/sheets';
import type { CheckSummary, Transaction } from '../../src/ports';
import { createCatalogSession, dispatchCatalog } from '../../src/app/dispatchCatalog';
import { fail, ok, resultValue, type Result } from '../../src/domain/result';
import { hostServices } from '../../src/host/runtime';
import { id, seedCatalogPortfolio, seedHeaders, withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { deferred, processTimeout, seed } from '../desktop/hostLifecycleHarness';
import { make } from './conversationsKit';

const desktop = { kind: 'desktop' } as const;
const busy = { ok: false, error: { kind: 'rejected', reason: 'busy' } };

function gate() {
  const entered = deferred<void>();
  const release = deferred<void>();
  return {
    entered,
    release,
    async hold() {
      entered.resolve();
      await release.promise;
    },
  };
}

test('raw and hosted draft requests share intake during cold loading and model work on a portfolio', async () => {
  let input: Awaited<ReturnType<typeof seedCatalogPortfolio>>;
  const repo = transactions();
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    expect(store.get().dealLoad[input.dealId]).toBeUndefined();
    const load = gate();
    const model = gate();
    const original = store.loadDeal.bind(store);
    const secondLoad = deferred<null>();
    const loading = vi.spyOn(store, 'loadDeal').mockImplementation(async (...args) => {
      secondLoad.resolve(null);
      return original(...args);
    }).mockImplementationOnce(async (...args) => {
      await load.hold();
      return original(...args);
    });
    const draft = vi.spyOn(store.services.ai, 'draft').mockImplementation(async ({ questionId }) => {
      if (questionId === input.questionId) await model.hold();
      return ok({ status: 'none', text: '', sources: [] });
    });
    const request = (name: string) => host.accept(({ store }) => call(store, name, input));
    const first = request('RequestDraft');
    let duplicate: typeof first | undefined;
    try {
      expect(await Promise.race([load.entered.promise, first])).toBeUndefined();
      const before = repo.entries.length;
      const journal = resultValue(await backend.repo.list('op'));
      duplicate = request('RequestQuestionDraft');
      const next = await Promise.race([duplicate, secondLoad.promise]);
      expect(next).toMatchObject(busy);
      expect(loading).toHaveBeenCalledTimes(1);
      expect(repo.entries).toHaveLength(before);
      expect(resultValue(await backend.repo.list('op'))).toEqual(journal);
      load.release.resolve();
      expect((await first).ok).toBe(true);
      await model.entered.promise;
      expect(await store.dispatch(RequestDraft, input)).toMatchObject(busy);
      expect(await request('RequestQuestionDraft')).toMatchObject(busy);
      expect(draft).toHaveBeenCalledTimes(1);
      const { dealId } = input;
      const { questions, conflicts } = store.get();
      expect(Object.keys(questions)).toHaveLength(2376);
      expect(Object.keys(conflicts)).toHaveLength(101);
      const other = Object.values(questions).find(({ id }) => id !== input.questionId && !conflicts[id])!;
      const outcome = resultValue(await host.accept(({ store }) => call(store, 'RequestQuestionDraft', {
        dealId, questionId: other.id,
      })));
      expect(outcome).toMatchObject({ data: { outcome: 'noAnswer' } });
      expect(draft).toHaveBeenCalledTimes(2);
    } finally {
      load.release.resolve();
      model.release.resolve();
      await Promise.allSettled([first, duplicate]);
      await store.quiesce();
      loading.mockRestore();
      draft.mockRestore();
    }
  }, async (options) => { input = await seedCatalogPortfolio(options); }, repo.services);
}, processTimeout);

function transactions(intercept?: (input: Transaction) => Promise<Result<never> | void>) {
  const entries: Transaction[] = [];
  const services: Parameters<typeof withCatalogHost>[2] = (backend) => {
    const services = hostServices(backend);
    const write = services.repo.transaction.bind(services.repo);
    services.repo.transaction = async (input) => {
      entries.push(input);
      return (await intercept?.(input)) ?? write(input);
    };
    return services;
  };
  return { entries, services };
}

const call = (store: Store, name: string, input: unknown, submissionId?: string) =>
  dispatchCatalog(store, { name, input, submissionId }, desktop);

const summary: CheckSummary = {
  at: '2026-11-09T16:00:00.000Z', items: 0, findings: 0, toReassess: 0, newFindings: 0,
  sample: null, offerDeep: false,
};

test('check intake is synchronous per deal and shares the window guard', async () => {
  const repo = transactions();
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const model = gate();
    const checked = vi.fn(async ({ dealId }: { dealId: string }) => {
      if (dealId === id(0)) await model.hold();
      return ok(summary);
    });
    store.services.ai.checkAll = checked;
    const first = host.accept(async ({ store }) => {
      const running = call(store, 'CheckEverything', { dealId: id(0) });
      try {
        expect(store.get().checks[id(0)].busy).toBe('quick');
      } catch (error) {
        model.release.resolve();
        await running;
        throw error;
      }
      return running;
    });
    try {
      await Promise.race([model.entered.promise, first]);
      const before = repo.entries.length;
      const journal = resultValue(await backend.repo.list('op'));
      const repeated = await host.accept(({ store }) => call(store, 'CheckEverything', { dealId: id(0), deep: true }));
      expect(repeated).toEqual({ ok: false, error: { kind: 'rejected', reason: 'busy', message: CHECK_RUNNING } });
      await expect(store.checkEverything(id(0), true)).resolves.toBeUndefined();
      expect(repo.entries).toHaveLength(before);
      expect(resultValue(await backend.repo.list('op'))).toEqual(journal);
      expect(checked).toHaveBeenCalledTimes(1);
      resultValue(await host.accept(({ store }) => call(store, 'CheckEverything', { dealId: id(1) })));
      expect(checked.mock.calls.map(([input]) => input.dealId)).toEqual([id(0), id(1)]);
    } finally {
      model.release.resolve();
      await first;
    }
    resultValue(await first);
    resultValue(await host.accept(({ store }) => call(store, 'CheckEverything', { dealId: id(0) })));
  }, (options) => seedHeaders(options, ['First deal', 'Second deal'], 2), repo.services);
}, processTimeout);

test.each(['completed', 'failed'])('a recovered %s check preserves the live check reservation', async (outcome) => {
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const dealId = id(0);
    const model = gate();
    const checkAll = vi.fn(async () => ok(summary)).mockImplementationOnce(async () => {
      await model.hold();
      return ok(summary);
    });
    store.services.ai.checkAll = checkAll;
    const check = (deep = false) => host.accept(({ store }) => call(store, 'CheckEverything', { dealId, deep }));
    const checked = vi.spyOn(store.services.ai, 'checked');
    const first = check();
    try {
      await Promise.race([model.entered.promise, first]);
      const earlier = { ...summary, at: '2026-11-08T16:00:00.000Z' };
      const ended = outcome === 'completed' ? { summary: earlier } : { failed: 'Earlier check stopped' };
      checked.mockResolvedValueOnce(ok({ at: null, offerDeep: null, ended }));
      await store.refreshChecked(dealId);
      const result = store.get().checks[dealId];
      expect(result.busy).toBe('quick');
      if (outcome === 'completed') expect(result.at).toBe(earlier.at);
      else expect(result.failedAt).toBeTruthy();
      expect(await check(true)).toMatchObject(busy);
      expect(checkAll).toHaveBeenCalledTimes(1);
    } finally {
      checked.mockRestore();
      model.release.resolve();
      await first;
    }
    expect(store.get().checks[dealId].busy).toBeUndefined();
    resultValue(await check(true));
  }, (options) => seedHeaders(options, ['First deal'], 1));
}, processTimeout);

test.each(['failure', 'exception'])('a check can start again after a backend %s', async (ending) => {
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    store.services.ai.checkAll = vi.fn(async () => ok(summary)).mockImplementationOnce(async () => {
      if (ending === 'exception') throw new Error('Check fixture');
      return fail({ kind: 'unreachable', message: 'Check fixture' });
    });
    const check = () => host.accept(({ store }) => call(store, 'CheckEverything', { dealId: id(0) }));
    expect(await check()).toMatchObject({
      ok: false, error: { kind: ending === 'exception' ? 'failed' : 'unreachable', message: 'Check fixture' },
    });
    expect(store.get().checks[id(0)].busy).toBeUndefined();
    resultValue(await check());
  }, (options) => seedHeaders(options, ['First deal'], 1));
}, processTimeout);

function questionRows() {
  const csv = resultValue(readCsv(new TextEncoder().encode('No.,Question,Response\n1,Imported question,\n')));
  return prepareImport(csv.rows, suggestMapping(csv.columns)).rows;
}

test.each(['CreateQuestion', 'ImportQuestions'])('%s reserves a submission through its target write', async (name) => {
  const held = gate();
  let armed = true;
  const repo = transactions(async (transaction) => {
    if (armed && transaction.writes.some((write) => write.kind === 'question')) {
      armed = false;
      await held.hold();
    }
  });
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const input = name === 'CreateQuestion' ? { text: 'Repeated terms' } : { mode: 'append', rows: questionRows() };
    const submit = (dealId: string, identity?: string) =>
      host.accept(({ store }) => call(store, name, { ...input, dealId }, identity));
    const first = submit('Submission deal', 'shared');
    let duplicate: typeof first | undefined;
    try {
      await Promise.race([held.entered.promise, first]);
      const journal = resultValue(await backend.repo.list('op'));
      const writes = repo.entries.length;
      const loaded = deferred<null>();
      const load = store.loadDeal.bind(store);
      const spy = vi.spyOn(store, 'loadDeal').mockImplementation((...args) => {
        loaded.resolve(null);
        return load(...args);
      });
      try {
        const second = submit(id(0), 'shared');
        duplicate = second;
        expect(await Promise.race([second, loaded.promise])).toMatchObject(busy);
        expect(repo.entries).toHaveLength(writes);
        expect(resultValue(await backend.repo.list('op'))).toEqual(journal);
      } finally {
        spy.mockRestore();
      }
      const other = await submit(id(1), 'shared');
      expect(other.ok).toBe(true);
      expect(Object.values(store.get().questions).filter(({ dealId }) => dealId === id(1))).toHaveLength(1);
    } finally {
      held.release.resolve();
      await Promise.allSettled([first, duplicate]);
    }
    resultValue(await first);
    if (name === 'CreateQuestion') {
      for (const identity of ['other', undefined, undefined]) resultValue(await submit(id(0), identity));
      const questions = Object.values(store.get().questions).filter(({ dealId }) => dealId === id(0));
      expect(questions.map(({ text }) => text)).toEqual(Array(4).fill('Repeated terms'));
    } else {
      const key = 'qa-import:' + store.services.ids.next('op');
      const receipt = resultValue(await store.dispatch(ImportQuestions, {
        dealId: id(0), mode: 'append', rows: questionRows(),
      }, { idempotencyKey: key, submissionId: 'durable' }));
      const saved = resultValue(await backend.repo.get('op', receipt.opId));
      expect(saved?.envelope.data).toMatchObject({ idempotencyKey: key });
      expect(saved?.envelope.data).not.toHaveProperty('submissionId');
    }
  }, (options) => seedHeaders(options, ['Project Submission deal', 'Second deal'], 2), repo.services);
}, processTimeout);

test.each(['refusal', 'exception'])('draft intake releases after cold load %s', async (failure) => {
  let input: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    store.services.ai.draft = async () => ok({ status: 'none', text: '', sources: [] });
    const load = vi.spyOn(store, 'loadDeal').mockImplementationOnce(async () => {
      if (failure === 'exception') throw new Error('Load fixture');
    });
    const request = () => call(store, 'RequestQuestionDraft', input);
    try {
      if (failure === 'exception') {
        expect(await request()).toEqual(fail({ kind: 'failed', message: 'Load fixture' }));
      } else {
        expect(await request()).toMatchObject({ ok: false, error: { kind: 'unreachable' } });
      }
    } finally {
      load.mockRestore();
    }
    expect(resultValue(await request())).toMatchObject({ data: { outcome: 'noAnswer' } });
  }, async (options) => { input = await seed(options); });
}, processTimeout);

test('failed draft write releases intake and Retry keeps the original operation', async () => {
  let input: Awaited<ReturnType<typeof seed>>;
  let refuse = true;
  const repo = transactions(async ({ writes }) => {
    if (refuse && writes.some((write) => write.id === input.questionId)) {
      refuse = false;
      return fail({ kind: 'failed', message: 'Draft write refused' });
    }
  });
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const draft = vi.fn(async () => ok({ status: 'none' as const, text: '', sources: [] }));
    store.services.ai.draft = draft;
    expect(await call(store, 'RequestDraft', input)).toEqual({
      ok: false, error: { kind: 'failed', message: 'Draft write refused' },
    });
    const operation = Object.values(store.get().ops).find((op) => op.command === 'RequestDraft')!;
    expect(operation).toMatchObject({ state: 'failed', baseRevs: { [input.questionId]: expect.any(Number) } });
    expect(draft).not.toHaveBeenCalled();
    const window = createCatalogSession(store, { kind: 'desktop', window: true });
    const retried = await window.dispatch({ name: 'Retry', input: { opId: operation.id } });
    expect(retried).toEqual(ok({ kind: 'command', opId: operation.id }));
    await store.settled(operation.id);
    expect(draft).toHaveBeenCalledTimes(1);
    const saved = resultValue(await backend.repo.get('op', operation.id));
    expect(saved?.envelope.data).toMatchObject({
      id: operation.id, state: 'succeeded', baseRevs: operation.baseRevs,
    });
  }, async (options) => { input = await seed(options); }, repo.services);
}, processTimeout);

test('a kept draft retries persistence without another model request', async () => {
  let input: Awaited<ReturnType<typeof seed>>;
  let refuse = true;
  const saving = gate();
  const repo = transactions(async ({ writes }) => {
    const savesDraft = writes.some(({ kind, data }) =>
      kind === 'question' && (data as Question).draft?.status === 'found');
    if (!savesDraft) return;
    if (refuse) {
      refuse = false;
      return fail({ kind: 'rejected', message: 'Reply write refused' });
    }
    await saving.hold();
  });
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const draft = vi.fn(async () => ok({ status: 'found' as const, text: 'Draft answer', sources: [] }));
    store.services.ai.draft = draft;
    const request = () => host.accept(({ store }) => call(store, 'RequestQuestionDraft', input));
    resultValue(await request());
    const opId = store.get().questions[input.questionId].draft?.opId;
    if (!opId) throw new Error('The first request did not leave a draft operation');
    expect(store.hasKeptReply(opId)).toBe(true);
    const saved = deferred<void>();
    const stop = store.subscribe((state) => {
      if (state.questions[input.questionId].draft?.status === 'found') saved.resolve();
    });
    const attempted = deferred<null>();
    const targets = RequestDraft.targets;
    const spy = vi.spyOn(RequestDraft, 'targets').mockImplementation((...args) => {
      attempted.resolve(null);
      return targets(...args);
    });
    const duplicates: Promise<unknown>[] = [];
    try {
      resultValue(await request());
      await saving.entered.promise;
      const hosted = request();
      duplicates.push(hosted);
      expect(await Promise.race([hosted, attempted.promise])).toMatchObject(busy);
      const raw = store.dispatch(RequestDraft, input);
      duplicates.push(raw);
      expect(await Promise.race([raw, attempted.promise])).toMatchObject(busy);
      saving.release.resolve();
      await saved.promise;
      expect(store.get().questions[input.questionId].draft).toMatchObject({ opId, text: 'Draft answer' });
      expect(draft).toHaveBeenCalledTimes(1);
    } finally {
      saving.release.resolve();
      await Promise.allSettled(duplicates);
      stop();
      spy.mockRestore();
    }
  }, async (options) => { input = await seed(options); }, repo.services);
}, processTimeout);

test('Reassess releases a receipt with no effect and holds an unchanged receipt with a running effect', async () => {
  let dealId: string;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Finding', workstream: 'Legal' }));
    const findingId = Object.keys(store.get().findings)[0];
    const input = { dealId, findingId };
    const withoutEffect: typeof Reassess = {
      ...Reassess,
      plan(...args) {
        const plan = Reassess.plan(...args);
        if (!plan.ok) return plan;
        const { effect: _, ...rest } = plan.value;
        return ok(rest);
      },
    };
    for (const attempt of [1, 2]) {
      expect(resultValue(await store.dispatch(withoutEffect, input)), String(attempt)).toMatchObject({
        unchanged: true,
      });
    }
    const model = gate();
    const reassess = vi.fn(async () => {
      await model.hold();
      return ok({ body: ['Reassessed finding'], sources: [] });
    });
    store.services.ai.reassess = reassess;
    const start = () => store.dispatch(Reassess, input);
    try {
      expect(resultValue(await start())).toMatchObject({ unchanged: true });
      await model.entered.promise;
      expect(await start()).toMatchObject(busy);
      expect(reassess).toHaveBeenCalledTimes(1);
    } finally {
      model.release.resolve();
      await store.quiesce();
    }
    const next = resultValue(await start());
    await store.settled(next.opId);
    expect(reassess).toHaveBeenCalledTimes(2);
  }, async (options) => { ({ dealId } = await seed(options)); });
}, processTimeout);

test('equivalent draft acceptances contend and a different base follows target ordering', async () => {
  let input: Awaited<ReturnType<typeof seed>>;
  const held = gate();
  let armed = false;
  const repo = transactions(async ({ writes }) => {
    if (armed && writes.some((write) => write.id === input.questionId)) {
      armed = false;
      await held.hold();
      return fail({ kind: 'failed', message: 'Accept write refused' });
    }
  });
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    store.services.ai.draft = async () => ok({ status: 'found', text: 'Draft answer', sources: [] });
    resultValue(await call(store, 'RequestQuestionDraft', input));
    resultValue(await store.dispatch(SetResponse, { ...input, response: 'Original response' }));
    armed = true;
    const question = { id: input.questionId, dealId: input.dealId };
    const first = useQuestionDraft(store, question, {
      typed: 'Original response', over: 'Original response', elsewhere: false,
    });
    const queued = deferred<null>();
    let watchTargets = false;
    const targets = AcceptDraft.targets;
    const spy = vi.spyOn(AcceptDraft, 'targets').mockImplementation((...args) => {
      if (watchTargets) queued.resolve(null);
      return targets(...args);
    });
    let duplicate: ReturnType<typeof call> | undefined;
    try {
      await Promise.race([held.entered.promise, first]);
      watchTargets = true;
      duplicate = call(store, 'AcceptDraft', { ...input, replace: true, over: 'Original response' });
      expect(await Promise.race([duplicate, queued.promise])).toMatchObject(busy);
      const moving = store.dispatch(SetResponse, { ...input, response: 'Moved response' });
      const different = call(store, 'AcceptDraft', { ...input, replace: true, over: 'Other response' });
      try {
        expect(await Promise.race([different, queued.promise])).toBeNull();
      } finally {
        held.release.resolve();
        await Promise.allSettled([moving, different]);
      }
      expect(await first).toEqual({ kind: 'refused', message: 'Accept write refused' });
      resultValue(await moving);
      expect(await different).toMatchObject({ ok: false, error: { kind: 'conflict', reason: 'changedElsewhere' } });
      const failed = Object.values(store.get().ops).find((op) => op.command === 'AcceptDraft')!;
      expect(await store.retryOp(failed.id)).toMatchObject({
        ok: false, error: { kind: 'rejected', message: 'Changed since' },
      });
      expect(store.get().questions[input.questionId].response).toBe('Moved response');
    } finally {
      held.release.resolve();
      await Promise.allSettled([first, duplicate]);
      spy.mockRestore();
    }
  }, async (options) => { input = await seed(options); }, repo.services);
}, processTimeout);

test('an occupied import key leaves the other submission identity available', async () => {
  const held = gate();
  let armed = true;
  const repo = transactions(async ({ writes }) => {
    if (armed && writes.some(({ kind }) => kind === 'question')) {
      armed = false;
      await held.hold();
    }
  });
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const input = { dealId: id(0), mode: 'append' as const, rows: questionRows() };
    const key = 'qa-import:' + store.services.ids.next('op');
    const freeKey = 'qa-import:' + store.services.ids.next('op');
    const submit = (idempotencyKey: string, submissionId: string, data = input) =>
      store.dispatch(ImportQuestions, data, { idempotencyKey, submissionId });
    const first = submit(key, 'first');
    const entered = deferred<null>();
    const load = store.loadDeal.bind(store);
    let watchLoads = false;
    const spy = vi.spyOn(store, 'loadDeal').mockImplementation((...args) => {
      if (watchLoads) entered.resolve(null);
      return load(...args);
    });
    const contenders: Promise<unknown>[] = [];
    try {
      await Promise.race([held.entered.promise, first]);
      watchLoads = true;
      for (const [explicit, derived] of [[key, 'second'], [freeKey, 'first']]) {
        const contender = submit(explicit, derived);
        contenders.push(contender);
        expect(await Promise.race([contender, entered.promise])).toMatchObject(busy);
      }
    } finally {
      held.release.resolve();
      await Promise.allSettled([first, ...contenders]);
      spy.mockRestore();
    }
    resultValue(await first);
    const rows = input.rows.map((row) => ({ ...row, n: 2, text: 'Another imported question' }));
    resultValue(await submit(freeKey, 'second', { ...input, rows }));
    expect(Object.values(store.get().questions)).toHaveLength(2);
  }, (options) => seedHeaders(options, ['Project Import'], 1), repo.services);
}, processTimeout);

test.each(['RetryConversation', 'StopConversation'])(
  '%s is private to the window and validates its input',
  async (name) => {
    const { store } = make();
    const window = createCatalogSession(store, { kind: 'desktop', window: true });
    const hosted = [createCatalogSession(store, desktop), createCatalogSession(store, { kind: 'outside' })];
    const request = { name, input: { scope: { kind: 'all' }, messageId: 'answer' } };
    for (const session of [window, ...hosted]) {
      expect(session.describe().map((entry) => entry.name)).not.toContain(name);
    }
    for (const session of hosted) {
      const result = await session.dispatch(request);
      expect(result).toMatchObject({ ok: false, error: { kind: 'notFound' } });
    }
    for (const input of [
      { scope: { kind: 'all', dealId: 'extra' }, messageId: 'answer' },
      { scope: { kind: 'deal', dealId: '' }, messageId: 'answer' },
      { scope: { kind: 'finding', dealId: 'deal' }, messageId: 'answer' },
      { scope: { kind: 'all' }, messageId: '' },
      { ...request.input, actor: 'extra' },
    ]) {
      expect(await window.dispatch({ name, input })).toMatchObject({ ok: false, error: { kind: 'invalid' } });
    }
  },
);

test.each([
  { name: 'SubmitConversation', input: { scope: { kind: 'all' }, launchSlot: 12 } },
  { name: 'AttachConversationFiles', input: { scope: { kind: 'all' }, files: ['path.pdf'] } },
])('$name is window-only and validates its input', async (request) => {
  const { store } = make();
  const window = createCatalogSession(store, { kind: 'desktop', window: true });
  for (const context of [desktop, { kind: 'outside' } as const]) {
    const session = createCatalogSession(store, context);
    expect(session.describe().map(({ name }) => name)).not.toContain(request.name);
    expect(await session.dispatch(request)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  }
  expect(window.describe().map(({ name }) => name)).not.toContain(request.name);
  expect(await window.dispatch(request)).toMatchObject({ ok: false, error: { kind: 'invalid' } });
});

test('hosted Ask returns the answer without creating a conversation turn', async () => {
  const reply = { text: 'The model reply.', sources: [] };
  const answer = vi.fn().mockResolvedValue(ok(reply));
  const { store } = make({ ai: { answer } });
  await store.boot();
  const session = createCatalogSession(store, desktop);
  const before = store.get().threads;
  expect(await session.dispatch({ name: 'Ask', input: { message: 'Read the terms.' } }))
    .toEqual(ok({ kind: 'action', data: reply }));
  expect(answer).toHaveBeenCalledOnce();
  expect(store.get().threads).toBe(before);
});
