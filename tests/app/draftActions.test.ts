// @vitest-environment node
// Request a draft and draft all open questions are actions: they return how each question ended as data (#1626).
import { describe, expect, it, vi } from 'vitest';
import { CATALOG } from '../../src/app/catalog';
import { DraftAll, StopDraftAll } from '../../src/app/actions/draftAll';
import { RequestQuestionDraft } from '../../src/app/actions/requestQuestionDraft';
import { draftAll, stopDraftAll, typingIn } from '../../src/app/drafting';
import { DiscardDraft, RequestDraft } from '../../src/app/commands/drafts';
import { CreateFinding } from '../../src/app/commands/findings';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { DeleteQuestion, SetResponse, SetQuestionStatus } from '../../src/app/commands/questions';
import { CreateDeal } from '../../src/app/commands/deals';
import { Store } from '../../src/app/store';
import { MemoryLocal } from '../../src/adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession, type MockOptions } from '../../src/adapters/mocks';
import { memRepo } from '../adapters/memRepo';
import * as appState from '../../src/app/state';
import { fail, ok, type Failure } from '../../src/domain/result';
import type { AiService } from '../../src/ports';
import { deferred } from '../desktop/hostLifecycleHarness';
import { initializeKeptText } from '../../src/app/keptText';
import { windowCatalog } from '../../src/app/windowCatalog';

initializeKeptText(new MemoryLocal());

let tick = 0;
const clock = { now: () => new Date(Date.UTC(2026, 10, 9, 16, 0, 0, tick++)).toISOString() };
let seq = 0;
const ids = { next: (prefix: string) => `${prefix}_01HXXXXXXXXXXXXXXXXV${String(seq++).padStart(6, '0')}` };
const QUESTIONS = 2000;
const FINDINGS = 120;
const ANSWERED = 100;
const DRAFT = 'The borrower maintains the authorizations listed in Schedule 6.';

type DraftCall = AiService['draft'];

/** How the stand-in model answers question number `n`: every third has no answer, every seventh fails. */
const standIn: DraftCall = async (input) => {
  const n = Number(/Question (\d+):/.exec(input.questionText)?.[1]);
  if (n % 7 === 0) return fail({ kind: 'unreachable', message: 'The model service cannot be reached' });
  if (n % 3 === 0) return ok({ status: 'none', text: '', sources: [] });
  return ok({ status: 'found', text: DRAFT, sources: [] });
};
const expectedOutcome = (n: number) => (n % 7 === 0 ? 'failed' : n % 3 === 0 ? 'noAnswer' : 'drafted');

function make(draft: DraftCall = standIn) {
  const opts: MockOptions = { latency: [0, 0] };
  const repo = memRepo(clock.now);
  const store = new Store({
    repo,
    ai: { ...mockAi(opts, repo), draft } as any,
    docs: mockDocuments(opts),
    fs: { pickFolders: null, pathFor: null },
    sheets: csvCodec,
    session: mockSession(opts),
    local: new MemoryLocal(),
    clock,
    ids,
  });
  return store;
}

const questionRows = (count: number) => Array.from({ length: count }, (_, index) => ({
  n: index + 1,
  text: `Question ${index + 1}: does clause ${index + 1} of the facility agreement bind the borrower?`,
  askedBy: 'Counsel',
  received: '2026-11-01',
  workstream: 'Financing',
  priority: 'High',
  response: '',
  respondedBy: '',
  responded: '',
  status: '',
} as const));

/** A deal with `count` imported questions and `FINDINGS` findings, as a large data room has. */
async function largeDeal(store: Store, count = QUESTIONS, name = 'Proseware') {
  await store.boot();
  const before = new Set(Object.keys(store.get().deals));
  await store.dispatch(CreateDeal, { name, folders: [] });
  const dealId = Object.keys(store.get().deals).find((id) => !before.has(id))!;
  await store.loadDeal(dealId);
  for (let i = 0; i < FINDINGS; i++) {
    await store.dispatch(CreateFinding, { dealId, title: `Finding ${i}`, workstream: 'Legal' }, { quiet: true });
  }
  const imported = await store.dispatch(ImportQuestions, { dealId, rows: questionRows(count) });
  expect(imported.ok).toBe(true);
  return dealId;
}

