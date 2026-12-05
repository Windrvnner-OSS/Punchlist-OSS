import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { ok, resultValue } from '../../src/domain/result';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { KEPT_TEXT_KEY } from '../../src/ports';
import type { Operation, Question } from '../../src/domain/model';
import type { SuggestedEntry } from '../../src/domain/suggested';
import { control } from '../../src/control';
import { STALE_MS } from '../../src/app/store';
import { holdDraftEdit } from '../../src/app/draftEditPresence';
import { runDraftAll } from '../../src/app/actions/draftAll';
import { openDeal } from '../../src/app/unattended';
import {
  base, buildFixture, cleanFixture, fixture, gate, fixtureCall, processHost, processTimeout, seed, undo,
  workbookTimeout,
} from './hostLifecycleHarness';

import {
  draftRecoveryHost, durableQuestion, durableQuestions, gatedRecoveryHost, hasHostOffice, seedChatAttachment,
  seedWorkbook,
} from './hostWorkData';
import './hostWorkStartup';
import './hostWorkReassociation';

beforeAll(() => buildFixture(), processTimeout);
afterAll(() => cleanFixture());

test('an unattached host starts folder discovery for its deals', async () => {
  const options = fixture();
  const { dealId } = await seed(options);
  const findFolders = vi.fn(async () => ok({ missing: 0, tops: [], placed: 0 }));
  const host = resultValue(await startHost({
    ...options,
    storeServices(backend) {
      return { ...hostServices(backend), docs: { ...backend.docs, findFolders } };
    },
  }));
  try {
    expect(findFolders).toHaveBeenCalledExactlyOnceWith([dealId]);
  } finally {
    await host.close();
  }
}, processTimeout);

test('retirement stops Store waits before admitted work completes', async () => {
  const options = fixture();
  const host = resultValue(await startHost({ ...options, storeServices: hostServices }));
  const started = gate<void>();
  const release = gate<void>();
  const retired = gate<boolean>();
  const admitted = host.accept(async ({ store }) => {
    started.resolve();
    await release.promise;
    retired.resolve(store.quiescing);
    return ok(undefined);
  });
  await started.promise;
  const closing = host.close();
  await setImmediate();
  release.resolve();
  try {
    expect(await retired.promise).toBe(true);
  } finally {
    await admitted;
    await closing;
  }
}, processTimeout);

test('a kept response protects a question at the empty-response RequestDraft boundary', async () => {
  const options = fixture();
  const input = await seed(options);
  const draft = vi.fn(async () => ok({ status: 'found' as const, text: 'Model answer', sources: [] }));
  const host = resultValue(await startHost({
    ...options,
    storeServices(backend) {
      return { ...hostServices(backend), ai: { ...backend.ai, draft } };
    },
  }));
  try {
    const result = await host.accept(async ({ store }) => {
      await store.loadDeal(input.dealId, { gaps: false });
      const q = store.get().questions[input.questionId];
      await store.services.local.write(KEPT_TEXT_KEY, {
        'edit-field': [[`${q.id}:response`, { text: 'Unsaved response', base: q.response, rev: q.rev }]],
      });
      const result = await store.dispatch(store.commandNamed('RequestDraft')!, { ...input, empty: true });
      if (result.ok) await store.settled(result.value.opId);
      expect(store.get().questions[q.id]).toEqual(q);
      return result;
    });
    expect(result.ok).toBe(false);
    expect(draft).not.toHaveBeenCalled();
  } finally {
    await host.close();
  }
}, processTimeout);

test('an explicit deal open joins draft recovery after record publication', async () => {
  const options = fixture();
  const input = await seed(options);
  const returning = gate<void>();
  const requested = gate<void>();
  const first = await draftRecoveryHost(options, requested.resolve, returning.promise);
  const recoveryRead = gate<void>();
  const releaseRecovery = gate<void>();
  try {
    const requestedDraft = resultValue(await first.accept(async ({ store }) => {
      await store.loadDeal(input.dealId, { gaps: false });
      return store.dispatch(store.commandNamed('RequestDraft')!, input);
    }));
    await requested.promise;
    const gaps = vi.fn(async () => ok([]));
    const responses = vi.fn(async () => ok({ heard: [], marked: [] }));
    const listQuestions = vi.fn();
    const other = await gatedRecoveryHost(options, {
      pause: releaseRecovery.promise, reading: recoveryRead.resolve, gaps, responses, listQuestions,
    });
    try {
      await recoveryRead.promise;
      const store = other.active()!.store;
      expect(store.get().questions[input.questionId].draft?.opId).toBe(requestedDraft.opId);
      const opened = openDeal(store, input.dealId);
      await setImmediate();
      expect(gaps).not.toHaveBeenCalled();
      expect(responses).not.toHaveBeenCalled();
      releaseRecovery.resolve();
      await opened;
      expect(gaps).toHaveBeenCalledOnce();
      expect(responses).toHaveBeenCalledOnce();
      expect(listQuestions).toHaveBeenCalledExactlyOnceWith('question', input.dealId);
      expect(store.get().questions[input.questionId].draft?.status).toBe('pending');
      returning.resolve();
      await first.active()!.store.settled(requestedDraft.opId);
      expect((await durableQuestion(options, input.questionId)).draft).toMatchObject({
        opId: requestedDraft.opId, status: 'found', text: 'Returned answer',
      });
      const journal = resultValue(await other.active()!.backend.repo.list('op'));
      const replies = journal.map((row) => row.envelope.data as Operation)
        .filter((op) => op.command === 'ApplyDraft' && op.state === 'succeeded');
      expect(replies).toHaveLength(1);
    } finally {
      releaseRecovery.resolve();
      await other.close();
    }
  } finally {
    returning.resolve();
    await first.close();
  }
}, processTimeout);

