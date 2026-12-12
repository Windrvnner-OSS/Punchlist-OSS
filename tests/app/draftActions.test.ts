import { diligenceQuestions } from '../backend/dealList';
import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// Request a draft and draft all open questions are actions: they return how each question ended as data (#1626).
import { expectOk } from '../expectOk';
import { chained } from '../../src/domain/errors';
import { describe, expect, it, vi } from 'vitest';
import { CATALOG } from '../fixtures/catalogEntries';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { DraftAll, runDraftAll, StopDraftAll, stopDraftAll } from '../../src/app/actions/draftAll';
import { RequestQuestionDraft } from '../../src/app/actions/requestQuestionDraft';
import { DiscardDraft, RequestDraft } from '../../src/app/commands/drafts';
import { CreateFinding } from '../../src/app/commands/findings';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { DeleteQuestion, SetResponse, SetQuestionStatus } from '../../src/app/commands/questions';
import { CreateDeal } from '../../src/app/commands/deals';
import { Store } from '../../src/app/store';
import { MemoryLocal } from '../adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession, type MockOptions } from '../adapters/mocks';
import { memRepo } from '../adapters/memRepo';
import * as appState from '../../src/app/state';
import { fail, ok, type Failure } from '../../src/domain/result';
import type { ImportRow } from '../../src/domain/importExport';
import type { AiService } from '../../src/ports';
import { deferred } from '../host/hostLifecycleHarness';
import { draftBatch } from './draftBatchFixture';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { render } from '../../src/cli/output';

vi.setConfig(processDeadlines('testTimeout'));



let tick = 0;
const clock = { now: () => new Date(Date.UTC(2026, 10, 9, 16, 0, 0, tick++)).toISOString() };
let seq = 0;
const ids = { next: (prefix: string) => `${prefix}_01HXXXXXXXXXXXXXXXXV${String(seq++).padStart(6, '0')}` };
const QUESTIONS = 2000;
const FINDINGS = 120;
const ANSWERED = 100;
const DRAFT = 'The borrower maintains the authorizations listed in Schedule 6.';

type DraftCall = AiService['draft'];
const wording = diligenceQuestions();
const numbers = new Map(wording.map((text, index) => [text, index + 1]));

function numberOf(text: string) {
  const number = numbers.get(text);
  if (number === undefined) throw new Error(`Unexpected draft question: ${text}`);
  return number;
}

/** How the stand-in model answers question number `n`: every third has no answer, every seventh fails. */
const standIn: DraftCall = async (input) => {
  const n = numberOf(input.questionText);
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
    fs: {},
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
  text: wording[index],
  askedBy: 'Counsel',
  received: '2026-11-01',
  workstream: 'Financing',
  priority: 'High',
  response: '',
  respondedBy: '',
  responded: '',
  status: '',
} as const));

/** A deal with imported questions and `FINDINGS` findings, as a large data room has. */
async function largeDeal(store: Store, input: number | ImportRow[] = QUESTIONS, name = 'Proseware') {
  await store.boot();
  const before = new Set(Object.keys(store.get().deals));
  await store.dispatch(CreateDeal, { name, folders: [] });
  const dealId = Object.keys(store.get().deals).find((id) => !before.has(id))!;
  await store.loadDeal(dealId);
  for (let i = 0; i < FINDINGS; i++) {
    await store.dispatch(CreateFinding, { dealId, title: `Finding ${i}`, workstream: 'Legal' }, { quiet: true });
  }
  const rows = typeof input === 'number' ? questionRows(input) : input;
  const imported = await store.dispatch(ImportQuestions, { dealId, rows });
  expectOk(imported);
  return dealId;
}

const refusal = (result: { ok: boolean; error?: Failure }) => (result.ok ? null : result.error);
const questionAt = (store: Store, dealId: string, n: number) =>
  appState.dealQuestions(store.get(), dealId).find((question) => question.n === n)!;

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
      expect(result).toMatchObject({ ok: true, value: { questionId: question.id, outcome: expectedOutcome(n) } });
      // a failed draft always says why
      if (expectedOutcome(n) === 'failed') expect(result.ok && result.value.error).toBeTruthy();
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
    expect(result).toMatchObject({
      ok: true, value: { questionId: question.id, outcome: 'failed', error: expect.stringContaining('boom') },
    });
    expect(store.get().questions[question.id].draft?.status).toBe('failed');
  });
});

