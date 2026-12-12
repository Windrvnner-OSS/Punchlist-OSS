// @vitest-environment node
import { expectOk } from '../expectOk';
import { describe, it, expect, vi } from 'vitest';
import {
  CreateFinding
} from '../../src/app/commands/findings';
import { ImportIssuesList, RemoveIssuesList, removable } from '../../src/app/commands/issuesList';
import { deletedIssuesLists as listsOf } from '../../src/app/deletedView';
import { syncAll } from './pcs';
import { PC, LIST, twoPcs, findingsOf, DOC } from './issuesListTwoPcsKit';

describe('a revised list under the same name, at deal scale', () => {
  const N = 2000;
  const pts = (how: string, from = 0) => Array.from({ length: N },
    (_, k) => ({ n: String(k + 1), text: k < from ? `Point ${k + 1} as counsel first wrote it.` : `Point ${
    k + 1} as counsel ${how} it.`, title: `${how} ${k + 1}`, workstream: 'Legal' }));
  it('points it repeats word for word join their findings with no model, and Remove takes off only its marks',
    async () => {
    const { a, b, dealId } = await twoPcs();
    await a.store.dispatch(ImportIssuesList, { dealId, doc: 'doc_v1', list: LIST, points: pts('first wrote') });
    await syncAll(a, b);
    // the revised list repeats its first 1,500 points as they were, and the comparison names none of them
    const r = await b.store.dispatch(ImportIssuesList,
      { dealId, doc: 'doc_v2', list: LIST, points: pts('revised', 1500) });
    expectOk(r);
    expect(b.store.get().ui.toasts.at(-1)?.text).toBe('Imported 500 findings · 1,500 already raised');
    await syncAll(a, b);
    for (const p of [a, b]) { expect(findingsOf(p, dealId).length).toBe(N + 500);
    expect(Object.keys(p.store.get().conflicts)).toEqual([]); }
    expectOk(await a.store.dispatch(RemoveIssuesList, { dealId, doc: 'doc_v2' }));
    await syncAll(a, b);
    for (const p of [a, b]) { const left = findingsOf(p, dealId);
    expect(left.length).toBe(N);
    expect(left.every((f) => f.onLists!.length === 1 && f.onLists![0].doc === 'doc_v1')).toBe(true); }
  });
  it(
    'a PC that has not yet had the first list never takes it out: Remove of the revision, before or after ' +
    'the sync, leaves the first list whole',
    async () => {
    const { a, b, dealId } = await twoPcs();
    await a.store.dispatch(ImportIssuesList, { dealId, doc: 'doc_v1', list: LIST, points: pts('first wrote') });
    await b.store.dispatch(ImportIssuesList, { dealId, doc: 'doc_v2', list: LIST, points: pts('revised', 1500) });
    await syncAll(a, b); await syncAll(a, b);
    // without the first list, B could not join the repeats: they are findings of their own on the deal (#405)
    const v1 = (p: PC) => findingsOf(p, dealId).filter((f) => f.onLists!.some((m) => m.doc === 'doc_v1'));
    for (const p of [a, b]) { expect(findingsOf(p, dealId).length).toBe(2 * N);
    expect(Object.keys(p.store.get().conflicts)).toEqual([]);
    expect(v1(p).length).toBe(N); }
    expectOk(await b.store.dispatch(RemoveIssuesList, { dealId, doc: 'doc_v2' }));
    await syncAll(a, b);
    for (const p of [a, b]) { expect(findingsOf(p, dealId).length).toBe(N); expect(v1(p).length).toBe(N); }
  });
  it(
    'Remove before the sync, on a PC that never had the other list, takes nothing of it, nor of another ' +
    'counsel\'s list sharing a point',
    async () => {
    const { a, b, dealId } = await twoPcs();
    const small = (how: string) => [{ n: '1', text: 'Reserved.', title: 'Reserved', workstream: 'Legal' },
      ...Array.from({ length: 199 }, (_, k
      ) => ({ n: String(k + 2), text: k < 150 ? `Point ${k + 2} as counsel first wrote it.` : `Point ${
      k + 2} as counsel ${how} it.`, title: 'T', workstream: 'Legal' }))];
    await a.store.dispatch(ImportIssuesList,
      { dealId, doc: 'doc_x', list: 'Seller issues.pdf', points: small('first wrote') });
    await b.store.dispatch(ImportIssuesList,
      { dealId, doc: 'doc_y', list: 'Lender issues.pdf', points: small('revised') });
    expectOk(await b.store.dispatch(RemoveIssuesList, { dealId, doc: 'doc_y' }));
    await syncAll(a, b); await syncAll(a, b);
    for (const p of [a, b]) { expect(findingsOf(p, dealId).length).toBe(200);
    expect(findingsOf(p, dealId).every((f) => f.onLists!.map((m) => m.doc).join() === 'doc_x')).toBe(true); }
  });
  it(
    'a point two same-named lists hold joins the finding the dialog named; with none named, every PC picks ' +
    'the same one',
    async () => {
    const { a, b, dealId } = await twoPcs();
    const p = { n: '3', text: 'Point three.', title: 'T', workstream: 'Legal' };
    await a.store.dispatch(ImportIssuesList, { dealId, doc: 'doc_v1', list: LIST, points: [p] });
    await a.store.dispatch(ImportIssuesList, {
      dealId, doc: 'doc_v2', list: LIST, points: [{ ...p, title: 'Own', own: true }],
    });
    await syncAll(a, b);
    const [lowest, highest] = findingsOf(a, dealId).map((finding) => finding.id).sort();
    const marks = (pc: typeof a, id: string) => pc.store.get().findings[id].onLists!.map(({ doc }) => doc).sort();
    const lowestBefore = marks(b, lowest);
    const highestBefore = marks(a, highest);
    expect([...lowestBefore, ...highestBefore].sort()).toEqual(['doc_v1', 'doc_v2']);

    await a.store.dispatch(ImportIssuesList, {
      dealId, doc: 'doc_v3', list: LIST, points: [{ ...p, join: highest }],
    });
    expect(marks(a, highest)).toEqual([...highestBefore, 'doc_v3']);
    expect(marks(a, lowest)).toEqual(lowestBefore);
    await b.store.dispatch(ImportIssuesList, { dealId, doc: 'doc_v4', list: LIST, points: [p] });
    expect(marks(b, lowest)).toEqual([...lowestBefore, 'doc_v4']);
    expect(marks(b, highest)).toEqual(highestBefore);
  });
  it('the same file saved under other names on two PCs, joining findings already raised, is one version of each',
    async () => {
    const { a, b, dealId } = await twoPcs();
    for (let k = 0; k < 40; k++) await a.store.dispatch(CreateFinding,
      { dealId, title: `Finding ${k}`, workstream: 'Legal', body: [`What finding ${k} says.`] }, { quiet: true });
    await syncAll(a, b);
    const had = findingsOf(a, dealId).map((f) => f.id);
    const joining = had.map((id, k) => ({ n: String(k + 1), text: `Point ${k + 1} as counsel wrote it.`,
      title: 'T', workstream: 'Legal', join: id }));
    await a.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: 'Issues.pdf', points: joining });
    await b.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: 'Issues (1).pdf', points: joining });
    await syncAll(a, b); await syncAll(a, b);
    for (const p of [a, b]) { expect(Object.keys(p.store.get().conflicts)).toEqual([]);
    expect(findingsOf(p, dealId).every((f) => f.onLists?.length === 1)).toBe(true);
    expect(listsOf(p.store.get(), dealId).length).toBe(1); }
  });
  it(
    'two same-named lists whose points only joined findings, brought in within one minute, still read apart ' +
    'in Deleted',
    async () => {
    const { a, b, dealId } = await twoPcs();
    for (let k = 0; k < 5; k++) await a.store.dispatch(CreateFinding,
      { dealId, title: `Finding ${k}`, workstream: 'Legal', body: [`What finding ${k} says.`] }, { quiet: true });
    const had = findingsOf(a, dealId).map((f) => f.id);
    const joining = (how: string) => had.map(
      (id, k) => ({ n: String(k + 1), text: `Point ${k + 1} as counsel ${how} it.`, title: 'T',
      workstream: 'Legal', join: id }));
    await a.store.dispatch(ImportIssuesList, { dealId, doc: 'doc_v1', list: LIST, points: joining('first wrote') });
    await a.store.dispatch(ImportIssuesList, { dealId, doc: 'doc_v2', list: LIST, points: joining('revised') });
    await syncAll(a, b);
    for (const p of [a, b]) {
      const rows = listsOf(p.store.get(), dealId);
      expect(rows.map((l) => [l.made.length, l.raised, l.twin])).toEqual([[0, 5, true], [0, 5, true]]);
      // both within 9:00 AM on Nov 14 by this test's clock: to the second, and apart
      expect(rows.every((l) => /^Nov 14, (2026, )?9:00:\d\d AM$/.test(l.when))).toBe(true);
      expect(rows[0].when).not.toBe(rows[1].when);
    }
  });
});

