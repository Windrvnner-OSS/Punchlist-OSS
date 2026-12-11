// @vitest-environment node
// A deletion note (tombstone) written on two PCs has two versions that nobody is ever asked to choose between. It must
// never stop the record from being restored, or a choice between a delete and an edit from going through.
import { folderWork } from '../adapters/folderWork';
import { diligenceQuestions } from '../backend/dealList';
import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';
import { deleteWorkCounts } from './deleteWorkCounts';
import { deleteBatches, eachCrossing } from './deleteBatches';
import { carry, importedOnPeers, pc, syncAll, twoPcs, row, okd, type PC } from './pcs';
import { DeleteDeal } from '../../src/app/commands/deals';
import { SetDealMember } from '../../src/app/commands/members';
import { EditQuestionField, SetResponse, DeleteQuestion, RestoreQuestion } from '../../src/app/commands/questions';
import { EditFinding, DeleteFinding, RestoreFinding } from '../../src/app/commands/findings';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { ResolveConflict } from '../../src/app/commands/conflicts';
import { RestoreVersion } from '../../src/app/commands/keptVersions';
import { Undo } from '../../src/app/commands/undo';
import { recordContent } from '../fixtures/recordContent';
import { dealQuestions } from '../../src/app/state';

describe('a record deleted on two PCs', () => {
  for (const skewB of [5000, -5000]) for (const who of ['A', 'B'] as const) {
    it(`a question restores on ${who} (the other PC's clock ${skewB > 0 ? 'ahead' : 'behind'})`, async () => {
      const { A, B, dealId, qid } = await twoPcs(skewB);
      okd(await A.store.dispatch(DeleteQuestion, { dealId, questionId: qid })); okd(await B.store.dispatch(DeleteQuestion, { dealId, questionId: qid }));
      await syncAll(A, B);
      const P = who === 'A' ? A : B, O = who === 'A' ? B : A;
      expect(P.store.get().tombstones[qid]).toBeDefined(); expect(P.store.get().tombstones[qid]).toEqual(O.store.get().tombstones[qid]);   // both PCs list the same deletion
      okd(await P.store.dispatch(RestoreQuestion, { dealId, questionId: qid }));
      await syncAll(A, B);
      for (const X of [A, B]) {
        expect(X.store.get().questions[qid]?.text).toBe('Is there a decommissioning bond?'); expect(X.store.get().tombstones[qid]).toBeUndefined(); expect(X.store.get().conflicts[qid]).toBeUndefined();
        expect((await X.repo.sync()).ok && ((await X.repo.sync()) as any).value.clashes).toEqual([]);
      }
      // and it is an ordinary question again: edited, deleted and restored once more
      okd(await O.store.dispatch(EditQuestionField, { dealId, questionId: qid, field: 'text', value: 'Is there a decommissioning bond in place?' }));
      okd(await O.store.dispatch(DeleteQuestion, { dealId, questionId: qid })); await syncAll(A, B);
      okd(await P.store.dispatch(RestoreQuestion, { dealId, questionId: qid })); await syncAll(A, B);
      expect(O.store.get().questions[qid]?.text).toBe('Is there a decommissioning bond in place?');
    });
  }
  it('a finding restores on either PC', async () => {
    const { A, B, dealId, fid } = await twoPcs();
    okd(await A.store.dispatch(DeleteFinding, { dealId, findingId: fid })); okd(await B.store.dispatch(DeleteFinding, { dealId, findingId: fid }));
    await syncAll(A, B);
    okd(await B.store.dispatch(RestoreFinding, { dealId, findingId: fid })); await syncAll(A, B);
    for (const X of [A, B]) { expect(X.store.get().findings[fid]?.title).toBe('Lock-up ratio below covenant'); expect(X.store.get().tombstones[fid]).toBeUndefined(); }
    okd(await A.store.dispatch(DeleteFinding, { dealId, findingId: fid })); okd(await A.store.dispatch(RestoreFinding, { dealId, findingId: fid }));
  });
  it('Undo of the delete brings it back on the PC whose deletion is the one listed, and is refused as changed on the other', async () => {
    const { A, B, dealId, qid } = await twoPcs(5000);
    okd(await A.store.dispatch(SetResponse, { dealId, questionId: qid, response: 'Bond issued March 3.' }));
    await syncAll(A, B);
    const before = dealQuestions(A.store.get(), dealId).map(recordContent);
    const a = okd(await A.store.dispatch(DeleteQuestion, { dealId, questionId: qid })); const b = okd(await B.store.dispatch(DeleteQuestion, { dealId, questionId: qid }));
    await syncAll(A, B);
    const ub = await B.store.dispatch(Undo, { opId: b.value.opId });
    expect(!ub.ok && ub.error.message).toBe(
      'Not undone: “Delete question” still stands because “Is there a decommissioning bond?” changed since.',
    );
    okd(await A.store.dispatch(Undo, { opId: a.value.opId })); await syncAll(A, B);
    for (const peer of [A, B]) {
      expect(dealQuestions(peer.store.get(), dealId).map(recordContent)).toEqual(before);
      expect(peer.store.get().tombstones[qid]).toBeUndefined();
    }
  });
  it('restored on both PCs at once, it is one question with nothing to choose', async () => {
    const { A, B, dealId, qid } = await twoPcs();
    okd(await A.store.dispatch(DeleteQuestion, { dealId, questionId: qid })); okd(await B.store.dispatch(DeleteQuestion, { dealId, questionId: qid })); await syncAll(A, B);
    okd(await A.store.dispatch(RestoreQuestion, { dealId, questionId: qid })); okd(await B.store.dispatch(RestoreQuestion, { dealId, questionId: qid })); await syncAll(A, B);
    for (const X of [A, B]) { expect(X.store.get().questions[qid]).toBeDefined(); expect(X.store.get().conflicts[qid]).toBeUndefined(); expect(X.store.get().tombstones[qid]).toBeUndefined(); }
    okd(await A.store.dispatch(DeleteQuestion, { dealId, questionId: qid }));
  });
  for (const skewB of [5000, -5000]) it(`Restore brings back the last thing typed, whichever PC's clock deleted first (the other PC's clock ${skewB > 0 ? 'ahead' : 'behind'})`, async () => {
    // adoe types a response and then deletes; sroe, who never saw the response, deletes the question as it was before
    const { A, B, dealId, qid } = await twoPcs(skewB);
    okd(await A.store.dispatch(SetResponse, { dealId, questionId: qid, response: 'Bond issued March 3.' }));
    okd(await A.store.dispatch(DeleteQuestion, { dealId, questionId: qid })); okd(await B.store.dispatch(DeleteQuestion, { dealId, questionId: qid }));
    await syncAll(A, B);
    for (const X of [A, B]) expect((X.store.get().tombstones[qid].snapshot as { response: string }).response).toBe('Bond issued March 3.');
    okd(await B.store.dispatch(RestoreQuestion, { dealId, questionId: qid })); await syncAll(A, B);
    for (const X of [A, B]) expect(X.store.get().questions[qid]?.response).toBe('Bond issued March 3.');
  });
  it('deleted on three PCs, it restores on the third', async () => {
    const { A, B, dealId, qid } = await twoPcs(); const C = pc('Laptop', 'kroe', -3000);
    carry(A.shared, C.shared); await C.store.boot(); await C.store.loadDeal(dealId, { gaps: false }); await C.drain();
    for (const X of [A, B, C]) okd(await X.store.dispatch(DeleteQuestion, { dealId, questionId: qid }));
    await syncAll(A, B, C);
    okd(await C.store.dispatch(RestoreQuestion, { dealId, questionId: qid })); await syncAll(A, B, C);
    for (const X of [A, B, C]) { expect(X.store.get().questions[qid]).toBeDefined(); expect(X.store.get().tombstones[qid]).toBeUndefined(); }
  });
  it('a merge import that matches it brings it back', async () => {
    const { A, B, dealId, qid } = await twoPcs();
    okd(await A.store.dispatch(DeleteQuestion, { dealId, questionId: qid })); okd(await B.store.dispatch(DeleteQuestion, { dealId, questionId: qid })); await syncAll(A, B);
    const rows = [row(1, 'Is there a decommissioning bond?', 'Yes, issued March 3.')];
    const imp = okd(await B.store.dispatch(ImportQuestions, { dealId, rows }));
    await syncAll(A, B);
    for (const X of [A, B]) { expect(X.store.get().questions[qid]?.response).toBe('Yes, issued March 3.'); expect(X.store.get().tombstones[qid]).toBeUndefined(); }
    okd(await B.store.dispatch(Undo, { opId: imp.value.opId })); await syncAll(A, B);                                   // and Undo of the import deletes it again
    for (const X of [A, B]) { expect(X.store.get().questions[qid]).toBeUndefined(); expect(X.store.get().tombstones[qid]).toBeDefined(); }
    okd(await A.store.dispatch(RestoreQuestion, { dealId, questionId: qid }));
  });
  it('a third PC that reads everything afterwards shows the same', async () => {
    const { A, B, dealId, qid } = await twoPcs();
    okd(await A.store.dispatch(DeleteQuestion, { dealId, questionId: qid })); okd(await B.store.dispatch(DeleteQuestion, { dealId, questionId: qid })); await syncAll(A, B);
    okd(await B.store.dispatch(RestoreQuestion, { dealId, questionId: qid })); await syncAll(A, B);
    const C = pc('Laptop', 'kroe');
    carry(A.shared, C.shared);
    await C.store.boot();
    await C.store.loadDeal(dealId, { gaps: false });
    await C.drain();
    expect(C.store.get().questions[qid]).toBeDefined(); expect(C.store.get().tombstones[qid]).toBeUndefined();
  });
});

