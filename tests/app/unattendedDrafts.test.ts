// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { gate } from '../fixtures/gate';
import { runDraftAll } from '../../src/app/actions/draftAll';
import { holdDraftEdit } from '../../src/app/draftEditPresence';
import { RequestQuestionDraft } from '../../src/app/actions/requestQuestionDraft';
import { CreateDeal, EditDeal } from '../../src/app/commands/deals';
import { RequestDraft } from '../../src/app/commands/drafts';
import { CreateQuestion } from '../../src/app/commands/questions';
import { DRAFT_GIVE_UP_MS } from '../../src/app/store';
import { openDeal, startUnattended } from '../../src/app/unattended';
import type { Operation, Question } from '../../src/domain/model';
import { fail, ok, resultValue } from '../../src/domain/result';
import { copyRecoveryDisk, operationWrite, recoveryApp, recoveryDeal } from './recoveryKit';

async function prunedRequest() {
  const app = recoveryApp();
  const { store } = app;
  const dealId = await recoveryDeal(app);
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Which conditions remain outstanding?' }));
  const questionId = Object.keys(store.get().questions)[0];
  let finish!: () => void;
  const held = new Promise<void>((resolve) => { finish = resolve; });
  store.services.ai.draft = async () => {
    await held;
    return ok({ status: 'found', text: 'The conditions are listed in Schedule 2.', sources: [] });
  };
  try {
    const request = resultValue(await store.dispatch(RequestDraft, { dealId, questionId }));
    resultValue(await store.dispatch(CreateDeal, { name: 'Later deal', folders: [] }));
    const later = Object.keys(store.get().deals).find((id) => id !== dealId)!;
    // The same volume of journal traffic as the Undo retention regression.
    for (let edit = 0; edit < 300; edit++) {
      resultValue(await store.dispatch(EditDeal, { dealId: later, counterparty: `Counterparty ${edit}` }));
    }
    expect(resultValue(await app.repo.get('op', request.opId))).toBeNull();
    expect(store.get().questions[questionId].draft?.status).toBe('pending');
    return { saved: copyRecoveryDisk(app.saved), dealId, questionId, request };
  } finally {
    finish();
    await store.quiesce();
    store.closing();
    store.dispose();
    await app.repo.close();
  }
}

test('a pruned request gives up only after the draft has been observed for the existing wait', async () => {
  const { saved, dealId, questionId, request } = await prunedRequest();
  const { store, repo } = recoveryApp(saved);
  const draft = vi.fn(async () => ok({ status: 'found' as const, text: 'See Schedule 2.', sources: [] }));
  store.services.ai.draft = draft;
  store.services.clock.now = () => new Date(Date.now()).toISOString();
  const stop = startUnattended(store);
  try {
    await store.boot();
    expect(store.get().dealLoad[dealId]).toBeUndefined();
    vi.useFakeTimers();
    await openDeal(store, dealId);
    await vi.advanceTimersByTimeAsync(DRAFT_GIVE_UP_MS - 1);
    expect(store.get().questions[questionId].draft).toMatchObject({ opId: request.opId, status: 'pending' });
    await vi.advanceTimersByTimeAsync(1);
    expect(store.get().questions[questionId].draft).toMatchObject({ opId: request.opId, status: 'failed' });
    expect(draft).not.toHaveBeenCalled();
    expect(await RequestQuestionDraft.run(store, { dealId, questionId })).toMatchObject({
      ok: true, value: { questionId, outcome: 'drafted' },
    });
    expect(draft).toHaveBeenCalledOnce();
  } finally {
    stop();
    vi.useRealTimers();
    await store.quiesce();
    store.closing();
    store.dispose();
    await repo.close();
  }
});

async function interruptedDrafts() {
  const app = recoveryApp();
  const { store, repo } = app;
  const dealId = await recoveryDeal(app);
  for (const text of ['What is the cap?', 'When does it expire?']) {
    resultValue(await store.dispatch(CreateQuestion, { dealId, text }));
  }
  const [returned, orphan] = Object.values(store.get().questions);
  let returnAnswer!: () => void;
  const returning = new Promise<void>((resolve) => { returnAnswer = resolve; });
  let finish!: () => void;
  const held = new Promise<void>((resolve) => { finish = resolve; });
  store.services.ai.draft = async ({ questionId }) => {
    await (questionId === returned.id ? returning : held);
    return ok({ status: 'found', text: 'The cap is specified in the credit agreement.', sources: [] });
  };
  const transact = repo.transaction.bind(repo);
  try {
    const request = resultValue(await store.dispatch(RequestDraft, { dealId, questionId: returned.id }));
    resultValue(await store.dispatch(RequestDraft, { dealId, questionId: orphan.id }));
    repo.transaction = async (batch) => {
      if (batch.writes.some((write) => write.kind === 'question')) {
        return fail({ kind: 'unreachable', message: 'Fixture shared folder is unavailable' });
      }
      return transact(batch);
    };
    returnAnswer();
    await store.settled(request.opId);
    const journal = resultValue(await repo.list('op')).map((row) => row.envelope.data as Operation);
    const kept = journal.find((op) => op.command === 'ApplyDraft' && op.state === 'pending');
    expect(kept).toBeDefined();
    return { saved: copyRecoveryDisk(app.saved), dealId, returned, orphan, request };
  } finally {
    repo.transaction = transact;
    returnAnswer();
    finish();
    await store.quiesce();
    store.closing();
    store.dispose();
    await repo.close();
  }
}