it('enumerates questions and findings once for all removable lists', async () => {
  const { a, dealId } = await twoPcs();
  for (const doc of ['original', 'revision', 'next']) {
    expectOk(await a.store.dispatch(ImportIssuesList, {
      dealId, doc, list: LIST, points: [{ n: '1', text: `Point from ${doc}`, title: doc, workstream: 'Legal' }],
    }));
  }
  const state = a.store.get();
  const point = Object.values(state.findings)[0];
  const findings = {
    ...state.findings,
    ...Object.fromEntries(Array.from({ length: 2000 }, (_, index) => {
      const id = `other-${index}`;
      return [id, { ...point, id, onLists: [] }];
    })),
  };
  const questions = Object.fromEntries(Array.from({ length: 2000 }, (_, index) => [
    `question-${index}`, { linkedFinding: `other-${index}` },
  ])) as typeof state.questions;
  const scans = { questions: 0, findings: 0 };
  const counted = <T extends object>(records: T, kind: keyof typeof scans) => new Proxy(records, {
    ownKeys(target) {
      scans[kind]++;
      return Reflect.ownKeys(target);
    },
  });
  const clockReads = vi.spyOn(Date.prototype, 'toLocaleString');
  let lists: ReturnType<typeof listsOf>;
  let dateFormats: number;
  try {
    lists = listsOf({
      ...state, findings: counted(findings, 'findings'), questions: counted(questions, 'questions'),
    }, dealId);
    dateFormats = clockReads.mock.calls.length;
  } finally {
    clockReads.mockRestore();
  }
  expect(lists).toHaveLength(3);
  expect(scans).toEqual({ questions: 1, findings: 1 });
  expect(dateFormats).toBe(6);
  for (const entry of lists) {
    expect(entry).toMatchObject(removable({ ...state, findings, questions }, dealId, entry.doc));
  }
});