const numberOf = (text: string) => Number(/Question (\d+):/.exec(text)?.[1]);
const refusal = (result: { ok: boolean; error?: Failure }) => (result.ok ? null : result.error);
const questionAt = (store: Store, dealId: string, n: number) =>
  appState.dealQuestions(store.get(), dealId).find((question) => numberOf(question.text) === n)!;
const toastTexts = (store: Store) => store.get().ui.toasts.map((toast) => toast.text);

describe('the draft actions in the catalog', () => {
  it('are actions; request a draft does not ask first, draft all does (the window confirms it)', () => {
    expect(CATALOG.find((entry) => entry.name === 'RequestQuestionDraft')).toBe(RequestQuestionDraft);
    expect(CATALOG.find((entry) => entry.name === 'DraftAll')).toBe(DraftAll);
    expect(RequestQuestionDraft).toMatchObject({ kind: 'action', confirms: false });
    expect(DraftAll).toMatchObject({ kind: 'action', confirms: true });
  });

  it('reject inputs that are not ids', () => {
    expect(RequestQuestionDraft.input.safeParse({ dealId: 'd1' }).success).toBe(false);
    expect(DraftAll.input.safeParse({}).success).toBe(false);
  });
});

describe('the request a draft action', () => {
  it('returns how the draft ended for a question on a deal of 2,000 questions and 120 findings', async () => {
    const store = make();
    const dealId = await largeDeal(store);
    expect(Object.keys(store.get().questions).length).toBeGreaterThanOrEqual(QUESTIONS);
    for (const n of [1, 3, 7, 1500]) {
      const question = questionAt(store, dealId, n);
      const result = await RequestQuestionDraft.run(store, { dealId, questionId: question.id });
      expect(result).toEqual({ ok: true, value: { questionId: question.id, outcome: expectedOutcome(n) } });
    }
    expect(questionAt(store, dealId, 1).draft).toMatchObject({ status: 'found', text: DRAFT });
  });

  it('refuses a question that is on another deal and drafts nothing for either deal', async () => {
    let calls = 0;
    const store = make(async (input) => {
      calls++;
      return standIn(input);
    });
    const dealA = await largeDeal(store, 50);
    const dealB = await largeDeal(store, 50, 'Contoso');
    const other = questionAt(store, dealB, 4);
    const result = await RequestQuestionDraft.run(store, { dealId: dealA, questionId: other.id });
    expect(refusal(result)).toMatchObject({ kind: 'notFound' });
    expect(store.get().questions[other.id].draft).toBeUndefined();
    expect(calls).toBe(0);
  });

  it('passes a refused request through unchanged and starts no model call', async () => {
    let calls = 0;
    const store = make(async (input) => {
      calls++;
      return standIn(input);
    });
    const dealId = await largeDeal(store, 50);
    const closed = questionAt(store, dealId, 5);
    await store.dispatch(SetQuestionStatus, { dealId, questionId: closed.id, status: 'closed' }, { quiet: true });
    const result = await RequestQuestionDraft.run(store, { dealId, questionId: closed.id });
    expect(refusal(result)).toEqual({ kind: 'rejected', message: 'Only an open question can be drafted' });
    const missing = await RequestQuestionDraft.run(store, { dealId, questionId: ids.next('q') });
    expect(refusal(missing)).toMatchObject({ kind: 'notFound' });
    expect(calls).toBe(0);
  });

  it('ends as failed, with nothing left drafting, when the model service throws', async () => {
    const store = make(async () => { throw new Error('boom'); });
    const dealId = await largeDeal(store, 50);
    const question = questionAt(store, dealId, 2);
    const result = await RequestQuestionDraft.run(store, { dealId, questionId: question.id });
    expect(result).toEqual({ ok: true, value: { questionId: question.id, outcome: 'failed' } });
    expect(store.get().questions[question.id].draft?.status).toBe('failed');
  });
});