describe('a window that has not yet read the other PC\'s deletion note', () => {
  // B's note, with the response B typed before deleting, has reached A's folder but A's window has not looked yet
  const RESP = 'Bond issued March 3.';
  async function race() {
    const t = await twoPcs(); const { A, B, dealId, qid } = t;
    const a = okd(await A.store.dispatch(DeleteQuestion, { dealId, questionId: qid }));
    okd(await B.store.dispatch(SetResponse, { dealId, questionId: qid, response: RESP })); okd(await B.store.dispatch(DeleteQuestion, { dealId, questionId: qid }));
    carry(A.shared, B.shared);
    return { ...t, a };
  }
  for (const how of ['Restore', 'Undo', 'merge import'] as const) it(`${how} is refused as changed elsewhere, then brings back what the other PC typed`, async () => {
    const { A, B, dealId, qid, a } = await race();
    const go = () => how === 'Restore' ? A.store.dispatch(RestoreQuestion, { dealId, questionId: qid }) : how === 'Undo' ? A.store.dispatch(Undo, { opId: a.value.opId })
      : A.store.dispatch(ImportQuestions, { dealId, rows: [row(1, 'Is there a decommissioning bond?')] });
    const first = await go();
    expect(!first.ok && first.error.kind).toBe('conflict');
    await A.store.refreshSync();
    for (const peer of [A, B]) {
      await peer.store.refreshSync();
      const tombstone = peer.store.get().tombstones[qid];
      expect((tombstone.snapshot as { response: string }).response).toBe(RESP);
    }
    if (how !== 'Undo') okd(await go()); else okd(await A.store.dispatch(RestoreQuestion, { dealId, questionId: qid }));   // Undo checks the note it wrote, which is no longer the one listed
    await syncAll(A, B);
    for (const X of [A, B]) { expect(X.store.get().questions[qid]?.response).toBe(RESP); expect(X.store.get().tombstones[qid]).toBeUndefined(); }
  });
  it('a finding is refused the same way, and restores with what the other PC typed', async () => {
    const { A, B, dealId, fid } = await twoPcs();
    okd(await A.store.dispatch(DeleteFinding, { dealId, findingId: fid }));
    okd(await B.store.dispatch(EditFinding, { dealId, findingId: fid, title: 'Lock-up ratio below covenant',
      workstream: 'Financial', body: ['DSCR 1.02x, re-tested.'] }));
    okd(await B.store.dispatch(DeleteFinding, { dealId, findingId: fid }));
    carry(A.shared, B.shared);
    const first = await A.store.dispatch(RestoreFinding, { dealId, findingId: fid }); expect(!first.ok && first.error.kind).toBe('conflict');
    await A.store.refreshSync();
    okd(await A.store.dispatch(RestoreFinding, { dealId, findingId: fid })); await syncAll(A, B);
    for (const X of [A, B]) expect(X.store.get().findings[fid]?.body).toEqual(['DSCR 1.02x, re-tested.']);
  });
});

