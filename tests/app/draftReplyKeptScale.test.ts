import { journalRecords, trackJournalAppends } from '../adapters/journalFixtures';
import { describe, it, expect, vi } from 'vitest';
import {
  advanceClock, clock, draftLines, limit, open, pendingApply, seedQuestions, world, type World
} from './draftReplyFixture';
import { Store } from '../../src/app/store';
import { refuse, toAQuestion } from '../adapters/memRepo';
import { SetQuestionStatus } from '../../src/app/commands/questions';
import { runDraftAll } from '../../src/app/actions/draftAll';
import type { Question } from '../../src/domain/model';
import { gone, WS, PCS, until, waitForDraftStep } from './draftReplyKeptKit';

async function savedDrafts(w: World, picked: Question[]) {
  await vi.waitFor(() => {
    const waiting = picked.filter(({ id }) => w.now(id).draft?.status !== 'found').map(({ n }) => n);
    expect(waiting, 'questions still waiting for their draft after reconnect').toEqual([]);
  }, { timeout: 1500 });
}

describe('at scale: 2,000 questions, three PCs', () => {
  it(
    'Draft all with the folder out of reach does not stall; all 150 replies are written once it is back, ' +
    'crossed by the other PCs',
    async () => {
    // Draft all works on every question without a response: 150 of the 2,000
    const w = await world((i) => i % 13 === 5 && i < 13 * 150, seedQuestions);
    const picked = w.qs().filter((q) => !q.response); expect(picked.length).toBe(150);
    // the folder drops out for the replies: each request is written, and its reply is not
    const stop = refuse(w.repo.shared, (text) => toAQuestion(text) && text.includes('"status":"found"'), gone);
    w.answer();
    await runDraftAll(w.store, w.dealId); // ends, with the replies still waiting
    expect(picked.filter((q) => w.now(q.id).draft?.status === 'pending').length).toBe(150);
    expect(pendingApply(w)).toBe(150);
    // Peers change half the questions in the same journal snapshot.
    const changed = picked.flatMap((question, index) => {
      if (index % 2 === 0) return [];
      const current = w.repo.peek('question', question.id)!.envelope.data as Question;
      const data = { ...current, workstream: WS[index % WS.length], updatedAt: clock.now() };
      return [{ id: question.id, data, at: clock.now() }];
    });
    w.repo.peer.changeMany('question', changed, { ...PCS[1], at: changed[0].at });
    stop();
    await w.store.probeOnce();
    await savedDrafts(w, picked);
    expect(Object.keys(w.store.get().conflicts).length).toBe(0);
    for (const [i, q] of picked.entries()) { if (i % 2) expect(w.now(q.id).workstream).toBe(WS[i % WS.length]);
    expect(draftLines(w, q.id).length).toBe(1); }
    await until(() => pendingApply(w) === 0);
  });
});