describe('the draft all action', { timeout: 60_000 }, () => {
  it('refuses a concurrent batch and calls the model once per question on a 2,000-question deal', async () => {
    const draft = vi.fn(standIn);
    const store = make(draft);
    const dealId = await largeDeal(store);
    const input = { dealId };
    const dispatch = vi.spyOn(store, 'dispatch');
    const [first, second] = await Promise.all([DraftAll.run(store, input), DraftAll.run(store, input)]);
    expect(first.ok && first.value).toHaveLength(QUESTIONS);
    const requests = dispatch.mock.calls.filter(([command]) => command === RequestDraft);
    expect(requests).toHaveLength(QUESTIONS);
    for (const [, input, options] of requests) {
      expect(options?.idempotencyKey).toBe('draft-' + (input as { questionId: string }).questionId);
    }
    const called = draft.mock.calls.map(([request]) => numberOf(request.questionText));
    expect(called.sort((a, b) => a - b)).toEqual(questionRows(QUESTIONS).map((row) => row.n));
    expect(refusal(second)).toEqual({ kind: 'rejected', message: 'A draft batch is already running for this deal' });
  });

  it('returns all 1,900 eligible outcomes and shows one summary among 2,000 questions', async () => {
    const store = make();
    const dealId = await largeDeal(store);
    const answered = appState.dealQuestions(store.get(), dealId).slice(0, ANSWERED);
    for (const question of answered) {
      await store.dispatch(SetResponse, { dealId, questionId: question.id, response: 'Sent.' }, { quiet: true });
    }
    const entries = await draftAll(store, dealId);
    if (!entries) throw new Error('draft all was refused');
    expect(entries).toHaveLength(QUESTIONS - ANSWERED);
    expect(new Set(entries.map((entry) => entry.questionId)).size).toBe(entries.length);
    for (const entry of entries) {
      const n = numberOf(store.get().questions[entry.questionId].text);
      expect(entry.outcome).toBe(expectedOutcome(n));
    }
    const answeredIds = new Set(answered.map((question) => question.id));
    expect(entries.some((entry) => answeredIds.has(entry.questionId))).toBe(false);
    const outcomes = Array.from({ length: QUESTIONS - ANSWERED }, (_, index) => expectedOutcome(ANSWERED + index + 1));
    const count = (outcome: string) => outcomes.filter((found) => found === outcome).length;
    expect(toastTexts(store).at(-1)).toBe(
      `${count('drafted')} drafted · ${count('noAnswer')} without an answer · ${count('failed')} failed`
      + '; review and accept');
    expect(store.get().ui.batch).toBeNull();
  });

  it('orders the eligible questions once per batch', async () => {
    const store = make();
    const dealId = await largeDeal(store, 4);
    const ordered = vi.spyOn(appState, 'dealQuestions');
    try {
      await draftAll(store, dealId);
      expect(ordered).toHaveBeenCalledTimes(1);
    } finally {
      ordered.mockRestore();
    }
  });

  it('returns no entries when nothing is left to draft', async () => {
    const store = make();
    const dealId = await largeDeal(store, 20);
    expect((await DraftAll.run(store, { dealId })).ok).toBe(true);
    const again = await DraftAll.run(store, { dealId });
    const left = again.ok ? again.value.filter((entry) => entry.outcome !== 'failed') : [];
    expect(left).toEqual([]);
    expect(store.get().ui.batch).toBeNull();
  });

  it('marks what a stop left undone as skipped', async () => {
    const store = make();
    const dealId = await largeDeal(store, 400);
    let started = 0;
    store.services.ai.draft = async (input) => {
      started++;
      if (started === 8) stopDraftAll(store, dealId);
      return standIn(input);
    };
    const result = await DraftAll.run(store, { dealId });
    const entries = result.ok ? result.value : [];
    expect(entries).toHaveLength(400);
    const skipped = entries.filter((entry) => entry.outcome === 'skipped').length;
    expect(skipped).toBeGreaterThan(300);
    expect(skipped + started).toBeGreaterThanOrEqual(400);
    expect(store.get().ui.batch).toBeNull();
  });

  it('marks a question answered while the batch ran as skipped, and never replaces its response', async () => {
    const store = make();
    const dealId = await largeDeal(store, 300);
    const target = questionAt(store, dealId, 299);
    const run = DraftAll.run(store, { dealId });
    await store.dispatch(SetResponse, { dealId, questionId: target.id, response: 'By hand.' }, { quiet: true });
    const result = await run;
    const entry = result.ok ? result.value.find((found) => found.questionId === target.id) : undefined;
    expect(entry?.outcome).toBe('skipped');
    expect(store.get().questions[target.id]).toMatchObject({ response: 'By hand.' });
  });

  it('skips a question deleted before its turn and sends no request for it', async () => {
    const asked: number[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = make(async (input) => {
      asked.push(numberOf(input.questionText));
      await held;
      return standIn(input);
    });
    const dealId = await largeDeal(store, 12);
    const target = questionAt(store, dealId, 12);
    const run = DraftAll.run(store, { dealId });
    try {
      expect((await store.dispatch(DeleteQuestion, { dealId, questionId: target.id }, { quiet: true })).ok)
        .toBe(true);
      expect(store.get().questions[target.id]).toBeUndefined();
      expect(store.get().tombstones[target.id]).toBeDefined();
    } finally {
      release();
    }
    const result = await run;
    const entry = result.ok ? result.value.find((found) => found.questionId === target.id) : undefined;
    expect(entry?.outcome).toBe('skipped');
    expect(asked).not.toContain(target.n);
  });

  it('leaves no batch showing when the model service throws', async () => {
    const store = make(async () => { throw new Error('boom'); });
    const dealId = await largeDeal(store, 40);
    const result = await DraftAll.run(store, { dealId });
    const entries = result.ok ? result.value : [];
    expect(entries.every((entry) => entry.outcome === 'failed')).toBe(true);
    expect(store.get().ui.batch).toBeNull();
  });
  it('shows no batch afterwards when the run itself throws', async () => {
    const store = make();
    const dealId = await largeDeal(store, 40);
    vi.spyOn(store, 'dispatch').mockRejectedValue(new Error('boom'));
    expect(await DraftAll.run(store, { dealId })).toEqual({ ok: false, error: { kind: 'failed', message: 'boom' } });
    expect(store.get().ui.batch).toBeNull();
  });

  it('refuses another batch until workers finish after a sibling throws', async () => {
    const store = make();
    const dealId = await largeDeal(store, 40);
    let releaseWorkers!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseWorkers = resolve;
    });
    vi.spyOn(store, 'dispatch').mockImplementation(async () => {
      await blocked;
      return fail({ kind: 'rejected', message: 'Test refusal' });
    }).mockRejectedValueOnce(new Error('boom'));
    const first = DraftAll.run(store, { dealId });
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    const second = DraftAll.run(store, { dealId });
    releaseWorkers();
    expect(refusal(await first)).toEqual({ kind: 'failed', message: 'boom' });
    expect(refusal(await second)).toMatchObject({ kind: 'rejected' });
    expect(store.get().ui.batch).toBeNull();
  });

  it('lets a batch run after a stop pressed while none was running', async () => {
    const store = make();
    const dealId = await largeDeal(store, 5);
    stopDraftAll(store, dealId);
    const result = await DraftAll.run(store, { dealId });
    expect(result.ok).toBe(true);
  });

  it('skips a question whose response is being typed, and asks the model nothing for it', async () => {
    const asked: string[] = [];
    const store = make(async (input) => {
      asked.push(input.questionId);
      return standIn(input);
    });
    const dealId = await largeDeal(store, 60);
    const typing = questionAt(store, dealId, 10);
    typingIn.add(typing.id);
    try {
      const result = await DraftAll.run(store, { dealId });
      const entry = result.ok ? result.value.find((found) => found.questionId === typing.id) : undefined;
      expect(entry?.outcome).toBe('skipped');
      expect(asked).not.toContain(typing.id);
    } finally {
      typingIn.delete(typing.id);
    }
  });

  it('reports a question whose draft was discarded while it was being made as gone', async () => {
    const store = make();
    const dealId = await largeDeal(store, 40);
    const target = questionAt(store, dealId, 1);
    store.services.ai.draft = async (input) => {
      if (input.questionId === target.id) {
        await store.dispatch(DiscardDraft, { dealId, questionId: target.id }, { quiet: true });
      }
      return standIn(input);
    };
    const result = await DraftAll.run(store, { dealId });
    const entry = result.ok ? result.value.find((found) => found.questionId === target.id) : undefined;
    expect(entry?.outcome).toBe('gone');
  });
});