describe('a delete and an edit chosen opposite ways on two PCs', () => {
  async function opposite() {
    const t = await twoPcs(); const { A, B, dealId, qid } = t;
    okd(await A.store.dispatch(DeleteQuestion, { dealId, questionId: qid })); okd(await B.store.dispatch(SetResponse, { dealId, questionId: qid, response: 'Bond issued March 3.' }));
    await syncAll(A, B);
    const del = (X: PC) => X.store.get().conflicts[qid].versions.find((v) => v.deleted)!.id, kept = (X: PC) => X.store.get().conflicts[qid].versions.find((v) => !v.deleted)!.id;
    okd(await A.store.dispatch(ResolveConflict, { dealId, recordId: qid, keep: del(A) })); okd(await B.store.dispatch(ResolveConflict, { dealId, recordId: qid, keep: kept(B) }));
    await syncAll(A, B);
    for (const X of [A, B]) expect(X.store.get().conflicts[qid]?.versions.length).toBe(2);              // the delete beside the edit again, which is right
    return { ...t, del, kept };
  }
  for (const who of ['A', 'B'] as const) {
    it(`the second choice goes through on ${who}: keep the edit`, async () => {
      const { A, B, dealId, qid, kept } = await opposite(); const P = who === 'A' ? A : B;
      okd(await P.store.dispatch(ResolveConflict, { dealId, recordId: qid, keep: kept(P) })); await syncAll(A, B);
      for (const X of [A, B]) { expect(X.store.get().questions[qid]?.response).toBe('Bond issued March 3.'); expect(X.store.get().conflicts[qid]).toBeUndefined(); expect(X.store.get().tombstones[qid]).toBeUndefined(); }
      okd(await A.store.dispatch(EditQuestionField, { dealId, questionId: qid, field: 'text', value: 'Is the decommissioning bond in place?' }));       // and it takes edits again
    });
    it(`the second choice goes through on ${who}: keep it deleted, and it restores with the response`, async () => {
      const { A, B, dealId, qid, del } = await opposite(); const P = who === 'A' ? A : B;
      okd(await P.store.dispatch(ResolveConflict, { dealId, recordId: qid, keep: del(P) })); await syncAll(A, B);
      for (const X of [A, B]) { expect(X.store.get().questions[qid]).toBeUndefined(); expect(X.store.get().conflicts[qid]).toBeUndefined(); expect(X.store.get().tombstones[qid]).toBeDefined(); }
      // the response typed on B is under Deleted as an entry of its own, once, and restores
      const entries = (X: PC) => Object.values(X.store.get().tombstones).filter((t: any) => t.of === qid) as any[];
      for (const X of [A, B]) expect(entries(X).map((t) => t.snapshot.response)).toEqual(['Bond issued March 3.']);
      okd(await B.store.dispatch(RestoreVersion, { dealId, entryId: entries(B)[0].id })); await syncAll(A, B);
      for (const X of [A, B]) { expect(X.store.get().questions[qid]?.response).toBe('Bond issued March 3.'); expect(X.store.get().tombstones[qid]).toBeUndefined(); }
    });
  }
  it('the second choice can be undone and made the other way', async () => {
    const { A, B, dealId, qid, del, kept } = await opposite();
    const c = okd(await A.store.dispatch(ResolveConflict, { dealId, recordId: qid, keep: kept(A) }));
    okd(await A.store.dispatch(Undo, { opId: c.value.opId })); await syncAll(A, B);
    for (const X of [A, B]) expect(X.store.get().conflicts[qid]?.versions.length).toBe(2);
    okd(await B.store.dispatch(ResolveConflict, { dealId, recordId: qid, keep: del(B) })); await syncAll(A, B);
    for (const X of [A, B]) { expect(X.store.get().questions[qid]).toBeUndefined(); expect(X.store.get().tombstones[qid]).toBeDefined(); expect(X.store.get().conflicts[qid]).toBeUndefined(); }
  });
  it('a finding takes the same path', async () => {
    const { A, B, dealId, fid } = await twoPcs();
    okd(await A.store.dispatch(DeleteFinding, { dealId, findingId: fid }));
    okd(await B.store.dispatch(EditFinding, { dealId, findingId: fid, title: 'Lock-up ratio below covenant',
      workstream: 'Financial', body: ['DSCR 1.02x against 1.10x.'] }));
    await syncAll(A, B);
    const vs = (X: PC) => X.store.get().conflicts[fid].versions;
    okd(await A.store.dispatch(ResolveConflict, { dealId, recordId: fid, keep: vs(A).find((v) => v.deleted)!.id })); okd(await B.store.dispatch(ResolveConflict, { dealId, recordId: fid, keep: vs(B).find((v) => !v.deleted)!.id }));
    await syncAll(A, B);
    okd(await A.store.dispatch(ResolveConflict, { dealId, recordId: fid, keep: vs(A).find((v) => !v.deleted)!.id })); await syncAll(A, B);
    for (const X of [A, B]) { expect(X.store.get().findings[fid]?.body).toEqual(['DSCR 1.02x against 1.10x.']); expect(X.store.get().conflicts[fid]).toBeUndefined(); expect(X.store.get().tombstones[fid]).toBeUndefined(); }
  });
});