// Edge cases: each reproduced, then fixed.
describe('waiting replies stay cheap and end when they cannot be written', () => {
  describe('300 replies wait while the folder is out, without growing the journal',
    { concurrent: false, shuffle: false }, () => {
    let w: World;
    let stop: () => void;

    it('runs Draft All and leaves all 300 replies waiting', async () => {
      w = await world((index) => index < 300, seedQuestions);
      stop = refuse(w.repo.shared, (text) => toAQuestion(text) && text.includes('"status":"found"'), gone);
      // Trigger rounds explicitly instead of letting background retries run.
      Object.assign(w.store.replyWait, { first: 60_000, max: 60_000 });
      w.answer(); await runDraftAll(w.store, w.dealId);
      expect(pendingApply(w)).toBe(300);
    }, 10_000);

    it('writes at most four journal entries per refused round', async () => {
      const entries = () => Object.keys(journalRecords(Buffer.from(w.repo.local.read('ops.json') ?? ''))).length;
      const before = entries();
      const writes = trackJournalAppends(w.repo.local);
      for (let round = 0; round < 3; round++) {
        await w.store['replyRound'].run();
      }
      expect(entries()).toBe(before);
      expect(writes()).toBeLessThanOrEqual(3 * 4);
      expect(pendingApply(w)).toBe(300);
    });

    it('saves every waiting reply on reconnect', async () => {
      const picked = w.qs().filter(({ response }) => !response);
      expect(picked).toHaveLength(300);
      stop();
      await w.store.probeOnce();
      await savedDrafts(w, picked);
      await until(() => pendingApply(w) === 0);
    });
  });

  it(
    'a write that keeps failing for another reason stops after a few tries: the draft shows as failed with ' +
    'Retry, and the next start tries once more',
    async () => {
    const w = await world(); const q = w.qs()[300];
    const opId = await w.draft(q);
    const back = refuse(w.repo.local, (text
      ) => text.includes('"kind":"question"') && text.includes('"status":"found"'),
      () => new Error('EPERM: operation not permitted'));
    w.answer(); await w.store.settled(opId);
    await until(() => !w.store.liveRequests.has(opId));
    expect(w.now(q.id).draft?.status).toBe('failed');
    expect(pendingApply(w)).toBe(1);
    w.store.services.repo.transaction = (async () => ({ ok: false,
      error: { kind: 'unreachable', message: 'closed' } })) as any;
    w.store.closing(); back();
    const again = open(w.d, w.local); await again.store.boot(); await again.store.loadDeal(w.dealId);
    await until(() => again.store.get().questions[q.id]?.draft?.status === 'found');
  });

  it(
    'this PC\'s journal refuses the reply\'s entry for a while (a scanner holding it): the tries run out, ' +
    'and Retry writes the kept text',
    async () => {
    const w = await world(); const q = w.qs()[301];
    const opId = await w.draft(q);
    const append = w.repo.local.append.bind(w.repo.local);
    let block = true;
    w.repo.local.append = (name: string, text: string) => {
      if (block && name === 'ops.json' && text.includes('"command":"ApplyDraft"')) {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }
      append(name, text);
    };
    w.answer(); await w.store.settled(opId);
    await until(() => !w.store.liveRequests.has(opId));
    expect(w.now(q.id).draft?.status).toBe('failed');
    expect(w.store.hasKeptReply(opId)).toBe(true);
    block = false;
    w.store.retryKeptReply(opId);
    expect(w.now(q.id).draft?.status).not.toBe('failed');
    await until(() => w.now(q.id).draft?.status === 'found');
    expect(draftLines(w, q.id).length).toBe(1);
  });

  it(
    'a folder out longer than the five tries: the draft shows failed, Retry writes the kept text without ' +
    'asking the model, and so does the folder coming back',
    async () => {
    const w = await world(); let asked = 0;
    const draftFn = w.store.services.ai.draft;
    w.store.services.ai.draft = (async (i: any) => { asked++;
      return draftFn(i); }) as any;
    const [q1, q2] = [w.qs()[1100], w.qs()[1101]];
    const op1 = await w.draft(q1); const op2 = await w.draft(q2);
    const back = refuse(w.repo.shared, (text) => toAQuestion(text) && text.includes('"status":"found"'), gone);
    w.answer(); await w.store.settled(op1); await w.store.settled(op2);
    await until(() => !w.store.liveRequests.has(op1) && !w.store.liveRequests.has(op2));
    expect([w.now(q1.id).draft?.status, w.now(q2.id).draft?.status]).toEqual(['failed', 'failed']);
    expect(pendingApply(w)).toBe(2);                                                // kept for the next start too
    back();
    w.store.retryKeptReply(op1);                                                    // the person presses Retry on Q1
    await until(() => w.now(q1.id).draft?.status === 'found');
    expect(w.now(q2.id).draft?.status).toBe('failed');
    await w.store.probeOnce();
    // the folder is back: Q2's kept text is written too
    await until(() => w.now(q2.id).draft?.status === 'found');
    expect(asked).toBe(2);
    expect([draftLines(w, q1.id).length, draftLines(w, q2.id).length]).toEqual([1, 1]);
    await until(() => pendingApply(w) === 0);
  });

  it.each([1, 2, 5, 8])(
    'a folder that refuses every write is tried %i times (limits.replyTries),' +
      ' then the reply is kept',
    async (tries) => {
    limit.replyTries = tries;
    const w = await world(); const q = w.qs()[1200];
    const opId = await w.draft(q); let refused = 0;
    const back = refuse(
      w.repo.shared,
      (text) => toAQuestion(text) && text.includes('"status":"found"'),
      () => {
        refused++;
        return gone();
      },
    );
    w.answer(); await w.store.settled(opId);
    await waitForDraftStep(`draft request to finish after ${tries} refused writes`,
      () => !w.store.liveRequests.has(opId));
    expect(w.now(q.id).draft?.status).toBe('failed');
    expect(w.store.hasKeptReply(opId)).toBe(true);
    expect(w.now(q.id).draft?.error).toMatch(/could not be saved: .+/);
    expect(refused).toBe(tries);
    back(); limit.replyTries = 5;
  });

  it('Draft all over drafts whose tries ran out writes their kept text and asks the model for none of them',
    async () => {
    const w = await world((i) => i >= 600 && i < 640); let asked = 0;
    const draftFn = w.store.services.ai.draft;
    w.store.services.ai.draft = (async (i: any) => { asked++;
      return draftFn(i); }) as any;
    const back = refuse(w.repo.shared, (text) => toAQuestion(text) && text.includes('"status":"found"'), gone);
    w.answer(); await runDraftAll(w.store, w.dealId);
    const picked = w.qs().filter((q) => !q.response); expect(picked.length).toBe(40);
    await waitForDraftStep('refused drafts to reach failed status', () =>
      picked.every((q) => w.now(q.id).draft?.status === 'failed'));
    expect(asked).toBe(40);
    back(); await runDraftAll(w.store, w.dealId);
    await waitForDraftStep('kept draft text to be saved on all 40 questions', () =>
      picked.every((q) => w.now(q.id).draft?.status === 'found'));
    expect(asked).toBe(40);
  });


  // Edge cases: each reproduced, then fixed.
  it('a stopped reply\'s journal entry outlives journal pruning, so the next start writes it', async () => {
    const w = await world(undefined, seedQuestions); const q = w.qs()[1100];
    const opId = await w.draft(q);
    const back = refuse(w.repo.shared, (text) => toAQuestion(text) && text.includes('"status":"found"'), gone);
    w.answer(); await w.store.settled(opId);
    await until(() => w.store.hasKeptReply(opId));
    expect(pendingApply(w)).toBe(1);
    // a person keeps working: 300 small changes on other questions
    const others = w.qs().slice(0, 300);
    for (const o of others) await w.store.dispatch(SetQuestionStatus,
      { dealId: w.dealId, questionId: o.id, status: 'closed' } as any, { quiet: true });
    await vi.waitFor(() => expect(w.store['pruning']).toBe(false), { timeout: 1500 });
    expect(pendingApply(w)).toBe(1);
    // restart with the folder back
    w.store.services.repo.transaction = (async () => ({ ok: false,
      error: { kind: 'unreachable', message: 'closed' } })) as any;
    w.store.closing(); back();
    const again = open(w.d, w.local); Object.assign(again.store.replyWait, { first: 20, max: 80 });
    await again.store.boot(); await again.store.loadDeal(w.dealId);
    await until(() => again.store.get().questions[q.id]?.draft?.status === 'found');
  });

  it(
    'another window writes a stopped reply once this one stops stamping, and Retry here does not write it a ' +
    'second time',
    async () => {
    const w = await world(); const q = w.qs()[1200];
    const opId = await w.draft(q);
    const back = refuse(w.repo.shared, (text) => toAQuestion(text) && text.includes('"status":"found"'), gone);
    w.answer(); await w.store.settled(opId);
    await until(() => w.store.hasKeptReply(opId));
    back();
    advanceClock(16 * 60_000);
    const b = new Store({ ...w.store.services });
    Object.assign(b.replyWait, { first: 20, max: 80 });
    await b.boot(); await b.loadDeal(w.dealId);
    await until(() => (w.repo.peek('question', q.id)!.envelope.data as Question).draft?.status === 'found');
    w.store.retryKeptReply(opId);
    await w.store['replyRound'].run(true);
    expect(draftLines(w, q.id).length).toBe(1);
  });
});
