// @vitest-environment node
// Deletes across PCs at deal scale, on a realistic list: 2,400 due diligence questions of a project-finance deal, with
// responses as a counterparty writes them. Three kinds of crossing at once, 390 records in all: a question deleted on
// both PCs as it was, a question each PC answered differently and then deleted, and a question deleted on one PC
// while answered on the other. Every response anyone typed must end up either on a live question or under
// Deleted, on every PC, and a PC that starts afresh must read the same.
import { folderWork, withoutBackgroundPolling } from '../adapters/folderWork';
import { processDeadlines } from '../setup/processDeadlines';
import { chained } from '../../src/domain/errors';
import { describe, it, expect, vi } from 'vitest';
import { Mem, carry, pc, syncAll, row, okd, type PC } from './pcs';
import { dealList } from '../backend/dealList';
import { Conflicts, Deleted } from '../../src/app/actions/readRecordVersions';
import { ListQuestions } from '../../src/app/actions/readQuestions';
import { CreateDeal } from '../../src/app/commands/deals';
import { SetResponse, DeleteQuestion, RestoreQuestion } from '../../src/app/commands/questions';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { ResolveConflict } from '../../src/app/commands/conflicts';
import { RestoreVersion, type ShownNote } from '../../src/app/commands/keptVersions';
import type { Question } from '../../src/domain/model';
import type { Page } from '../../src/domain/page';
import type { Result } from '../../src/domain/result';

const FOLDERS = ['1.1 Corporate', '2.3 Offtake', '3.2 Construction', '4.1 Financing', '5.4 Permits', '6.2 Insurance'];
/** A response as a counterparty writes one, different for each question and each PC. */
const reply = (index: number, who: 'A' | 'B') => who === 'A'
  ? `Provided in data room folder ${FOLDERS[index % FOLDERS.length]}, document ${index + 11}. `
    + `Executed March ${(index % 28) + 1}, 2025; Amendment No. ${(index % 3) + 1} is with the counterparty `
    + 'for signature.'
  : `See ${FOLDERS[(index + 3) % FOLDERS.length]}/${index + 7}. The sponsor confirms no notice of default `
    + `has been given or received, and an estoppel is expected by ${(index % 12) + 1} June.`;

async function allPages<Item>(read: (page: number) => Promise<Result<Page<Item>>>) {
  const items: Item[] = [];
  let pages = 1;
  let total = 0;
  for (let page = 1; page <= pages; page++) {
    const result = await read(page);
    if (!result.ok) throw chained(result.error.message, result.error);
    items.push(...result.value.items);
    pages = result.value.pages;
    total = result.value.total;
  }
  expect(items).toHaveLength(total);
  return items;
}

const publicQuestions = (target: PC, deal: string) =>
  allPages((page) => ListQuestions.run(target.store, { deal, page }));
const publicConflicts = (target: PC, deal: string) => allPages((page) => Conflicts.run(target.store, { deal, page }));
const publicDeleted = (target: PC, deal: string) => allPages((page) => Deleted.run(target.store, { deal, page }));

async function startDeal() {
  const A = pc('PC A', 'adoe');
  const B = pc('PC B', 'sroe', -4000);
  await A.store.boot();
  okd(await A.store.dispatch(CreateDeal, { name: 'Proseware Solar', folders: [] }));
  const [dealId] = Object.keys(A.store.get().deals);
  await A.store.loadDeal(dealId, { gaps: false });
  const { items } = dealList();
  const rows = items.map((text, index) => row(index + 1, text, index % 4 ? '' : reply(index, 'A')));
  okd(await A.store.dispatch(ImportQuestions, { dealId, rows }));
  carry(A.shared, B.shared);
  await B.store.boot();
  await B.store.loadDeal(dealId, { gaps: false });
  await B.drain();
  const initial = await publicQuestions(A, dealId);
  expect(initial).toHaveLength(2400);
  expect(new Set(initial.map(({ id }) => id)).size).toBe(2400);
  return { A, B, dealId, initial };
}

async function choose(target: PC, dealId: string, recordId: string, deleted: boolean) {
  const keep = target.store.get().conflicts[recordId].versions.find((version) => !!version.deleted === deleted)!.id;
  okd(await target.store.dispatch(ResolveConflict, { dealId, recordId, keep }));
}

