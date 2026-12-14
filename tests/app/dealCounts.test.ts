// @vitest-environment node
import { expect, it } from 'vitest';
import { findingPage } from '../../src/app/findingRows';
import { checklistRows } from '../../src/app/checklistView';
import { memoItems } from '../../src/app/memo';
import {
  checkLine, checklistStandingCounts, firmListRows,
  checkLeftCount, findingCounts, indexingTotals, questionCounts,
  uncheckedChecklistCount,
} from '../../src/app/dealCounts';
import { removableIssuesLists, visibleDeletedNotes } from '../../src/app/deletedView';
import { initialState } from '../../src/app/state';
import { Item, itemId, ListRecord, listId } from '../../src/domain/checklist';
import { derivedId } from '../../src/domain/derivedId';
import { Finding, Folder, Question, type QuestionStatus } from '../../src/domain/model';
import type { ChecklistRow } from '../../src/ports';
import { scaleMemoInput } from '../fixtures/memoScale';
import { ITEMS } from '../fixtures/pastedList';

const { id: dealId, rev, createdAt, updatedAt } = scaleMemoInput.deal;
const record = { dealId, rev, createdAt, updatedAt };
const sites = ['coastal', 'central', 'upland', 'eastern', 'western', 'southern'];
const phases = ['first draw', 'completion', 'term conversion'];
const lastProgress = { items: 2140, findings: 120, gaps: 2, unsettled: 2, satisfied: 2016 };

function checklistDeal() {
  const state = initialState();
  state.deals[dealId] = scaleMemoInput.deal;
  state.dealLoad[dealId] = 'loaded';
  state.progress[dealId] = { folders: [], checklist: lastProgress };
  const rows: ChecklistRow[] = [];
  for (const site of sites) {
    for (const phase of phases) {
      for (const { t, s, sub } of ITEMS) {
        const text = `${site} site, ${phase}: ${t}`;
        const id = itemId(dealId, text);
        state.items[id] = Item.parse({ ...record, id, text, section: s, subsection: sub });
        rows.push({ id, text, result: 'satisfied', docs: [] });
      }
    }
  }
  for (const row of rows.slice(0, 120)) {
    const id = derivedId('f', [dealId, row.id]);
    row.result = 'finding';
    row.findingId = id;
    state.findings[id] = Finding.parse({
      ...record, id, itemId: row.id, raisedAt: createdAt, origin: 'ai', title: `Evidence outstanding: ${row.text}`,
      body: ['The signed supporting document is missing from the closing package.'], sources: [], workstream: 'Legal',
    });
  }
  const gone = state.findings[rows[118].findingId!];
  delete state.findings[gone.id];
  state.tombstones[gone.id] = {
    id: gone.id, title: gone.title, kind: 'finding', dealId, snapshot: gone, at: updatedAt, actor: 'reviewer',
  };
  state.findings[rows[119].findingId!].status = 'closed';
  rows[120].result = 'gap';
  rows[121].result = 'gap';
  rows[122].result = 'unchecked';
  rows[123].result = 'unsettled';
  // The last check predates twenty additions and three items being switched off.
  state.checklists[dealId] = rows.slice(0, 2140);
  for (const row of [rows[0], rows[120], rows[2159]]) state.items[row.id].off = true;
  return state;
}

it('counts the same standings as the Checklist when a check predates additions and items being turned off', () => {
  const state = checklistDeal();
  expect(Object.keys(state.findings)).toHaveLength(119);
  const { counts } = checklistRows(state, dealId);
  expect(counts).toEqual({ all: 2160, finding: 117, gone: 1, person: 1, gap: 1, open: 21, satisfied: 2016, off: 3 });
  expect(checklistStandingCounts(state, dealId)).toEqual({ ...counts, toResolve: 119, settled: 2017, offOpen: 1 });
});

it('gives the deal memo the same checklist counts as Overview, new and turned-off items included (#1064)', () => {
  const state = checklistDeal();
  const items = memoItems(state, dealId)!;
  const kinds = (kind: string) => items.filter((item) => item.kind === kind).length;
  expect(items).toHaveLength(2160);
  expect([kinds('satisfied') + kinds('person'), kinds('finding'), kinds('gap'), kinds('open'), kinds('off')])
    .toEqual([2017, 118, 1, 21, 3]);   // flagged: 117 open and 1 whose finding was deleted, as on Overview
  delete state.checklists[dealId];
  expect(memoItems(state, dealId)).toBeNull();   // rows not read: no counts, not only the turned-off items
});

it('keeps the reported standings until the checklist rows arrive, including after a failed read', () => {
  const state = checklistDeal();
  const checked = state.checklists[dealId];
  delete state.checklists[dealId];
  const reported = {
    all: 2143, finding: 120, gap: 2, open: 2, satisfied: 2016, person: 0, gone: 0, off: 3,
    offOpen: 1, toResolve: 122, settled: 2016,
  };
  expect(checklistStandingCounts(state, dealId)).toEqual(reported);
  state.checklists[dealId] = 'failed';
  expect(checklistStandingCounts(state, dealId)).toEqual(reported);
  delete state.progress[dealId];
  expect(checklistStandingCounts(state, dealId)).toBeNull();
  state.checklists[dealId] = checked;
  expect(checklistStandingCounts(state, dealId)).toMatchObject({ all: 2160, gap: 1, open: 21 });
});