test('accepted chat persists the answer and suggestions after all clients detach', async () => {
  const options = fixture();
  const input = await seed(options, undefined, undefined, ['Please provide the operating budget.']);
  const attachment = await seedChatAttachment(options, input.dealId);
  const host = await processHost(options, base, {
    PUNCHLIST_FIXTURE_WORK: 'chat', PUNCHLIST_FIXTURE_HOLD_SUGGESTION: '1',
  });
  const text = 'What is covered by the operating agreement?';
  const key = `deal:${input.dealId}`;
  try {
    host.ipc.send('command', {
      kind: 'chat', value: { dealId: input.dealId, text, attachments: [attachment] }, id: 'submitted',
    });
    const accepted = await host.control.next('private result');
    expect(accepted).toMatchObject({ result: { ok: true, value: { key, messageId: expect.any(String) } } });
    const { messageId } = accepted.result.value;
    expect(await host.control.next('answer started')).toMatchObject({ attachments: [attachment] });
    host.caller.kill('SIGKILL');
    await host.callerExit;
    await host.control.next('detach');
    host.control.send('release answer');
    expect(await host.control.next('suggestion')).toContain(input.questionId);
    await fixtureCall(host, 'edit', input);
    host.control.send('release suggestion');
    const proposed = await fixtureCall(host, 'proposed', { key, messageId }) as SuggestedEntry[];
    expect(proposed.map(({ text }) => text)).toEqual(expect.arrayContaining([
      'Please provide the operating budget.',
    ]));
    expect(proposed.map(({ question }) => question)).not.toContain(input.questionId);
    const questions = Object.values(await fixtureCall(host, 'questions') as Record<string, Question>);
    expect(questions.map(({ text }) => text)).toEqual(expect.arrayContaining([
      'What reports are due quarterly?', 'When does the operating covenant start?',
    ]));
    const ops = Object.values(await fixtureCall(host, 'ops') as Record<string, Operation>);
    const imports = ops.filter(({ command, state }) => command === 'ImportQuestions' && state === 'succeeded');
    expect(imports).toHaveLength(1);
    await undo(host, imports[0].id);
    expect(Object.keys(await fixtureCall(host, 'questions') as Record<string, Question>)).toHaveLength(2);
    expect(await fixtureCall(host, 'work calls')).toMatchObject({ answers: 1, suggestions: 1 });
    process.kill(host.pid, 'SIGKILL');
    await host.eof;
  } finally {
    await host.close();
  }
  const restarted = await processHost(options, base + 1, { PUNCHLIST_FIXTURE_WORK: 'chat' });
  try {
    expect(await fixtureCall(restarted, 'thread', key)).toMatchObject([
      { role: 'me', state: 'done', text, attached: [attachment] },
      { role: 'ai', state: 'done', text: 'The agreement covers operating costs.' },
    ]);
    expect(await fixtureCall(restarted, 'work calls')).toMatchObject({ answers: 0, suggestions: 0 });
  } finally {
    await restarted.close();
  }
}, processTimeout);

