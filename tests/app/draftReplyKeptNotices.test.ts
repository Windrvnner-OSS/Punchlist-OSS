import { describe, it, expect, onTestFinished, vi } from 'vitest';
import { clock, seedQuestions, world, type World } from './draftReplyFixture';
import { refuse, toAQuestion, quota } from '../adapters/memRepo';
import { SetResponse } from '../../src/app/commands/questions';
import { DiscardDraft } from '../../src/app/commands/drafts';
import { ResolveConflict } from '../../src/app/commands/conflicts';
import { runDraftAll } from '../../src/app/actions/draftAll';
import type { Question } from '../../src/domain/model';
import { PCS, until, pause } from './draftReplyKeptKit';

// More edge cases.
async function typeResponsesCrossedByPeer(w: Awaited<ReturnType<typeof world>>, picked: Question[]) {
  const closes: { id: string; data: Question; at: string }[] = [];
  for (const question of picked) {
    const base = w.repo.peek('question', question.id)!.envelope.data as Question;
    const input = { dealId: w.dealId, questionId: question.id, response: 'Typed here' };
    expect((await w.store.dispatch(SetResponse, input, { quiet: true })).ok).toBe(true);
    const data = { ...base, status: 'closed' as const, updatedAt: clock.now() };
    closes.push({ id: question.id, data, at: clock.now() });
  }
  const outcomes = w.repo.peer.editMany('question', closes, { ...PCS[0], at: closes[0].at });
  expect(outcomes).toEqual(picked.map(() => 'conflict'));
}

describe('held drafts are said once, by count', () => {
  describe('120 drafts held by conflicting versions share one notice',
    { concurrent: false, shuffle: false }, () => {
    let w: World;
    let back: () => void;
    let asked = 0;
    let picked: Question[];

    it('starts Draft All while the folder cannot save replies', async () => {
      w = await world((index) => index < 120, seedQuestions);
      const draft = w.store.services.ai.draft!;
      w.store.services.ai.draft = async (input) => {
        asked++;
        return draft(input);
      };
      back = refuse(w.repo.shared, (t) => toAQuestion(t) && t.includes('"status":"found"'), quota);
      w.answer(); await runDraftAll(w.store, w.dealId);
      picked = w.qs().filter((q) => !q.response); expect(picked.length).toBe(120);
    });

    it('creates two versions of each waiting question and keeps one notice through both types of Retry', async () => {
      await typeResponsesCrossedByPeer(w, picked);
      await (w.store as any).reloadTargets(picked.map((q) => q.id));
      const said: string[] = [];
      const toast = (w.store.toast as (...args: unknown[]) => number).bind(w.store);
      (w.store as any).toast = (text: string, ...rest: any[]) => { said.push(text); return toast(text, ...rest); };
      back();
      await w.store.probeOnce();
      await until(() => picked.every((q) => w.store.hasKeptReply(q.draft!.opId!)));
      await pause(400);
      await pause(400);
      const held = () => said.filter((t) => t.includes('versions to choose between'));
      expect(held()).toEqual(['Draft not saved: 120 questions have versions to choose between']);
      (w.store as any).retryNow.run(); await pause(400);
      expect(held()).toHaveLength(1); // Retry Now leaves held drafts for a version choice.
      for (const question of picked.slice(0, 3)) w.store.retryKeptReply(question.draft!.opId!);
      await pause(400);
      // the three are counted in the notice still showing, which already counts them: no new notice
      expect(held()).toEqual(['Draft not saved: 120 questions have versions to choose between']);
      expect(w.store.get().ui.toasts.filter((t) => t.text.includes('versions to choose between')).length).toBe(1);
      expect(asked).toBe(120);
      expect(picked.every((q) => w.store.hasKeptReply(q.draft!.opId!))).toBe(true);
    });
  });
});