describe('the window running draft all', () => {
  it('says there is nothing left to draft when nothing is eligible', async () => {
    const store = make();
    const dealId = await largeDeal(store, 5);
    for (const question of appState.dealQuestions(store.get(), dealId)) {
      await store.dispatch(SetResponse, { dealId, questionId: question.id, response: 'Done.' }, { quiet: true });
    }
    await draftAll(store, dealId);
    expect(toastTexts(store).at(-1)).toBe('Nothing left to draft');
  });
});

describe('stop drafting', () => {
  it('is a public action: it ends a running batch, and refuses when none runs', async () => {
    const release = deferred<void>();
    const asked: string[] = [];
    const store = make(async (input) => {
      asked.push(input.questionId);
      await release.promise;
      return standIn(input);
    });
    const dealId = await largeDeal(store, 9);
    expect(await StopDraftAll.run(store, { dealId })).toMatchObject({ ok: false, error: { kind: 'notFound' } });
    const run = DraftAll.run(store, { dealId });
    await vi.waitFor(() => expect(asked).toHaveLength(4));
    expect(await StopDraftAll.run(store, { dealId })).toMatchObject({ ok: true });
    release.resolve();
    const result = await run;
    expect(result.ok && result.value.filter((entry) => entry.outcome === 'skipped')).toHaveLength(5);
    expect(asked).toHaveLength(4);
  });
});