test('an unanswered accepted chat is retryable after the host dies', async () => {
  const options = fixture();
  const input = await seed(options);
  const env = { PUNCHLIST_FIXTURE_WORK: 'chat' };
  const host = await processHost(options, base, env);
  const text = 'What does the operating agreement cover?';
  const key = `deal:${input.dealId}`;
  try {
    host.ipc.send('command', { kind: 'chat', value: { dealId: input.dealId, text }, id: 'submitted' });
    expect(await host.control.next('private result')).toMatchObject({ result: { ok: true, value: { key } } });
    await host.control.next('answer started');
    process.kill(host.pid, 'SIGKILL');
    await host.hostExit;
    await host.eof;
  } finally {
    host.control.send('release answer');
    await host.close();
  }
  const restarted = await processHost(options, base + 1, env);
  try {
    const restored = await fixtureCall(restarted, 'thread', key) as { id: string }[];
    expect(restored).toMatchObject([
      { role: 'me', state: 'done', text },
      { role: 'ai', state: 'failed', text: '' },
    ]);
    expect(await fixtureCall(restarted, 'work calls')).toMatchObject({ answers: 0, suggestions: 0 });
    const messageId = restored[1].id;
    restarted.ipc.send('command', {
      kind: 'retry answer', value: { dealId: input.dealId, messageId }, id: 'retried',
    });
    expect(await restarted.control.next('answer started')).toMatchObject({ message: text, runId: messageId });
    restarted.control.send('release answer');
    expect(await restarted.ipc.next('retried')).toMatchObject({ ok: true });
    expect(await fixtureCall(restarted, 'thread', key)).toMatchObject([
      { role: 'me', state: 'done', text },
      { role: 'ai', state: 'done', text: 'The agreement covers operating costs.' },
    ]);
  } finally {
    await restarted.close();
  }
}, processTimeout);

test('accepted draft-all work finishes after the caller detaches', async () => {
  const options = fixture();
  const input = await seed(options);
  const host = await processHost(options, base, { PUNCHLIST_FIXTURE_WORK: 'draft' });
  try {
    host.ipc.send('command', { kind: 'draft all', value: input.dealId, id: 'batch' });
    expect(await host.control.next('draft started')).toBe(input.questionId);
    host.caller.kill('SIGKILL');
    await host.callerExit;
    await host.control.next('detach');
    host.control.send('release draft');
    expect(await host.control.next('private result')).toMatchObject({
      connected: false,
      result: { ok: true, value: [{ questionId: input.questionId, outcome: 'drafted' }] },
    });
    const saved = await durableQuestion(options, input.questionId);
    expect(saved.draft).toMatchObject({ status: 'found', text: 'Drafted from the agreement.' });
  } finally {
    await host.close();
  }
}, processTimeout);

test('restart exposes Retry for an orphaned draft request without opening its deal', async () => {
  const options = fixture();
  const input = await seed(options, undefined, undefined, [
    'Which signed consents are already filed?', 'Which permits remain outstanding?',
    'Who holds the performance guarantees?', 'Where is the insurance schedule?', 'What is the next reporting date?',
  ]);
  const env = { PUNCHLIST_FIXTURE_WORK: 'draft' };
  const host = await processHost(options, base, env);
  try {
    host.ipc.send('command', { kind: 'draft all', value: input.dealId, id: 'batch' });
    const started = [];
    // The next worker begins only after one of the four admitted rows has been written.
    for (let index = 0; index < 5; index++) started.push(await host.control.next('draft started'));
    expect(new Set(started).size).toBe(5);
    expect(started).toContain(input.questionId);
    process.kill(host.pid, 'SIGKILL');
    await host.hostExit;
    await host.eof;
  } finally {
    await host.close();
  }
  const rows = await durableQuestions(options, input.dealId);
  const completed = rows.find((row) => row.text === 'Which signed consents are already filed?')!;
  const unstarted = rows.find((row) => !row.draft)!;
  expect(completed.draft?.status).toBe('found');
  expect(rows.filter((row) => !row.draft)).toHaveLength(1);
  const orphan = rows.find(({ id }) => id === input.questionId)!;
  expect(orphan.draft?.status).toBe('pending');
  const restarted = await processHost(options, base + STALE_MS + 1, env);
  try {
    await restarted.control.next('target');
    const failed = await durableQuestion(options, input.questionId);
    expect(failed.draft).toMatchObject({ opId: orphan.draft?.opId, status: 'failed' });
    expect(await durableQuestion(options, completed.id)).toEqual(completed);
    expect(await durableQuestion(options, unstarted.id)).toEqual(unstarted);
    restarted.ipc.send('command', {
      kind: 'draft retry', value: { dealId: input.dealId, questionId: input.questionId }, id: 'retry',
    });
    expect(await restarted.control.next('draft started')).toBe(input.questionId);
    restarted.control.send('release draft');
    expect(await restarted.ipc.next('retry')).toMatchObject({
      ok: true, value: { questionId: input.questionId, outcome: 'drafted' },
    });
    expect((await durableQuestion(options, input.questionId)).draft?.status).toBe('found');
  } finally {
    await restarted.close();
  }
}, processTimeout);

const workbookTest = test.skipIf(!hasHostOffice);

