import { expectOk } from '../expectOk';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { clock, draftLines, seedQuestions, usePortfolioDrafts, world, type World } from './draftReplyFixture';
import { refuse, toAQuestion, quota } from '../adapters/memRepo';
import { SetResponse } from '../../src/app/commands/questions';
import { DiscardDraft } from '../../src/app/commands/drafts';
import { ResolveConflict } from '../../src/app/commands/conflicts';
import { runDraftAll } from '../../src/app/actions/draftAll';
import type { Question } from '../../src/domain/model';
import { deferred } from '../fixtures/deferred';
import { PCS } from './draftReplyKeptKit';

const UNDO = 'Q501 marked closed';
const undoNotice = (w: World) => w.store.toast(UNDO, 'done', {
  label: 'Undo', opId: 'op_01HZZZZZZZZZZZZZZZZ8888888',
});
const heldNotices = (w: World) => w.store.get().ui.toasts.filter(({ text }) =>
  text.includes('versions to choose between'));
const heldText = (count: number) => `Draft not saved: ${count} questions have versions to choose between`;

async function crossResponses(w: World, picked: Question[]) {
  const closes: { id: string; data: Question; at: string }[] = [];
  for (const question of picked) {
    const base = w.repo.peek('question', question.id)!.envelope.data as Question;
    const input = { dealId: w.dealId, questionId: question.id, response: 'Typed here' };
    expectOk(await w.store.dispatch(SetResponse, input, { quiet: true }));
    const data = { ...base, status: 'closed' as const, updatedAt: clock.now() };
    closes.push({ id: question.id, data, at: clock.now() });
  }
  const outcomes = w.repo.peer.editMany('question', closes, { ...PCS[0], at: closes[0].at });
  expect(outcomes).toEqual(picked.map(() => 'conflict'));
  await w.store['reloadTargets'](picked.map(({ id }) => id));
}

const attempts = (w: World) => w.store['replyRound'];
const heldIds = (w: World, picked: Question[]) =>
  picked.filter(({ id }) => w.store.hasKeptReply(w.now(id).draft?.opId ?? '')).map(({ id }) => id);

async function published(w: World, text: string) {
  await vi.waitFor(() => expect(heldNotices(w).map((notice) => notice.text)).toEqual([text]), { timeout: 1500 });
}

async function chooseTyped(w: World, { id }: Question) {
  const conflict = w.store.get().conflicts[id];
  const kept = conflict.versions.find(({ data }) => (data as Question | null)?.response === 'Typed here')!;
  expectOk(await w.store.dispatch(ResolveConflict, { dealId: w.dealId, recordId: id, keep: kept.id }));
}

describe('120 drafts held by conflicting versions share one notice', { concurrent: false, shuffle: false }, () => {
  let w: World;
  let back: () => void;
  let picked: Question[];
  let asked = 0;

  it('starts Draft All while the folder cannot save replies', async () => {
    w = await world((index) => index < 120, seedQuestions);
    usePortfolioDrafts(w.store);
    const questions = w.qs();
    expect(questions.every(({ text }) => !text.startsWith('Question '))).toBe(true);
    expect(new Set(questions.map(({ text }) => text)).size).toBe(2000);
    const draft = w.store.services.ai.draft!;
    w.store.services.ai.draft = async (input) => {
      asked++;
      return draft(input);
    };
    back = refuse(w.repo.shared, (text) => toAQuestion(text) && text.includes('"status":"found"'), quota);
    w.answer();
    await runDraftAll(w.store, w.dealId);
    picked = w.qs().filter(({ response }) => !response);
    expect(picked.map(({ id }) => id)).toEqual(questions.slice(0, 120).map(({ id }) => id));
  });

  it('keeps one notice with both types of Retry', async () => {
    await crossResponses(w, picked);
    const toast = vi.spyOn(w.store, 'toast');
    back();
    await w.store.probeOnce();
    const text = heldText(120);
    await published(w, text);
    await w.store['retryNow'].run();
    for (const question of picked.slice(0, 3)) w.store.retryKeptReply(question.draft!.opId!);
    await attempts(w).run(true);
    await vi.waitFor(() => expect(w.store['heldTimer']).toBeNull(), { timeout: 1500 });
    expect(toast.mock.calls.map(([message]) => message).filter((message) =>
      message.includes('versions to choose between'))).toEqual([text]);
    expect(heldNotices(w)).toHaveLength(1);
    expect(asked).toBe(120);
    expect(heldIds(w, w.qs())).toEqual(picked.map(({ id }) => id));
  });
});

