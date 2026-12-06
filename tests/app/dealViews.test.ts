// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import type { ShownNote } from '../../src/app/commands/keptVersions';
import { dealRows } from '../../src/app/dealView';
import { deletedIssuesLists, deletedRows, visibleDeletedNotes } from '../../src/app/deletedView';
import { initialState, type Conflict } from '../../src/app/state';
import { DeleteFinding } from '../../src/app/commands/findings';
import { ImportIssuesList } from '../../src/app/commands/issuesList';
import { Deal, Question, firstMember } from '../../src/domain/model';
import { formatDateTime } from '../../src/domain/dateTime';
import { PORTFOLIO_ASSETS, portfolioQuestions } from '../fixtures/portfolioQuestions';
import { pc } from './pcs';

const old = '2026-10-12T10:00:00.000Z';
const recent = '2026-11-15T10:00:00.000Z';
const identify = (number: number) => String(number).padStart(26, '0');

function deal(id: number, name: string, group = 'live', createdAt = recent, counterparty = 'Northwind Infrastructure') {
  return Deal.parse({ id: 'd_' + identify(id), rev: 0, name, group, counterparty, createdAt, updatedAt: createdAt });
}

function dealState() {
  const state = initialState();
  const olderMine = deal(1, 'Project Alpine', 'monitor', old);
  const newerMine = deal(4, 'Project Alpine', 'live');
  const named = [olderMine, newerMine, deal(2, 'Alpine'), deal(3, 'Project Alpine')];
  const transactions = [
    'Refinancing', 'Acquisition', 'Warehouse Facility', 'Construction Loan', 'Holdco Loan',
    'Tax Equity', 'JV Buyout', 'Grid Upgrade', 'Insurance Renewal',
  ];
  const background = PORTFOLIO_ASSETS.flatMap((asset) => transactions.map((transaction) => asset + ' ' + transaction))
    .map((name, index) => deal(index + 10, 'Project ' + name, 'closed'));
  state.deals = Object.fromEntries([...named, ...background].map((entry) => [entry.id, entry]));
  state.user = { name: 'Reviewer', initials: 'R' };
  state.members = Object.fromEntries([olderMine, newerMine].map((entry) => {
    const member = firstMember(entry.id, 'Reviewer', recent);
    return [member.id, member];
  }));
  return { state, named, olderMine, newerMine };
}

describe('headless views for deals', () => {
  it('keeps membership order and case-insensitive word-start search', () => {
    const { state, named, olderMine, newerMine } = dealState();
    expect(Object.keys(state.deals)).toHaveLength(112);
    expect(dealRows(state, '  ALPINE ').slice(-4).map(({ deal }) => deal.id)).toEqual([
      named[3].id, named[2].id, newerMine.id, olderMine.id,
    ]);
    expect(dealRows(state, 'northwind')).toHaveLength(112);
    expect(dealRows(state, 'alpin').slice(-4).map(({ deal }) => deal.id)).toContain(named[0].id);
    expect(dealRows(state, 'lpine')).toHaveLength(0);
  });
});

const conflictVersion = (data: Conflict['versions'][number]['data'], id: string) => ({
  id, from: 'Office', by: 'Reviewer', at: recent, data, raw: data,
});

function deletedQuestionFixture() {
  const state = initialState();
  const { id: dealId } = deal(1, 'Project Alpine');
  const matching = Question.parse({
    id: `q_${identify(1)}`, dealId, rev: 0, n: 1, text: 'Has the bond been posted?', response: 'Yes, in 2024.',
    createdAt: old, updatedAt: old,
  });
  const distinct = { ...matching, response: 'Not until financial close.' };
  const note: ShownNote = {
    id: matching.id, kind: 'question', dealId, title: matching.text, snapshot: matching, at: old, actor: 'Casey',
    from: 'First PC', copies: [{ ver: 'copy-2', snapshot: distinct, at: recent, actor: 'Jordan', from: 'Second PC' }],
  };
  state.questions[matching.id] = matching;
  state.tombstones[note.id] = note;
  return { state, dealId, matching, distinct, note };
}