describe('held drafts answered one after another', () => {
  it('six drafts held 400 ms apart share one notice, its count updated, and an Undo on screen stays', async () => {
    const w = await world((i) => i >= 40 && i < 46);
    const gates: (() => void)[] = []; const draftFn = w.store.services.ai.draft;
    w.store.services.ai.draft = (async (i: any) => { await new Promise<void>((r) => gates.push(r)); return draftFn(i); }) as any;
    w.answer();
    const picked = w.qs().filter((q) => !q.response); expect(picked.length).toBe(6);
    const reqs: string[] = []; for (const q of picked) reqs.push(await w.draft(q));
    await until(() => gates.length === 6);
    for (const q of picked) {                                                       // this PC types a response, and another PC closes the question unseen
      const base = w.repo.peek('question', q.id)!.envelope.data as Question;
      expect((await w.store.dispatch(SetResponse, { dealId: w.dealId, questionId: q.id, response: 'Typed here' } as any, { quiet: true })).ok).toBe(true);
      w.repo.peer.edit('question', q.id, { ...base, status: 'closed', updatedAt: clock.now() }, { ...PCS[0], at: clock.now() });
    }
    await (w.store as any).reloadTargets(picked.map((q) => q.id));
    w.store.toast('Q501 marked closed', 'done', { label: 'Undo', opId: 'op_01HZZZZZZZZZZZZZZZZ8888888' });
    w.store.holdToasts();                                                           // the pointer rests on the notices: none times out meanwhile
    for (const open of gates) { open(); await pause(400); }
    await until(() => reqs.every((r) => w.store.hasKeptReply(r)), 10_000);
    await pause(400);
    const shown = w.store.get().ui.toasts.map((t) => t.text);
    expect(shown.filter((t) => t.includes('versions to choose between'))).toEqual(['Draft not saved: 6 questions have versions to choose between']);
    expect(shown).toContain('Q501 marked closed');
  });
});

describe('the held notice counts only drafts still held, and changes in place', () => {
  it('three held, one saved by Retry, then one more held: the notice reads 2, then 3, and stays where it was, ahead of the Undo', async () => {
    const w = await world((i) => i >= 60 && i < 64);
    const gates: (() => void)[] = []; const draftFn = w.store.services.ai.draft;
    w.store.services.ai.draft = (async (i: any) => { await new Promise<void>((r) => gates.push(r)); return draftFn(i); }) as any;
    w.answer();
    const picked = w.qs().filter((q) => !q.response); expect(picked.length).toBe(4);
    const reqs: string[] = []; for (const q of picked) reqs.push(await w.draft(q));
    await until(() => gates.length === 4);
    for (const q of picked) {                                                       // this PC types a response, and another PC closes the question unseen
      const base = w.repo.peek('question', q.id)!.envelope.data as Question;
      expect((await w.store.dispatch(SetResponse, { dealId: w.dealId, questionId: q.id, response: 'Typed here' } as any, { quiet: true })).ok).toBe(true);
      w.repo.peer.edit('question', q.id, { ...base, status: 'closed', updatedAt: clock.now() }, { ...PCS[0], at: clock.now() });
    }
    await (w.store as any).reloadTargets(picked.map((q) => q.id));
    w.store.holdToasts();
    for (const open of gates.slice(0, 3)) open();
    await until(() => reqs.slice(0, 3).every((r) => w.store.hasKeptReply(r)), 10_000);
    await pause(400);
    const held = () => w.store.get().ui.toasts.filter((t) => t.text.includes('versions to choose between'));
    expect(held().map((t) => t.text)).toEqual(['Draft not saved: 3 questions have versions to choose between']);
    const id = held()[0].id;
    w.store.toast('Q501 marked closed', 'done', { label: 'Undo', opId: 'op_01HZZZZZZZZZZZZZZZZ8888888' });
    // in place: the same notice, still ahead of the Undo (choosing a version says so in a notice of its own, which may push the oldest out)
    const inPlace = () => { const ids = w.store.get().ui.toasts.map((t) => t.id); const undo = w.store.get().ui.toasts.findIndex((t) => t.text === 'Q501 marked closed'); return undo > 0 && ids.indexOf(id) === undo - 1; };
    // a version is chosen for the first, and its Retry saves the kept text: the notice counts two, in place
    const c = w.store.get().conflicts[picked[0].id]; const mine = c.versions.find((v) => (v.data as Question | null)?.response === 'Typed here')!;
    expect((await w.store.dispatch(ResolveConflict, { dealId: w.dealId, recordId: picked[0].id, keep: mine.id })).ok).toBe(true);
    w.store.retryKeptReply(reqs[0]);
    await until(() => w.now(picked[0].id).draft?.status === 'found');
    await until(() => held()[0]?.text === 'Draft not saved: 2 questions have versions to choose between');
    expect(inPlace()).toBe(true);
    // one more is held: three, not four, and still in place
    gates[3]();
    await until(() => w.store.hasKeptReply(reqs[3]), 10_000); await pause(400);
    expect(held().map((t) => [t.id, t.text])).toEqual([[id, 'Draft not saved: 3 questions have versions to choose between']]);
    expect(inPlace()).toBe(true);
  });
});