it('counts open findings on new active items even when progress is missing or reports zero', () => {
  const state = checklistDeal();
  for (const item of Object.values(state.items)) item.off = false;
  state.checklists[dealId] = [];
  // #2278: Of 120 findings naming items, one was closed and one deleted.
  const counts = { all: 2160, open: 2042, finding: 118, off: 0 };
  const expected = { ...counts, toResolve: 118, settled: 0 };
  expect(checklistRows(state, dealId).counts).toMatchObject(counts);
  delete state.progress[dealId];
  expect(checklistStandingCounts(state, dealId)).toMatchObject(expected);
  state.progress[dealId] = { folders: [], checklist: { items: 0, findings: 0, gaps: 0, unsettled: 0, satisfied: 0 } };
  expect(checklistStandingCounts(state, dealId)).toMatchObject(expected);
});

it('shows only turned-off items and drops an empty completed checklist despite stale positive progress', () => {
  const state = checklistDeal();
  for (const item of Object.values(state.items)) item.off = true;
  expect(checklistStandingCounts(state, dealId)).toMatchObject({
    all: 2160, off: 2160, offOpen: 118, open: 0, toResolve: 0, settled: 0,
  });
  state.items = {};
  state.checklists[dealId] = [];
  expect(checklistStandingCounts(state, dealId)).toBeNull();
});

const otherDeal = { ...scaleMemoInput.deal, id: derivedId('d', ['Project Westhaven']), name: 'Project Westhaven' };

it('shares the deal’s finding counts while keeping conflicts visible in the filtered list', () => {
  const state = checklistDeal();
  const findings = Object.values(state.findings);
  for (const finding of findings.slice(0, 47)) finding.updated = true;
  for (const finding of findings.slice(90)) {
    finding.status = 'closed';
    finding.updated = true;
    finding.workstream = 'Financial';
  }
  findings[0].workstream = '';
  for (const finding of findings.slice(19)) {
    const competing = { ...finding, title: `Updated review: ${finding.title}` };
    state.conflicts[finding.id] = {
      kind: 'finding', id: finding.id, dealId,
      versions: [finding, competing].map((data, index) => ({
        id: String(index), by: 'Reviewer', from: 'workstation', at: updatedAt, data, raw: data,
      })),
    };
  }
  const unrelated = scaleMemoInput.findings[0];
  state.findings[unrelated.id] = { ...unrelated, dealId: otherDeal.id };

  const expected = { total: 119, open: 90, reassess: 47, closed: 29 };
  expect(findingCounts(state, dealId)).toEqual(expected);
  const ordered = Object.values(state.findings).filter((finding) => finding.dealId === dealId);
  const view = findingPage(state, dealId, ordered, { status: 'reassess' });
  const rows = Array.from({ length: view.pages }, (_, index) =>
    findingPage(state, dealId, ordered, { status: 'reassess' }, index + 1).items).flat();
  expect(view.counts).toEqual({ all: 119, open: 90, reassess: 47, closed: 29 });
  expect(view.total).toBe(119);
  expect(rows.filter(({ marks }) => marks.versions === 2)).toHaveLength(100);
  expect(rows.find(({ id }) => id === findings[0].id)?.marks.versions).toBe(0);

  state.conflicts = {};
  const filtered = findingPage(state, dealId, ordered, { status: 'reassess' });
  expect(filtered.counts).toEqual(view.counts);
  expect(filtered.total).toBe(47);
});

it('counts each live question by saved status in a deal-scale Q&A log', () => {
  const state = checklistDeal();
  const statuses: QuestionStatus[] = ['open', 'answered', 'closed'];
  for (const [index, item] of Object.values(state.items).entries()) {
    const id = derivedId('q', [dealId, item.id]);
    state.questions[id] = Question.parse({
      ...record, id, text: `Please confirm the closing evidence for ${item.text}.`, n: index + 1,
      status: statuses[index % statuses.length],
    });
  }
  const other = scaleMemoInput.questions[0];
  state.questions[other.id] = { ...other, dealId: otherDeal.id };
  const deleted = scaleMemoInput.questions[1];
  state.tombstones[deleted.id] = {
    id: deleted.id, kind: 'question', dealId, title: deleted.text, snapshot: deleted, at: updatedAt, actor: 'reviewer',
  };
  expect(questionCounts(state, dealId)).toEqual({ total: 2160, open: 720, answered: 720, closed: 720 });
});