async function setAsideBeforeLaterConflict(
  A: PC, B: PC, dealId: string, questionId: string, first: string, second: string,
) {
  okd(await A.store.dispatch(SetResponse, { dealId, questionId, response: first }));
  okd(await A.store.dispatch(DeleteQuestion, { dealId, questionId }));
  okd(await B.store.dispatch(SetResponse, { dealId, questionId, response: second }));
  const fromB = new Mem();
  carry(B.shared, fromB);
  carry(fromB, A.shared);
  await A.store.refreshSync();
  await A.drain();
  await choose(A, dealId, questionId, false);
  // B deletes without seeing the choice, opening another conflict while the earlier words stay in Deleted (#1928).
  okd(await B.store.dispatch(DeleteQuestion, { dealId, questionId }));
}

async function crossDeletes(A: PC, B: PC, dealId: string, initial: Question[]) {
  // Spread each kind of crossing over the list, not one block.
  const pick = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) => initial[from + index * 6].id);
  const twice = pick(1, 150);
  const typed = pick(3, 120);
  const split = pick(5, 120);
  const later = split[1];
  const at = new Map(initial.map(({ id, n }) => [id, n - 1]));
  const responses = new Map(initial.filter(({ n }) => (n - 1) % 4 === 0)
    .map(({ id, n }) => [id, [reply(n - 1, 'A')]]));
  const earlier = reply(at.get(later)!, 'A');
  const laterResponse = reply(at.get(later)!, 'B');
  responses.set(later, [earlier, laterResponse]);
  await setAsideBeforeLaterConflict(A, B, dealId, later, earlier, laterResponse);
  const remove = async (target: PC, questionId: string) => {
    okd(await target.store.dispatch(DeleteQuestion, { dealId, questionId }));
  };
  const respond = async (target: PC, questionId: string, response: string) => {
    okd(await target.store.dispatch(SetResponse, { dealId, questionId, response }));
  };
  for (const id of twice) {
    await remove(A, id);
    await remove(B, id);
  }
  for (const id of typed) {
    const index = at.get(id)!;
    const first = reply(index, 'A');
    const second = reply(index, 'B');
    responses.set(id, [first, second]);
    await respond(A, id, first);
    await remove(A, id);
    await respond(B, id, second);
    await remove(B, id);
  }
  for (const id of split.filter((id) => id !== later)) {
    const answer = reply(at.get(id)!, 'B');
    responses.set(id, [answer]);
    await remove(A, id);
    await respond(B, id, answer);
  }
  await syncAll(A, B);
  return { twice, typed, split, later, earlier, responses };
}

type Crosses = Awaited<ReturnType<typeof crossDeletes>>;

async function resolveAndRestore(A: PC, B: PC, dealId: string, { twice, typed, split }: Crosses) {
  // Make opposite choices before either PC has synced, then resolve each resulting conflict.
  for (const id of split) {
    await choose(A, dealId, id, true);
    await choose(B, dealId, id, false);
  }
  await syncAll(A, B);
  for (const [index, id] of split.entries()) await choose(index % 2 ? A : B, dealId, id, index % 2 === 0);
  for (const [index, questionId] of twice.entries()) {
    const target = index % 2 ? A : B;
    okd(await target.store.dispatch(RestoreQuestion, { dealId, questionId }));
  }
  for (const [index, questionId] of typed.entries()) {
    const target = index % 2 ? A : B;
    const note: ShownNote = target.store.get().tombstones[questionId];
    const copy = index % 3 ? note.copies![0].ver : undefined;
    okd(await target.store.dispatch(RestoreQuestion, { dealId, questionId, copy }));
  }
  await syncAll(A, B);
}

type PublicDeletedRows = Awaited<ReturnType<typeof publicDeleted>>;

function deletedByQuestion(rows: PublicDeletedRows) {
  const byId = new Map<string, PublicDeletedRows>();
  for (const row of rows) {
    expect(row.kind).toBe('question');
    const { id } = row.snapshot as Question;
    const previous = byId.get(id) ?? [];
    previous.push(row);
    byId.set(id, previous);
  }
  return byId;
}