describe('a person\'s own list of deals changed on their two PCs', () => {
  // the same rule as a deletion note: nobody is offered a choice between two versions of it, so it must keep taking writes
  async function twoVersions() {
    const { A, dealId } = await twoPcs(); const A2 = pc('PC B', 'adoe', 3000);
    carry(A.shared, A2.shared); await A2.store.boot(); await A2.drain();
    okd(await A.store.dispatch(SetDealMember, { dealId, on: false }));
    okd(await A2.store.dispatch(SetDealMember, { dealId, on: false })); okd(await A2.store.dispatch(SetDealMember, { dealId, on: true }));
    await syncAll(A, A2);
    return { A, A2, dealId };
  }
  it('the deal can still be added to and taken off the list', async () => {
    const { A, A2, dealId } = await twoVersions(); const mine = (X: PC) => Object.values(X.store.get().members).find((m) => m.dealId === dealId)!.on;
    expect(mine(A)).toBe(mine(A2));
    okd(await A.store.dispatch(SetDealMember, { dealId, on: !mine(A) })); await syncAll(A, A2);
    expect(mine(A)).toBe(mine(A2));
    okd(await A2.store.dispatch(SetDealMember, { dealId, on: !mine(A2) })); await syncAll(A, A2);
    expect(mine(A)).toBe(mine(A2));
  });
  it('the deal can still be deleted', async () => {
    const { A, A2, dealId } = await twoVersions();
    okd(await A2.store.dispatch(DeleteDeal, { dealId, typedName: 'Project Proseware' })); await syncAll(A, A2);
    for (const X of [A, A2]) expect(X.store.get().deals[dealId]).toBeUndefined();
  });
});