test('pending deal work adopts kept draft text and fails the orphan before a route opens', async () => {
  const { saved, dealId, returned, orphan, request } = await interruptedDrafts();
  const { store, repo } = recoveryApp(saved);
  const draft = vi.spyOn(store.services.ai, 'draft');
  const gaps = vi.spyOn(store.services.ai, 'gaps');
  const list = vi.spyOn(repo, 'list');
  const stop = startUnattended(store);
  try {
    await store.boot();
    await vi.waitFor(async () => {
      const reply = resultValue(await repo.get('question', returned.id))?.envelope.data as Question;
      const abandoned = resultValue(await repo.get('question', orphan.id))?.envelope.data as Question;
      expect(reply.draft).toMatchObject({
        status: 'found', opId: request.opId, text: 'The cap is specified in the credit agreement.',
      });
      expect(abandoned.draft?.status).toBe('failed');
    });
    expect(list.mock.calls.filter(([kind]) => kind === 'question')).toEqual([['question', dealId]]);
    expect(draft).not.toHaveBeenCalled();
    expect(gaps).not.toHaveBeenCalled();
  } finally {
    stop();
    await store.quiesce();
    store.closing();
    store.dispose();
    await repo.close();
  }
});

test('a kept reply that lands during startup cannot be hidden by the earlier deal snapshot', async () => {
  const { saved, dealId, returned } = await interruptedDrafts();
  const { store, repo } = recoveryApp(saved);
  let entered!: () => void;
  const reading = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const list = repo.list.bind(repo);
  repo.list = async (...args) => {
    const snapshot = await list(...args);
    if (args[0] === 'question') {
      entered();
      await held;
    }
    return snapshot;
  };
  const stop = startUnattended(store);
  try {
    await store.boot();
    await reading;
    await vi.waitFor(async () => {
      const reply = resultValue(await repo.get('question', returned.id))?.envelope.data as Question;
      expect(reply.draft?.status).toBe('found');
    });
    release();
    await store.loadDeal(dealId, { gaps: false });
    expect(store.get().questions[returned.id].draft?.status).toBe('found');
    const durable = resultValue(await repo.get('question', returned.id))?.envelope.data as Question;
    expect(durable.draft).toEqual(store.get().questions[returned.id].draft);
  } finally {
    release();
    stop();
    await store.quiesce();
    store.closing();
    store.dispose();
    await repo.close();
  }
});

test.each([1, 2])('retirement journals a returned draft after %i refused appends', async (refusals) => {
  const app = recoveryApp();
  const { store, repo } = app;
  const dealId = await recoveryDeal(app);
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Which conditions remain?' }));
  const questionId = Object.keys(store.get().questions)[0];
  const answer = gate<void>();
  const text = 'The conditions are listed in Schedule 2.';
  store.services.ai.draft = async () => {
    await answer.promise;
    return ok({ status: 'found', text, sources: [] });
  };
  const transact = repo.transaction.bind(repo);
  const retiringAppend = gate<void>();
  let remaining = refusals;
  try {
    const request = resultValue(await store.dispatch(RequestDraft, { dealId, questionId }));
    repo.transaction = async (batch) => {
      if (!operationWrite(batch, 'ApplyDraft', 'pending')) return transact(batch);
      if (remaining-- === 0) return transact(batch);
      if (store.quiescing) retiringAppend.resolve();
      return fail({ kind: 'unreachable', message: 'Fixture shared folder is unavailable' });
    };
    answer.resolve();
    await store.settled(request.opId);
    vi.useFakeTimers();
    const retiring = store.quiesce();
    if (refusals === 2) {
      await Promise.race([retiring, retiringAppend.promise]);
      await vi.advanceTimersByTimeAsync(store.replyWait.first);
    }
    await retiring;
    const journal = resultValue(await repo.list('op')).map((row) => row.envelope.data as Operation);
    expect(journal).toContainEqual(expect.objectContaining({
      command: 'ApplyDraft', state: 'pending',
      input: expect.objectContaining({ result: expect.objectContaining({ text }) }),
    }));
  } finally {
    answer.resolve();
    repo.transaction = transact;
    vi.useRealTimers();
    await store.quiesce();
    store.closing();
    store.dispose();
    await repo.close();
  }
});

test('draft all skips a held response before dispatching a draft request', async () => {
  const app = recoveryApp();
  const { store, repo } = app;
  const dealId = await recoveryDeal(app);
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Which conditions remain?' }));
  const questionId = Object.keys(store.get().questions)[0];
  const release = holdDraftEdit(store, { dealId, questionId, field: 'response' });
  const dispatched = vi.spyOn(store, 'dispatch');
  try {
    expect(resultValue(await runDraftAll(store, dealId))).toEqual([{ questionId, outcome: 'skipped' }]);
    expect(dispatched.mock.calls.map(([command]) => command.name)).not.toContain('RequestDraft');
  } finally {
    release();
    await store.quiesce();
    store.closing();
    store.dispose();
    await repo.close();
  }
});