describe('Deleted rows for an open conflict', () => {
  it('retains an unmatched copy with the same restore selector when the primary matches parsed data', () => {
    const { state, dealId, matching, distinct, note } = deletedQuestionFixture();
    const unrelated = { ...note, id: `q_${identify(2)}`, copies: [] };
    const entry = { ...note, id: `${note.id}~set-aside`, of: note.id, copies: [] };
    state.tombstones[unrelated.id] = unrelated;
    state.tombstones[entry.id] = entry;
    state.conflicts[note.id] = {
      id: note.id, dealId, kind: 'question', versions: [
        { ...conflictVersion({ ...matching, rev: 2 }, 'edited'), raw: undefined },
        conflictVersion(null, 'unreadable'),
      ],
    };
    const rows = deletedRows(visibleDeletedNotes(state, dealId), state.conflicts);
    expect(rows.map(({ key, t, copy, actor, at, from, snapshot }) => [key, t.id, copy?.ver, actor, at, from, snapshot]))
      .toEqual([
        [`${note.id}@copy-2`, note.id, 'copy-2', 'Jordan', recent, 'Second PC', distinct],
        [unrelated.id, unrelated.id, undefined, 'Casey', old, 'First PC', matching],
      ]);
  });

  it.each(['raw', 'held'] as const)('retains the original primary when a secondary copy matches %s', (source) => {
    const { state, dealId, matching, distinct, note } = deletedQuestionFixture();
    const [copy] = note.copies!;
    const { priority: _default, ...raw } = matching;
    const snapshot = source === 'raw' ? raw : matching;
    const alternative = source === 'raw'
      ? { ...conflictVersion(matching, 'edited'), raw }
      : { ...conflictVersion(null, 'deleted'), deleted: true, raw: undefined, held: matching };
    state.tombstones[note.id] = { ...note, snapshot: distinct, copies: [{ ...copy, snapshot }] };
    state.conflicts[note.id] = {
      id: note.id, dealId, kind: 'question', versions: [
        { ...conflictVersion(null, 'unreadable'), raw: undefined },
        alternative,
      ],
    };
    const rows = deletedRows(visibleDeletedNotes(state, dealId), state.conflicts);
    expect(rows.map(({ key, t, copy, actor, at, from, snapshot }) => [key, t.id, copy?.ver, actor, at, from, snapshot]))
      .toEqual([[note.id, note.id, undefined, 'Casey', old, 'First PC', distinct]]);
  });

  it('does not hide a row on the strength of an unreadable conflict version without a snapshot', () => {
    const { state, dealId, note } = deletedQuestionFixture();
    state.tombstones[note.id] = { ...note, snapshot: null };
    state.conflicts[note.id] = {
      id: note.id, dealId, kind: 'question', versions: [
        conflictVersion(null, 'unreadable'),
        { ...conflictVersion(null, 'deleted'), deleted: true, raw: undefined, held: null },
      ],
    };
    const rows = deletedRows(visibleDeletedNotes(state, dealId), state.conflicts);
    expect(rows.map(({ key }) => key)).toEqual([`${note.id}@copy-2`, note.id]);
  });

  it('still hides a stale plain deletion note for a live record with no conflict', () => {
    const { state, dealId } = deletedQuestionFixture();
    expect(visibleDeletedNotes(state, dealId)).toEqual([]);
  });
});

describe('kept records and list revisions', () => {
  it('keeps conflict copies separate and shows distinct imports of one list after a re-import', async () => {
    const { store } = pc('Deleted view fixture', 'reviewer');
    await store.boot();
    expect((await store.dispatch(CreateDeal, { name: 'Alpine', folders: [] })).ok).toBe(true);
    const [dealId] = Object.keys(store.get().deals);
    const points = portfolioQuestions().slice(0, 110).map((text, index) => ({
      n: String(index + 1), text, title: text.slice(0, 75), workstream: 'Financial',
    }));
    const first = { dealId, doc: 'doc_credit_v1', list: 'Credit diligence.pdf', points };
    const second = { ...first, doc: 'doc_credit_v2', list: 'Credit diligence.docx' };
    expect((await store.dispatch(ImportIssuesList, first)).ok).toBe(true);
    const removed = Object.values(store.get().findings)[0];
    expect((await store.dispatch(DeleteFinding, { dealId, findingId: removed.id })).ok).toBe(true);
    expect((await store.dispatch(ImportIssuesList, second)).ok).toBe(true);
    const stored = store.get();
    const lists = deletedIssuesLists(stored, dealId);
    expect(lists.map(({ doc, twin, title }) => [doc, twin, title])).toEqual([
      [second.doc, true, 'Credit diligence'], [first.doc, true, 'Credit diligence'],
    ]);
    expect(lists.every(({ when, at }) => when === formatDateTime(at, true))).toBe(true);
    expect(lists.map((list) => [list.made.length, list.joined.length])).toEqual([[110, 0], [109, 0]]);
    const note = stored.tombstones[removed.id];
    const withCopy = {
      ...note, copies: [{ ver: 'another', from: 'Other PC', actor: 'Reviewer', at: recent, snapshot: removed }],
    };
    const state = { ...stored, tombstones: { [removed.id]: withCopy } };
    expect(deletedRows(visibleDeletedNotes(state, dealId)).map(({ key }) => key)).toEqual([
      removed.id + '@another', removed.id,
    ]);
    const conflict: Conflict = {
      id: removed.id, dealId, kind: 'finding',
      versions: [conflictVersion(removed, 'edited'), conflictVersion(null, 'deleted')],
    };
    const conflicts = { [removed.id]: conflict };
    expect(deletedRows(visibleDeletedNotes({ ...state, conflicts }, dealId), conflicts)).toEqual([]);
    expect(visibleDeletedNotes(stored, dealId)).toHaveLength(1);

    const finding = lists[1].made[0];
    const point = points.find(({ text }) => text === finding.body[0])!;
    const join = { dealId, doc: 'doc_joined', list: 'Loan covenants.pdf', points: [{ ...point, join: finding.id }] };
    expect((await store.dispatch(ImportIssuesList, join)).ok).toBe(true);
    const joined = deletedIssuesLists(store.get(), dealId).find(({ doc }) => doc === join.doc)!;
    expect([joined.made.length, joined.joined.length]).toEqual([0, 1]);
  });
});