async function startScaleDeal() {
  const rows = diligenceQuestions().slice(0, 2_000).map((text, index) => row(index + 1, text));
  const { A, B, dealId } = await importedOnPeers('Proseware', rows);
  const questions = dealQuestions(A.store.get(), dealId);
  expect(questions).toHaveLength(2000);
  const twice = questions.slice(100, 220).map(({ id }) => id);
  const split = questions.slice(900, 1020).map(({ id }) => id);
  return { A, B, dealId, questions, twice, split };
}

type ScaleDeal = Awaited<ReturnType<typeof startScaleDeal>>;

async function chooseVersion(target: PC, dealId: string, recordId: string, deleted: boolean) {
  const keep = target.store.get().conflicts[recordId].versions.find((version) => !!version.deleted === deleted)!.id;
  okd(await target.store.dispatch(ResolveConflict, { dealId, recordId, keep }));
}

async function crossDeletesAndChoices({ A, B, dealId, twice, split }: ScaleDeal, pause: () => Promise<void>) {
  await eachCrossing(twice, pause, async (questionId) => {
    okd(await A.store.dispatch(DeleteQuestion, { dealId, questionId }));
    okd(await B.store.dispatch(DeleteQuestion, { dealId, questionId }));
  });
  await eachCrossing(split, pause, async (questionId) => {
    okd(await A.store.dispatch(DeleteQuestion, { dealId, questionId }));
    okd(await B.store.dispatch(SetResponse, { dealId, questionId, response: `Answered ${questionId}` }));
  });
  await syncAll(A, B);
  for (const target of [A, B]) expect(Object.keys(target.store.get().conflicts)).toHaveLength(120);
  // Each PC chooses the opposite version without first seeing the other's choice.
  await eachCrossing(split, pause, async (id) => {
    await chooseVersion(A, dealId, id, true);
    await chooseVersion(B, dealId, id, false);
  });
  await syncAll(A, B);
  for (const target of [A, B]) expect(Object.keys(target.store.get().conflicts)).toHaveLength(120);
}

async function restoreAfterSecondChoice({ A, B, dealId, twice, split }: ScaleDeal, pause: () => Promise<void>) {
  // The second choice keeps half the edited versions on A and half the deleted versions on B.
  await eachCrossing(split, pause, (id, index) => chooseVersion(index % 2 ? A : B, dealId, id, index % 2 === 0));
  await eachCrossing(twice, pause, async (questionId, index) => {
    const target = index % 2 ? A : B;
    okd(await target.store.dispatch(RestoreQuestion, { dealId, questionId }));
  });
  await syncAll(A, B);
}