async function crossedWorld(start: number, count: number) {
  const w = await world((index) => index >= start && index < start + count, seedQuestions);
  usePortfolioDrafts(w.store);
  const draft = w.store.services.ai.draft!;
  const gates: ReturnType<typeof deferred<void>>[] = [];
  const model = vi.spyOn(w.store.services.ai, 'draft').mockImplementation(async (input) => {
    const gate = deferred<void>();
    gates.push(gate);
    await gate.promise;
    return draft(input);
  });
  w.answer();
  const picked = w.qs().filter(({ response }) => !response);
  expect(picked.map(({ id }) => id)).toEqual(w.qs().slice(start, start + count).map(({ id }) => id));
  const reqs: string[] = [];
  for (const question of picked) reqs.push(await w.draft(question));
  await vi.waitFor(() => expect(gates).toHaveLength(count), { timeout: 1500 });
  await crossResponses(w, picked);
  w.store.holdToasts();
  const release = (first: number, end: number) => {
    for (const gate of gates.slice(first, end)) gate.resolve(undefined);
  };
  return { w, picked, reqs, model, release };
}

it('merges successive held replies into one notice without moving an existing Undo', async () => {
  const { w, picked, release } = await crossedWorld(40, 6);
  const undoId = undoNotice(w);
  for (let index = 0; index < picked.length; index++) {
    release(index, index + 1);
    await published(w, index === 0 ? 'Draft not saved: Q41 has versions to choose between' : heldText(index + 1));
  }
  expect(w.store.get().ui.toasts.find(({ id }) => id === undoId)?.text).toBe(UNDO);
}, 10_000);

it('updates 119 held drafts in place as Q61 saves and Q180 joins', async () => {
  const { w, picked, reqs, model, release } = await crossedWorld(60, 120);
  const expected = w.qs().slice(60, 180).map(({ id }) => id);
  release(0, 119);
  await published(w, heldText(119));
  expect(heldIds(w, w.qs())).toEqual(expected.slice(0, 119));
  const noticeId = heldNotices(w)[0].id;
  const undoId = undoNotice(w);
  const inPlace = () => {
    const ids = w.store.get().ui.toasts.map(({ id }) => id);
    expect(ids[ids.indexOf(undoId) - 1]).toBe(noticeId);
    expect(heldNotices(w).map(({ id }) => id)).toEqual([noticeId]);
  };
  inPlace();
  await vi.waitFor(() => expect(w.store.get().conflicts[picked[0].id]).toBeDefined(), { timeout: 1500 });
  await chooseTyped(w, picked[0]);
  w.store.retryKeptReply(reqs[0]);
  await attempts(w).run(true);
  await published(w, heldText(118));
  expect(heldIds(w, w.qs())).toEqual(expected.slice(1, 119));
  expect(picked.filter(({ id }) => w.now(id).draft?.status === 'found').map(({ id }) => id)).toEqual([expected[0]]);
  expect(draftLines(w, expected[0])).toHaveLength(1);
  expect(w.now(expected[0]).draft?.sources).toEqual([
    { doc: 'Execution set.pdf', docId: 'fixture-legal', loc: 'section 1' },
  ]);
  inPlace();
  release(119, 120);
  await published(w, heldText(119));
  expect(heldIds(w, w.qs())).toEqual(expected.slice(1));
  expect(model).toHaveBeenCalledTimes(120);
  inPlace();
});

it('counts a slow journal entry alone and when it joins the already held replies', async () => {
  const { w, picked, reqs, release } = await crossedWorld(80, 120);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const write = w.store.services.repo.transaction.bind(w.store.services.repo);
  let blocked = deferred<void>();
  const journal = vi.spyOn(w.store.services.repo, 'transaction').mockImplementation(async (tx) => {
    if (tx.writes?.some(({ kind, data }
      ) => kind === 'op' && (data as { command?: string })?.command === 'ApplyDraft')) {
      await blocked.promise;
    }
    return write(tx);
  });
  release(0, 1);
  await vi.waitFor(() => expect(journal).toHaveBeenCalled(), { timeout: 1500 });
  await vi.advanceTimersByTimeAsync(600);
  expect(w.store.hasKeptReply(reqs[0])).toBe(false);
  blocked.resolve(undefined);
  await published(w, 'Draft not saved: Q81 has versions to choose between');
  release(1, 119);
  await published(w, heldText(119));
  blocked = deferred<void>();
  journal.mockClear();
  release(119, 120);
  await vi.waitFor(() => expect(journal).toHaveBeenCalled(), { timeout: 1500 });
  await vi.advanceTimersByTimeAsync(600);
  expect(heldIds(w, w.qs())).toEqual(picked.slice(0, 119).map(({ id }) => id));
  blocked.resolve(undefined);
  await published(w, heldText(120));
  expect(heldIds(w, w.qs())).toEqual(picked.map(({ id }) => id));
});

it('stops counting a held draft when discarded after its version is chosen', async () => {
  const { w, picked, release } = await crossedWorld(80, 120);
  release(0, 120);
  await published(w, heldText(120));
  await vi.waitFor(() => expect(w.store.get().conflicts[picked[0].id]).toBeDefined(), { timeout: 1500 });
  await chooseTyped(w, picked[0]);
  const { id } = picked[0];
  expectOk(await w.store.dispatch(DiscardDraft, { dealId: w.dealId, questionId: id }));
  await published(w, heldText(119));
  expect(heldIds(w, w.qs())).toEqual(picked.slice(1).map((question) => question.id));
  expect(w.now(id).response).toBe('Typed here');
});