async function checkLiveAndDeleted(
  target: PC, dealId: string, initial: Question[], { typed, split, responses }: Crosses,
) {
  expect(await publicConflicts(target, dealId), target.label).toEqual([]);
  const keptDeleted = new Set(split.filter((_, index) => index % 2 === 0));
  const live = new Map((await publicQuestions(target, dealId)).map((question) => [question.id, question.response]));
  const expectedLive = initial.map(({ id }) => id).filter((id) => !keptDeleted.has(id)).sort();
  expect([...live.keys()].sort(), target.label).toEqual(expectedLive);
  const rows = await publicDeleted(target, dealId);
  const deleted = deletedByQuestion(rows);
  for (const [id, expected] of responses) {
    const actual = [live.get(id), ...(deleted.get(id) ?? []).map(({ snapshot }) => (snapshot as Question).response)];
    for (const response of expected) expect(actual, `${target.label}: ${id}`).toContain(response);
  }
  // After a typed deletion is restored, only the other response is still in Deleted.
  for (const id of typed) {
    const expected = responses.get(id)!;
    const response = live.get(id);
    expect(expected, target.label).toContain(response);
    const other = expected.filter((words) => words !== response);
    expect(deleted.get(id)?.map(({ snapshot }) => (snapshot as Question).response), target.label).toEqual(other);
  }
  return deleted;
}

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;

describe('deletes across PCs at deal scale, realistic list', () => {
  it('2,400 questions and 390 crossed deletes keep all typed work on every PC', withoutBackgroundPolling(async () => {
    const { A, B, dealId, initial } = await startDeal();
    const crossed = await crossDeletes(A, B, dealId, initial);
    const { split, typed, later, earlier, responses } = crossed;
    for (const target of [A, B]) {
      const conflicts = await publicConflicts(target, dealId);
      expect(conflicts.map(({ recordId }) => recordId).sort(), target.label).toEqual([...split].sort());
      const deleted = await publicDeleted(target, dealId);
      expect(deleted).toHaveLength(150 + 2 * 120 + 1);
      const byQuestion = deletedByQuestion(deleted);
      expect(byQuestion.get(later)?.map(({ snapshot }) => (snapshot as Question).response)).toEqual([earlier]);
      for (const id of typed) {
        const actual = byQuestion.get(id)?.map(({ snapshot }) => (snapshot as Question).response).sort();
        expect(actual, `${target.label}: ${id}`).toEqual([...responses.get(id)!].sort());
      }
    }
    const sharedWork = folderWork(A.shared, B.shared);
    const localWork = folderWork(A.local, B.local);
    await resolveAndRestore(A, B, dealId, crossed);
    // Match the stand-in folder work on main with the same records and explicit syncs.
    sharedWork('shared', {
      list: 638, size: 3_175, read: 1_704, append: 630, write: 0,
      readJournalBytes: 0, writeJournalBytes: 0, syncJournalFile: 0,
    });
    localWork('local', {
      list: 638, size: 0, read: 11_199, append: 2_532, write: 1_263,
      readJournalBytes: 8_871, writeJournalBytes: 3, syncJournalFile: 0,
    });
    const C = pc('Meeting room PC', 'kroe', 2500);
    carry(A.shared, C.shared);
    await C.store.boot();
    await C.store.loadDeal(dealId, { gaps: false });
    await C.drain();
    await checkLiveAndDeleted(A, dealId, initial, crossed);
    await checkLiveAndDeleted(B, dealId, initial, crossed);
    const freshDeleted = await checkLiveAndDeleted(C, dealId, initial, crossed);

    // The kept-deleted ones come back from the fresh PC with the response from their public entry.
    const restored = split.filter((_, index) => index % 2 === 0);
    for (const id of restored) {
      const entry = freshDeleted.get(id)?.find((row) => row.id !== id);
      if (!entry) throw new Error(`Missing Deleted entry for ${id}`);
      okd(await C.store.dispatch(RestoreVersion, { dealId, entryId: entry.id }));
    }
    const final = new Map((await publicQuestions(C, dealId)).map((question) => [question.id, question.response]));
    expect([...final.keys()].sort()).toEqual(initial.map(({ id }) => id).sort());
    for (const id of restored) expect([final.get(id)]).toEqual(responses.get(id));
  }), 120_000);
});