it('overlays the live file totals only for folders still linked to the deal', () => {
  const state = checklistDeal();
  const deal = state.deals[dealId];
  const legal = Folder.parse({ path: '/Southridge/Agreements', label: 'Legal', files: 112, indexed: 80, size: '84 MB' });
  const finance = Folder.parse({ path: '/Southridge/Model', label: 'Model', files: 40, indexed: 40, size: '13 MB' });
  const unlinked = Folder.parse({ path: '/Southridge/Banking', label: 'Banking', files: 400, indexed: 391, size: '9 MB' });
  deal.folders = [legal, finance];
  state.indexing[dealId] = { folders: [{ ...legal, files: 120, indexed: 120 }, unlinked], log: [] };
  expect(indexingTotals(state, deal)).toEqual({ folders: 2, files: 160, indexed: 160, unread: 0 });
  delete state.indexing[dealId];
  expect(indexingTotals(state, deal)).toEqual({ folders: 2, files: 152, indexed: 120, unread: 0 });
});

it('supplies Deleted notes newest first and removable issues lists by name, time and file id', () => {
  const state = checklistDeal();
  const [deleted] = Object.values(state.tombstones);
  const older = { ...deleted, id: derivedId('f', ['Missing loan agreement']), at: createdAt };
  state.tombstones = { [older.id]: older, [deleted.id]: deleted };
  expect(visibleDeletedNotes(state, dealId, 'finding').map(({ id }) => id)).toEqual([deleted.id, older.id]);

  const imports = [
    { doc: 'doc_z', list: 'Closing issues.pdf', at: updatedAt },
    { doc: 'doc_b', list: 'Closing issues.pdf', at: createdAt },
    { doc: 'doc_a', list: 'Closing issues.pdf', at: createdAt },
    { doc: 'doc_c', list: 'Advisor review.pdf', at: updatedAt },
  ];
  const findings = Object.values(state.findings).slice(0, imports.length);
  for (const [index, finding] of findings.entries()) {
    finding.onLists = [{ ...imports[index], n: '12', text: finding.title }];
  }
  expect(removableIssuesLists(state, dealId).map(({ doc }) => doc)).toEqual([
    'doc_c', 'doc_a', 'doc_b', 'doc_z',
  ]);
});

it('counts the firm lists for the selected layer and the latest check’s unfinished rows', () => {
  const state = checklistDeal();
  const deal = { ...state.deals[dealId], stage: 'ready' as const };
  for (const [layer, name, count] of [
    ['sector', 'Wind', 24], ['sector', 'Solar', 110], ['technology', 'Storage', 97],
  ] as const) {
    const id = listId(layer, name);
    state.firmList[id] = ListRecord.parse({
      id, rev, createdAt, updatedAt, layer, name, at: createdAt, by: 'Reviewer',
      items: ITEMS.slice(0, count).map(({ t }) => ({ text: t })),
    });
  }
  expect(firmListRows(state).filter((row) => row.layer === 'sector').map(({ name, items }) => ({ name, items })))
    .toEqual([{ name: 'Solar', items: 110 }, { name: 'Wind', items: 24 }]);
  expect(uncheckedChecklistCount(state, deal)).toBe(1);
  expect(uncheckedChecklistCount(state, { ...deal, stage: 'indexing' })).toBe(0);
  const check = { at: updatedAt, offerDeep: null, left: { at: updatedAt, items: 21, findings: 12 } };
  expect(checkLeftCount(check, false)).toBe(33);
  expect(checkLeftCount(check, true)).toBe(0);
  expect(checkLeftCount({ ...check, left: { ...check.left, changed: true } }, false)).toBe(0);
});

it('selects the Overview check independently of the run mode and warning tone', () => {
  const state = checklistDeal();
  state.deals[dealId] = { ...state.deals[dealId], stage: 'ready' };
  const deep = { size: 12, overturned: 4 };
  const left = { at: updatedAt, items: 3, findings: 2 };
  const check = { at: null, offerDeep: deep };
  function line(patch: Partial<typeof state.checks[string]>) {
    state.checks[dealId] = { ...check, ...patch };
    return checkLine(state, dealId);
  }
  const normal = { deep: false, rest: 0 };
  expect(line({ busy: 'deep', failedAt: updatedAt, left })).toMatchObject({ kind: 'running', warn: false, ...normal });
  expect(line({ failedAt: updatedAt, left })).toMatchObject({ kind: 'failed', warn: true, ...normal });
  expect(line({ left })).toMatchObject({ kind: 'left', warn: true, deep: false, rest: 5 });
  expect(line({ left: { ...left, changed: true } })).toMatchObject({ kind: 'left', warn: true, ...normal });
  expect(line({})).toMatchObject({ kind: 'deep', warn: true, deep: true, rest: 0 });
  expect(line({ offerDeep: null })).toMatchObject({ kind: 'unchecked', warn: true, unchecked: 1, ...normal });
  const checking = { quiet: [], with: [], signIn: true };
  expect(line({ checking, left })).toMatchObject({ kind: 'running', warn: true, deep: false, rest: 5 });
  expect(line({ busy: 'quick', left })).toMatchObject({ kind: 'running', warn: false, deep: false, rest: 5 });
  state.deals[dealId] = { ...state.deals[dealId], stage: 'indexing' };
  expect(line({ offerDeep: null })).toBeNull();
  expect(line({ checking, offerDeep: null })).toMatchObject({ kind: 'running', warn: false, ...normal });
});