async function expectAllWordsKept({ A, B, dealId, twice, split }: ScaleDeal) {
  for (const target of [A, B]) {
    const state = target.store.get();
    expect(Object.keys(state.conflicts)).toEqual([]);
    const sync = await target.repo.sync();
    expect(okd(sync).value.clashes).toEqual([]);
    expect(dealQuestions(state, dealId)).toHaveLength(2000 - 60);
    for (const id of twice) expect(state.questions[id]).toBeDefined();
    // For every crossed answer, the version not chosen remains under Deleted exactly once.
    const tombstones = Object.values(state.tombstones);
    for (const [index, id] of split.entries()) {
      const responses = tombstones.filter((entry) => entry.of === id)
        .map((entry) => (entry.snapshot as { response?: string }).response);
      if (index % 2) {
        expect(state.questions[id]?.response).toBe(`Answered ${id}`);
        expect(responses).toEqual(['']);
      } else {
        expect(state.tombstones[id]).toBeDefined();
        expect(responses).toEqual([`Answered ${id}`]);
      }
    }
    expect(tombstones.filter(({ kind }) => kind === 'question')).toHaveLength(60 + 120);
  }
}

async function restoreOnFreshPc({ A, dealId, split }: ScaleDeal) {
  const C = pc('Laptop', 'kroe');
  carry(A.shared, C.shared);
  await C.store.boot();
  await C.store.loadDeal(dealId, { gaps: false });
  await C.drain();
  expect(dealQuestions(C.store.get(), dealId)).toHaveLength(1940);
  expect(Object.keys(C.store.get().conflicts)).toEqual([]);
  // The 60 questions that stayed deleted restore with the other PC's answer, from the Deleted entry.
  for (const [index, id] of split.entries()) {
    if (index % 2) continue;
    const entry = Object.values(C.store.get().tombstones).find((tombstone) => tombstone.of === id)!;
    okd(await C.store.dispatch(RestoreVersion, { dealId, entryId: entry.id }));
    expect(C.store.get().questions[id].response).toBe(`Answered ${id}`);
  }
  expect(dealQuestions(C.store.get(), dealId)).toHaveLength(2000);
}

describe('at deal scale: 2,000 questions and 240 crossed deletes', { concurrent: false, shuffle: false }, () => {
  let deal: ScaleDeal;
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  });
  afterAll(() => {
    deal?.A.store.dispose();
    deal?.B.store.dispose();
    vi.useRealTimers();
  });

  it('opens the same 2,000-question deal on both PCs', async () => {
    deal = await startScaleDeal();
  });

  deleteBatches('keeps opposite choices', [120, 120, 120], (pause) => crossDeletesAndChoices(deal, pause));

  deleteBatches('resolves or restores every question', [120, 120], async (pause) => {
    const sharedWork = folderWork(deal.A.shared, deal.B.shared);
    const localWork = folderWork(deal.A.local, deal.B.local);
    const started = Date.now();
    const counts = await deleteWorkCounts(() => restoreAfterSecondChoice(deal, pause));
    const elapsed = Date.now() - started;
    sharedWork('shared', {
      list: 244, size: 976, read: 490, append: 240, write: 0,
      readJournalBytes: 0, writeJournalBytes: 0, syncJournalFile: 0,
    });
    localWork('local', {
      list: 244, size: 0, read: 4_105, append: 964, write: 481,
      readJournalBytes: 3_377, writeJournalBytes: 1, syncJournalFile: 0,
    });
    expect(elapsed, `Resolve and restore took ${elapsed} ms`).toBeLessThan(20_000);
    const changes = deal.split.length + deal.twice.length;
    expect(counts.questions).toBeLessThanOrEqual(4 * deal.questions.length + 32 * changes);
    expect(counts.transactions).toBeLessThanOrEqual(4 * changes);
    expect(counts.syncs).toBeLessThanOrEqual(2 * 2);
    expect(counts.reads).toBeLessThanOrEqual(12 * changes);
    expect(counts.writes).toBeLessThanOrEqual(8 * changes);
    await expectAllWordsKept(deal);
  });

  it('restores every kept-deleted answer on a fresh PC', async () => {
    await restoreOnFreshPc(deal);
  });
});