workbookTest('busy log retry after detach saves the original workbook and preserves file edits', async () => {
  const options = fixture();
  const { input, log, env, read, lenderQuestion } = await seedWorkbook(options);
  const lock = path.join(log.folder, `.~lock.${log.file}#`);
  writeFileSync(lock, 'Lender,office,pc;');
  const host = await processHost(options, base, { ...env, PUNCHLIST_FIXTURE_HOLD_BUSY_LOG: '1' });
  try {
    host.ipc.send('command', { kind: 'update log', value: input.dealId, id: 'update' });
    expect(await host.control.next('log save')).toMatchObject({ result: { ok: true, value: { status: 'later' } } });
    host.caller.kill('SIGKILL');
    await host.callerExit;
    await host.control.next('detach');
    host.control.send('release busy log');
    expect(await host.control.next('private result')).toMatchObject({
      connected: false, result: { ok: true, value: { kind: 'retrying' } },
    });
    rmSync(lock);
    await host.command('advance', control.timings.logRetryEvery);
    expect(await host.control.next('log save')).toMatchObject({ result: { ok: true, value: { status: 'written' } } });
    expect(resultValue(await read()).rows).toEqual([
      ['1', 'Original', 'App response'],
      ['2', 'What obligations remain outstanding?', 'The lender confirmed the remaining obligations.'],
    ]);
    expect((await durableQuestion(options, input.questionId)).response).toBe('App response');
    await host.close();
    expect((await durableQuestion(options, lenderQuestion)).response)
      .toBe('The lender confirmed the remaining obligations.');
  } finally {
    await host.close();
  }
}, workbookTimeout);

workbookTest('restart leaves a busy workbook update for explicit retry', async () => {
  const options = fixture();
  const { input, log, env, read } = await seedWorkbook(options);
  const lock = path.join(log.folder, `.~lock.${log.file}#`);
  writeFileSync(lock, 'Lender,office,pc;');
  const host = await processHost(options, base, env);
  try {
    expect(await fixtureCall(host, 'update log', input.dealId)).toMatchObject({ kind: 'retrying' });
    process.kill(host.pid, 'SIGKILL');
    await host.hostExit;
    await host.eof;
  } finally {
    await host.close();
  }
  rmSync(lock);
  const restarted = await processHost(options, base + 1, env);
  try {
    await restarted.command('advance', control.timings.logRetryEvery);
    expect(await fixtureCall(restarted, 'work calls')).toMatchObject({ saves: 0 });
    expect(resultValue(await read()).rows[0]).toEqual(['1', 'Original', '']);
    expect((await durableQuestion(options, input.questionId)).response).toBe('App response');
    expect(await fixtureCall(restarted, 'update log', input.dealId)).toMatchObject({ kind: 'updated' });
    expect(resultValue(await read()).rows[0]).toEqual(['1', 'Original', 'App response']);
  } finally {
    await restarted.close();
  }
}, workbookTimeout);

test('draft all skips a response held after its request joins the question queue', async () => {
  const options = fixture();
  const input = await seed(options);
  const editing = gate<void>();
  const releaseWrite = gate<void>();
  const queued = gate<void>();
  const draft = vi.fn(async () => ok({ status: 'found' as const, text: 'Model answer', sources: [] }));
  const host = resultValue(await startHost({
    ...options,
    storeServices(backend) {
      const transaction = backend.repo.transaction.bind(backend.repo);
      backend.repo.transaction = async (batch) => {
        if (batch.writes.some((write) => write.kind === 'question')) {
          editing.resolve();
          await releaseWrite.promise;
        }
        return transaction(batch);
      };
      return { ...hostServices(backend), ai: { ...backend.ai, draft } };
    },
  }));
  try {
    const store = host.active()!.store;
    await store.loadDeal(input.dealId, { gaps: false });
    const dispatch = store.dispatch.bind(store);
    vi.spyOn(store, 'dispatch').mockImplementation((command, value, opts) => {
      const result = dispatch(command, value, opts);
      if (command.name === 'RequestDraft') queued.resolve();
      return result;
    });
    const edit = store.dispatch(store.commandNamed('EditQuestionField')!, input);
    await editing.promise;
    const batch = runDraftAll(store, input.dealId);
    await queued.promise;
    const peer = new AbortController();
    const selection = { dealId: input.dealId, questionId: input.questionId, field: 'response' };
    const first = holdDraftEdit(store, selection);
    holdDraftEdit(store, selection, peer.signal);
    const wording = holdDraftEdit(store, { ...selection, field: 'text' });
    first();
    first();
    releaseWrite.resolve();
    expect((await edit).ok).toBe(true);
    expect(await batch).toEqual({ ok: true, value: [{ questionId: input.questionId, outcome: 'skipped' }] });
    expect(draft).not.toHaveBeenCalled();
    peer.abort();
    expect(await runDraftAll(store, input.dealId)).toMatchObject({ value: [{ outcome: 'drafted' }] });
    expect(draft).toHaveBeenCalledOnce();
    wording();
  } finally {
    releaseWrite.resolve();
    await host.close();
  }
}, processTimeout);
