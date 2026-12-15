// @vitest-environment node
import { expectOk } from '../expectOk';
import { describe, it, expect } from 'vitest';
import {
  EditFinding,
  SetFindingStatus,
  DeleteFinding
} from '../../src/app/commands/findings';
import { ImportIssuesList, RemoveIssuesList } from '../../src/app/commands/issuesList';
import { deletedIssuesLists as listsOf } from '../../src/app/deletedView';
import type { Finding } from '../../src/domain/model';
import { Undo } from '../../src/app/commands/undo';
import { syncAll } from './pcs';
import { PC, LIST, twoPcs, pc, findingsOf, DOC, points } from './issuesListTwoPcsKit';

// a revised list counsel sends under the same file name is its own list. A list is known by its file's id, which every
// PC makes from the file's bytes, so all PCs agree on it, and removing one list never takes the other's findings or
// marks.
describe('two issues lists saved under the same file name, on three PCs, at 2,000 points', () => {
  const N = 2000, JOINED = 500;
  const FIRST = 'doc_first14', REVISED = 'doc_revised16';
  const first = () => Array.from({ length: N },
    (_, k) => ({ n: String(k + 1), text: `Point ${k + 1} as counsel first wrote it.`, title: `First ${k + 1}`,
    workstream: 'Legal' }));
  // the revised list: its first 500 points repeat the first list's (the model joins them to those findings), the rest
  // are new
  const revised = (findings: Finding[]) => {
    const byText = new Map(findings.map((finding) => [finding.body[0], finding.id]));
    return Array.from({ length: N }, (_, index) => {
      const number = index + 1;
      const join = byText.get(`Point ${number} as counsel first wrote it.`);
      if (index < JOINED && !join) throw new Error(`Missing first-list finding ${number}`);
      return {
        n: String(number), text: `Point ${number} as counsel revised it.`, title: `Revised ${number}`,
        workstream: 'Financial', ...(index < JOINED ? { join } : {}),
      };
    });
  };
  const lists = (p: PC, dealId: string
    ) => listsOf(p.store.get(), dealId).map(
    (l) => ({ doc: l.doc, list: l.list, made: l.made.length, joined: l.joined.length, kept: l.kept, twin: l.twin
    })).sort((x, y) => x.doc.localeCompare(y.doc));
  // in the order they were brought in, which this test's clocks don't set
  const marksOf = (f: Finding) => (f.onLists ?? []).map((m) => m.doc).sort().join(' ');

  describe('each import is its own list on every PC, and Remove takes back only the one chosen, with one Undo',
    { concurrent: false, shuffle: false }, () => {
    let a: PC;
    let b: PC;
    let c: PC;
    let dealId: string;
    let undoId: string;
    const both = [
      { doc: FIRST, list: LIST, made: N - JOINED, joined: 0, kept: JOINED, twin: true },
      { doc: REVISED, list: LIST, made: N - JOINED, joined: JOINED, kept: 0, twin: true },
    ];

    it('imports the first list and shares it with both peers', async () => {
      ({ a, b, dealId } = await twoPcs());
      c = pc('PC C', 'Cat');
      await syncAll(a, b, c);
      const result = await a.store.dispatch(ImportIssuesList, { dealId, doc: FIRST, list: LIST, points: first() });
      expectOk(result);
      await syncAll(a, b, c);
    });

    it('imports the revision on both peers before they sync and checks the two lists', async () => {
      // B and C import the revision under the same name before they sync.
      const onB = { dealId, doc: REVISED, list: LIST, points: revised(findingsOf(b, dealId)) };
      expectOk(await b.store.dispatch(ImportIssuesList, onB));
      const onC = { dealId, doc: REVISED, list: LIST, points: revised(findingsOf(c, dealId)) };
      expectOk(await c.store.dispatch(ImportIssuesList, onC));
      await syncAll(a, b, c);
      await syncAll(a, b, c);
      for (const peer of [a, b, c]) {
        expect(findingsOf(peer, dealId)).toHaveLength(2 * N - JOINED);
        expect(Object.keys(peer.store.get().conflicts)).toEqual([]);
        expect(lists(peer, dealId)).toEqual(both);
      }
      // the two lists' point 1 are two marks, one from each list
      const one = findingsOf(a, dealId).find((f) => f.body[0] === 'Point 1 as counsel first wrote it.')!;
      expect(one.title).toBe('First 1');
      expect(one.onLists!.map((m) => [m.doc, m.n])).toEqual([[FIRST, '1'], [REVISED, '1']]);
    });

    it('removes the revision on one PC without altering the first list on any PC', async () => {
      // Removing the revision takes its marks off the first list but leaves that list whole.
      const before = new Map(findingsOf(a, dealId).filter((f) => f.onLists![0].doc === FIRST).map((f) => [f.id, f]));
      const r = await a.store.dispatch(RemoveIssuesList, { dealId, doc: REVISED });
      if (!r.ok) throw new Error(r.error.message);
      undoId = r.value.opId;
      expect(a.store.get().ui.toasts.at(-1)?.text).toBe(`Removed ${(N - JOINED).toLocaleString('en-US')} findings`);
      await syncAll(a, b, c);
      await syncAll(a, b, c);
      for (const p of [a, b, c]) {
        const left = findingsOf(p, dealId);
        expect(left).toHaveLength(N);
        expect(Object.keys(p.store.get().conflicts)).toEqual([]);
        const original = left.every((finding) => {
          const was = before.get(finding.id);
          return was && marksOf(finding) === FIRST && finding.title === was.title && finding.body[0] === was.body[0];
        });
        expect(original).toBe(true);
        expect(Object.values(p.store.get().tombstones).filter((t) => t.dealId === dealId).length).toBe(N - JOINED);
        // Taking off a mark counts as a change since the first import for those 500 findings (#400).
        expect(lists(p, dealId)).toEqual([
          { doc: FIRST, list: LIST, made: N - JOINED, joined: 0, kept: JOINED, twin: false },
        ]);
      }
    });

    it('undoes the removal and restores the revision to all PCs', async () => {
      // its Undo, on A, puts the revised list back as it was, on every PC
      expectOk(await a.store.dispatch(Undo, { opId: undoId }));
      await syncAll(a, b, c);
      await syncAll(a, b, c);
      for (const peer of [a, b, c]) {
        expect(findingsOf(peer, dealId)).toHaveLength(2 * N - JOINED);
        expect(Object.keys(peer.store.get().conflicts)).toEqual([]);
        expect(lists(peer, dealId)).toEqual(both);
      }
    });

    it('removes the first list from a different PC, keeping the joined findings', async () => {
      // The 500 joined findings are on both lists. They stay with both marks.
      const r2 = await b.store.dispatch(RemoveIssuesList, { dealId, doc: FIRST });
      expectOk(r2);
      const removed = (N - JOINED).toLocaleString('en-US');
      expect(b.store.get().ui.toasts.at(-1)?.text)
        .toBe(`Removed ${removed} findings · ${JOINED} findings kept, changed since`);
      await syncAll(a, b, c);
      await syncAll(a, b, c);
      for (const p of [a, b, c]) {
        const left = findingsOf(p, dealId);
        expect(left).toHaveLength(N);
        expect(Object.keys(p.store.get().conflicts)).toEqual([]);
        expect(left.filter((f) => marksOf(f) === `${FIRST} ${REVISED}`).length).toBe(JOINED);
        expect(left.filter((f) => marksOf(f) === REVISED).length).toBe(N - JOINED);
      }
    });
  });

  describe('a person’s edit, close and delete stand after Remove and its Undo',
    { concurrent: false, shuffle: false }, () => {
    let a: PC;
    let b: PC;
    let dealId: string;
    let mine: Finding[];
    let undoId: string;

    it('imports the two 2,000-point lists on separate PCs', async () => {
      ({ a, b, dealId } = await twoPcs());
      await a.store.dispatch(ImportIssuesList, { dealId, doc: FIRST, list: LIST, points: first() });
      await syncAll(a, b);
      const revision = { dealId, doc: REVISED, list: LIST, points: revised(findingsOf(b, dealId)) };
      await b.store.dispatch(ImportIssuesList, revision);
      await syncAll(a, b);
    });

    it('keeps edits on the other list after a removal crosses them', async () => {
      // on A, a person works on the first list's findings; on B, the revised list is removed before the two sync
      mine = findingsOf(a, dealId).filter((f) => f.onLists!.length === 1 && f.onLists![0].doc === FIRST).slice(0, 3);
      await a.store.dispatch(EditFinding, {
        dealId,
        findingId: mine[0].id,
        title: 'aroe rewrote this',
        workstream: 'Legal',
        body: ['aroe typed this detail.'],
      });
      await a.store.dispatch(SetFindingStatus, {
        dealId,
        findingId: mine[1].id,
        status: 'closed',
        note: 'aroe settled it',
      });
      await a.store.dispatch(DeleteFinding, { dealId, findingId: mine[2].id });
      const r = await b.store.dispatch(RemoveIssuesList, { dealId, doc: REVISED });
      if (!r.ok) throw new Error(r.error.message);
      undoId = r.value.opId;
      await syncAll(a, b);
      await syncAll(a, b);
      for (const p of [a, b]) {
        expect(Object.keys(p.store.get().conflicts)).toEqual([]);
        expect(p.store.get().findings[mine[0].id]).toMatchObject({
          title: 'aroe rewrote this',
          body: ['aroe typed this detail.'],
        });
        expect(p.store.get().findings[mine[1].id]).toMatchObject({ status: 'closed', note: 'aroe settled it' });
        expect(p.store.get().findings[mine[2].id]).toBeUndefined();
        expect(p.store.get().tombstones[mine[2].id]).toBeTruthy();
        expect(findingsOf(p, dealId).length).toBe(N - 1);
      }
    });

    it('keeps the same edits after undoing that removal', async () => {
      await b.store.dispatch(Undo, { opId: undoId });
      await syncAll(a, b);
      await syncAll(a, b);
      for (const p of [a, b]) {
        expect(Object.keys(p.store.get().conflicts)).toEqual([]);
        expect(p.store.get().findings[mine[0].id]).toMatchObject({
          title: 'aroe rewrote this',
          body: ['aroe typed this detail.'],
        });
        expect(p.store.get().findings[mine[1].id]).toMatchObject({ status: 'closed', note: 'aroe settled it' });
        expect(p.store.get().findings[mine[2].id]).toBeUndefined();
        expect(findingsOf(p, dealId).length).toBe(2 * N - JOINED - 1);
      }
    });
  });

  it('the same file saved under another name on each PC is one list, with nothing to choose', async () => {
    const { a, b, dealId } = await twoPcs();
    await a.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: 'Issues list (Nov 14).pdf', points: points() });
    await b.store.dispatch(ImportIssuesList,
      { dealId, doc: DOC, list: 'Issues list (Nov 14) (1).pdf', points: points() });
    await syncAll(a, b); await syncAll(a, b);
    for (const p of [a, b]) { expect(findingsOf(p, dealId).length).toBe(40);
    expect(Object.keys(p.store.get().conflicts)).toEqual([]);
    expect(listsOf(p.store.get(), dealId).length).toBe(1); }
  });
});