function observeDraftRequests(store: Store) {
  const requests: { questionId: string; key?: string }[] = [];
  const dispatch = store.dispatch.bind(store);
  store.dispatch = async (command, input, options, beforePlanning) => {
    if (command === RequestDraft) {
      requests.push({ questionId: (input as { questionId: string }).questionId, key: options?.idempotencyKey });
    }
    return dispatch(command, input, options, beforePlanning);
  };
  return requests;
}

describe('the draft all action', () => {
  draftBatch('refuses a concurrent batch and calls the model once per question', QUESTIONS, async (gate) => {
    const called: number[] = [];
    const store = make(async (request) => {
      called.push(numberOf(request.questionText));
      return standIn(request);
    });
    const dealId = await largeDeal(store);
    const input = { dealId };
    const requests = observeDraftRequests(store);
    gate(store);
    const [first, second] = await Promise.all([DraftAll.run(store, input), DraftAll.run(store, input)]);
    expect(first.ok && first.value).toHaveLength(QUESTIONS);
    expect(requests).toHaveLength(QUESTIONS);
    for (const { questionId, key } of requests) expect(key).toBe('draft-' + questionId);
    expect(called.sort((a, b) => a - b)).toEqual(questionRows(QUESTIONS).map((row) => row.n));
    expect(refusal(second)).toEqual({ kind: 'rejected', message: 'A draft batch is already running for this deal' });
  });

  draftBatch('returns all 1,900 eligible outcomes among 2,000 questions', QUESTIONS - ANSWERED, async (gate) => {
    const store = make();
    const dealId = await largeDeal(store);
    const answered = appState.dealQuestions(store.get(), dealId).slice(0, ANSWERED);
    for (const question of answered) {
      await store.dispatch(SetResponse, { dealId, questionId: question.id, response: 'Sent.' }, { quiet: true });
    }
    gate(store);
    const result = await DraftAll.run(store, { dealId });
    if (!result.ok) throw chained(result.error.message, result.error);
    const entries = result.value;
    expect(entries).toHaveLength(QUESTIONS - ANSWERED);
    expect(new Set(entries.map((entry) => entry.questionId)).size).toBe(entries.length);
    for (const entry of entries) {
      const n = numberOf(store.get().questions[entry.questionId].text);
      expect(entry.outcome).toBe(expectedOutcome(n));
    }
    const answeredIds = new Set(answered.map((question) => question.id));
    expect(entries.some((entry) => answeredIds.has(entry.questionId))).toBe(false);
    expect(store.get().activity.batch).toBeNull();
  });

  it('orders the eligible questions once per batch', async () => {
    const store = make();
    const dealId = await largeDeal(store, 4);
    const ordered = vi.spyOn(appState, 'dealQuestions');
    try {
      await runDraftAll(store, dealId);
      expect(ordered).toHaveBeenCalledTimes(1);
    } finally {
      ordered.mockRestore();
    }
  });

  it('returns no entries when nothing is left to draft', async () => {
    const store = make();
    const dealId = await largeDeal(store, 20);
    const first = await DraftAll.run(store, { dealId });
    expectOk(first);
    // only a question that found nothing, or failed, is asked again: new documents may answer it
    const unanswered = new Set((first.ok ? first.value : [])
      .filter((entry) => entry.outcome === 'noAnswer' || entry.outcome === 'failed').map((entry) => entry.questionId));
    const again = await DraftAll.run(store, { dealId });
    const left = again.ok ? again.value.filter((entry) => !unanswered.has(entry.questionId)) : [];
    expect(left).toEqual([]);
    expect(store.get().activity.batch).toBeNull();
  });

  it('asks again exactly the questions that found nothing or failed, and carries why a draft failed', async () => {
    const store = make();
    const dealId = await largeDeal(store, 20);
    const first = await DraftAll.run(store, { dealId });
    const entries = first.ok ? first.value : [];
    const unanswered = entries.filter((entry) => entry.outcome === 'noAnswer' || entry.outcome === 'failed');
    expect(unanswered.length).toBeGreaterThan(3);
    for (const entry of entries.filter((one) => one.outcome === 'failed')) expect(entry.error).toBeTruthy();
    for (const entry of entries.filter((one) => one.outcome === 'noAnswer')) {
      const question = store.get().questions[entry.questionId];
      expect([question.response, question.draft?.text]).toEqual(['', '']);
    }
    const again = await DraftAll.run(store, { dealId });
    const askedAgain = (again.ok ? again.value : []).map((entry) => entry.questionId).sort();
    expect(askedAgain).toEqual(unanswered.map((entry) => entry.questionId).sort());
  });

  it('identifies a stopped 2,000-question batch and keeps committed drafts and every outcome', async () => {
    const store = make();
    const texts = portfolioQuestions();
    const dealId = await largeDeal(store, questionRows(QUESTIONS).map((row, at) => ({ ...row, text: texts[at] })));
    const started = new Set<string>();
    const held = deferred<void>();
    const release = deferred<void>();
    store.services.ai.draft = async (input) => {
      started.add(input.questionId);
      if (started.size === 8) {
        held.resolve();
        await release.promise;
      }
      return ok({ status: 'found', text: DRAFT, sources: [] });
    };
    const run = DraftAll.run(store, { dealId });
    await held.promise;
    const committed = appState.dealQuestions(store.get(), dealId)
      .filter((question) => question.draft?.status === 'found');
    const stopped = await createCatalogSession(store).dispatch({ name: 'StopDraftAll', input: { dealId } });
    release.resolve();
    const result = await run;
    const data = { outcome: 'stopped', dealId };
    expect(stopped).toEqual(ok({ kind: 'action', data }));
    expect(render('stop drafting', null, stopped, 'text')).toEqual({
      code: 0,
      text: `Stopping Draft All for deal ${dealId}`,
    });
    const json = render('stop drafting', null, stopped, 'json');
    expect(json.code).toBe(0);
    expect(JSON.parse(json.text)).toMatchObject({ ok: true, data });
    expect(committed.length).toBeGreaterThan(0);
    for (const question of committed) {
      expect(store.get().questions[question.id].draft).toEqual(question.draft);
    }
    expectOk(result);
    expect(result.value.map((entry) => entry.questionId)).toEqual(appState.dealQuestions(store.get(), dealId)
      .map((question) => question.id));
    for (const { questionId, outcome } of result.value) {
      expect(outcome).toBe(started.has(questionId) ? 'drafted' : 'skipped');
    }
    expect(started.size).toBeLessThan(QUESTIONS);
    expect(store.get().activity.batch).toBeNull();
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
      expectOk(await store.dispatch(DeleteQuestion, { dealId, questionId: target.id }, { quiet: true }));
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
    expect(store.get().activity.batch).toBeNull();
  });
  it('shows no batch afterwards when the run itself throws', async () => {
    const store = make();
    const dealId = await largeDeal(store, 40);
    vi.spyOn(store, 'dispatch').mockRejectedValue(new Error('boom'));
    expect(await DraftAll.run(store, { dealId })).toEqual({ ok: false, error: { kind: 'failed', message: 'boom' } });
    expect(store.get().activity.batch).toBeNull();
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
    expect(store.get().activity.batch).toBeNull();
  });

  it('lets a batch run after a stop pressed while none was running', async () => {
    const store = make();
    const dealId = await largeDeal(store, 5);
    stopDraftAll(store, dealId);
    const result = await DraftAll.run(store, { dealId });
    expectOk(result);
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
    const session = createCatalogSession(store);
    const stop = { name: 'StopDraftAll', input: { dealId } } as const;
    const run = DraftAll.run(store, { dealId });
    try {
      await vi.waitFor(() => expect(asked).toHaveLength(4));
      const other = make();
      expect(await createCatalogSession(other).dispatch(stop)).toMatchObject({ ok: false });
      const stopping = session.dispatch(stop);
      expect(store.get().activity.batch?.stopping).toBe(true);
      expect(await stopping).toMatchObject({ ok: true });
      expect(await session.dispatch(stop)).toMatchObject({ ok: false });
      expect(await DraftAll.run(store, { dealId })).toMatchObject({ ok: false });
    } finally {
      release.resolve();
      await run;
    }
    expect(asked).toHaveLength(4);
    expect(await DraftAll.run(store, { dealId })).toMatchObject({ ok: true });
    expect(new Set(asked)).toEqual(new Set(Object.keys(store.get().questions)));
  });
});