describe('the held notice with a slow journal, and a held draft discarded', () => {
  /** four open questions with drafts in flight, the model held per draft; each question then in two versions */
  async function heldWorld() {
    const w = await world((i) => i >= 80 && i < 84);
    const gates: (() => void)[] = []; const draftFn = w.store.services.ai.draft;
    w.store.services.ai.draft = (async (i: any) => { await new Promise<void>((r) => gates.push(r)); return draftFn(i); }) as any;
    w.answer();
    const picked = w.qs().filter((q) => !q.response); expect(picked.length).toBe(4);
    const reqs: string[] = []; for (const q of picked) reqs.push(await w.draft(q));
    await until(() => gates.length === 4);
    for (const q of picked) {
      const base = w.repo.peek('question', q.id)!.envelope.data as Question;
      expect((await w.store.dispatch(SetResponse, { dealId: w.dealId, questionId: q.id, response: 'Typed here' } as any, { quiet: true })).ok).toBe(true);
      w.repo.peer.edit('question', q.id, { ...base, status: 'closed', updatedAt: clock.now() }, { ...PCS[0], at: clock.now() });
    }
    await (w.store as any).reloadTargets(picked.map((q) => q.id));
    w.store.holdToasts();
    const held = () => w.store.get().ui.toasts.filter((t) => t.text.includes('versions to choose between')).map((t) => t.text);
    return { w, gates, picked, reqs, held };
  }

  it('this PC\'s journal takes 600 ms to write a held draft\'s entry: the notice still counts it, alone and as a fourth', async () => {
    const { w, gates, picked, reqs, held } = await heldWorld();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const tx = w.store.services.repo.transaction.bind(w.store.services.repo);
    w.store.services.repo.transaction = (async (t: any) => { if (t.writes?.some((x: any) => x.kind === 'op' && x.data?.command === 'ApplyDraft')) await pause(600); return tx(t); }) as any;
    gates[0]();
    await vi.advanceTimersByTimeAsync(600);
    await vi.waitFor(() => expect(w.store.hasKeptReply(reqs[0])).toBe(true));
    await vi.advanceTimersByTimeAsync(400);
    expect(held()).toEqual([`Draft not saved: Q${picked[0].n} has versions to choose between`]);
    gates[1](); gates[2]();
    await vi.advanceTimersByTimeAsync(1_200);
    await vi.waitFor(() => expect([reqs[1], reqs[2]].every((op) => w.store.hasKeptReply(op))).toBe(true));
    await vi.advanceTimersByTimeAsync(400);
    expect(held()).toEqual(['Draft not saved: 3 questions have versions to choose between']);
    gates[3]();
    await vi.advanceTimersByTimeAsync(1_800);
    await vi.waitFor(() => expect(w.store.hasKeptReply(reqs[3])).toBe(true));
    await vi.advanceTimersByTimeAsync(400);
    expect(held()).toEqual(['Draft not saved: 4 questions have versions to choose between']);
  });

  it('a held draft discarded once its version is chosen is no longer counted', async () => {
    const { w, gates, picked, reqs, held } = await heldWorld();
    for (const open of gates.slice(0, 3)) open();
    await until(() => reqs.slice(0, 3).every((r) => w.store.hasKeptReply(r)), 10_000); await pause(400);
    expect(held()).toEqual(['Draft not saved: 3 questions have versions to choose between']);
    const c = w.store.get().conflicts[picked[0].id]; const mine = c.versions.find((v) => (v.data as Question | null)?.response === 'Typed here')!;
    expect((await w.store.dispatch(ResolveConflict, { dealId: w.dealId, recordId: picked[0].id, keep: mine.id })).ok).toBe(true);
    expect((await w.store.dispatch(DiscardDraft, { dealId: w.dealId, questionId: picked[0].id })).ok).toBe(true);
    expect(held()).toEqual(['Draft not saved: 2 questions have versions to choose between']);
    expect(w.now(picked[0].id).response).toBe('Typed here');
  });
});