describe('local catalog diligence controls', () => {
  it('stops only the owning deal claim synchronously and waits for its workers to drain', async () => {
    const release = deferred<void>();
    const asked: string[] = [];
    const store = make(async (input) => {
      asked.push(input.questionId);
      await release.promise;
      return standIn(input);
    });
    const dealId = await largeDeal(store, 9);
    const window = windowCatalog(store);
    const stop = { name: 'StopDraftAll', input: { dealId } } as const;
    const run = DraftAll.run(store, { dealId });
    try {
      await vi.waitFor(() => expect(asked).toHaveLength(4));
      const other = make();
      expect(await windowCatalog(other).dispatch(stop)).toMatchObject({ ok: false });
      const stopping = window.dispatch(stop);
      expect(store.get().activity.batch?.stopping).toBe(true);
      expect(await stopping).toMatchObject({ ok: true });
      expect(await window.dispatch(stop)).toMatchObject({ ok: false });
      expect(await DraftAll.run(store, { dealId })).toMatchObject({ ok: false });
    } finally {
      release.resolve();
      await run;
    }
    expect(asked).toHaveLength(4);
    expect(await DraftAll.run(store, { dealId })).toMatchObject({ ok: true });
    expect(new Set(asked)).toEqual(new Set(Object.keys(store.get().questions)));
  });

  it('requires the local confirmation, pauses at sign-out and protects text held before debounce', async () => {
    const release = deferred<void>();
    const waiting = deferred<void>();
    const signedBackIn = deferred<void>();
    const asked: string[] = [];
    const store = make(async (input) => {
      asked.push(input.questionId);
      await release.promise;
      return standIn(input);
    });
    const dealId = await largeDeal(store, 9);
    const input = { name: 'ConfirmDraftAll', input: { dealId } } as const;
    const window = windowCatalog(store);
    expect(await window.dispatch(input)).toMatchObject({ ok: false });
    const { unsavedFields } = await import('../../src/app/fieldDrafts');
    const target = questionAt(store, dealId, 9);
    const key = `${target.id}:response`;
    const readOnly = vi.spyOn(store, 'readOnly').mockReturnValue(null);
    vi.spyOn(store, 'wait').mockImplementation(() => {
      waiting.resolve();
      return signedBackIn.promise;
    });
    store.ui({ route: { name: 'qa', dealId }, confirmDraftAll: true });
    const run = window.dispatch(input);
    try {
      await vi.waitFor(() => expect(asked).toHaveLength(4));
      readOnly.mockReturnValue('Sign in');
      release.resolve();
      await Promise.race([waiting.promise, run]);
      expect(asked).toHaveLength(4);
      unsavedFields.set(key, { text: 'Typed locally', base: target.response, rev: target.rev });
      readOnly.mockReturnValue(null);
      signedBackIn.resolve();
      expect(await run).toMatchObject({ ok: true });
      expect(store.get().questions[target.id]).toEqual(target);
      expect(new Set(asked)).toEqual(new Set(Object.keys(store.get().questions).filter((id) => id !== target.id)));
    } finally {
      release.resolve();
      signedBackIn.resolve();
      await run;
      unsavedFields.delete(key);
    }
  });
});

it('honors Stop in the same turn as Draft All confirmation', async () => {
  const draft = vi.fn(standIn);
  const store = make(draft);
  const dealId = await largeDeal(store, 1);
  const window = windowCatalog(store);
  store.ui({ route: { name: 'qa', dealId }, confirmDraftAll: true });
  const run = window.dispatch({ name: 'ConfirmDraftAll', input: { dealId } });
  const stopped = window.dispatch({ name: 'StopDraftAll', input: { dealId } });
  await run;
  expect(await stopped).toMatchObject({ ok: true });
  expect(draft).not.toHaveBeenCalled();
});
