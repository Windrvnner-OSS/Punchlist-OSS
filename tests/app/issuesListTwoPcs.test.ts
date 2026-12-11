// @vitest-environment node
// An issues list imported on two PCs before either has the other's import, on the real record store: each
// point's finding has the same id on both, so the deal holds it once.
import { chained } from '../../src/domain/errors';
import { describe, it, expect } from 'vitest';
import {
  EditFinding,
  SetFindingStatus,
  DeleteFinding,
  RestoreFinding
} from '../../src/app/commands/findings';
import { ImportIssuesList, RemoveIssuesList } from '../../src/app/commands/issuesList';
import { Undo } from '../../src/app/commands/undo';
import { syncAll } from './pcs';
import { LIST, twoPcs, findingsOf, DOC, points } from './issuesListTwoPcsKit';

/**
 * A 40-point list imported on PC A, removed there, and the removal synced to PC B: `id` is one of its findings in
 * Deleted on both, and `undo` presses Undo on A's removal notice.
 */
async function removedOnA() {
  const { a, b, dealId } = await twoPcs();
  await a.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: LIST, points: points() });
  await syncAll(a, b);
  const removal = await a.store.dispatch(RemoveIssuesList, { dealId, doc: DOC });
  if (!removal.ok) throw chained(removal.error.message, removal.error);
  await syncAll(a, b);
  const id = Object.values(b.store.get().tombstones).find((t) => t.kind === 'finding' && t.dealId === dealId)!.id;
  const undo = () => a.store.dispatch(Undo, { opId: removal.value.opId });
  return { a, b, dealId, id, undo };
}

describe('the same issues list imported on two PCs before they sync', () => {
  it('holds each point once', async () => {
    const { a, b, dealId } = await twoPcs();
    expect((await a.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: LIST, points: points() })).ok).toBe(true);
    expect((await b.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: LIST, points: points() })).ok).toBe(true);
    await syncAll(a, b);
    for (const p of [a, b]) { expect(findingsOf(p, dealId).length).toBe(40); expect(Object.keys(p.store.get().conflicts).length).toBe(0); }
  });
  it('holds each point once when the model titled and placed it differently on each PC; a title a person wrote counts', async () => {
    const { a, b, dealId } = await twoPcs();
    await a.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: LIST, points: points('aroe title', 'Legal') });
    await b.store.dispatch(ImportIssuesList, {
      dealId,
      doc: DOC,
      list: LIST,
      points: points('broe title', 'Financial'),
    });
    const f = findingsOf(b, dealId).find((x) => x.body[0] === 'Point 1 as counsel wrote it.')!;
    await b.store.dispatch(EditFinding, { dealId, findingId: f.id, title: 'Our own title', workstream: 'Legal',
      body: f.body });
    await syncAll(a, b);
    // the other PC's creation is the same creation: the person's title stands, with no choice to make
    for (const p of [a, b]) { expect(findingsOf(p, dealId).length).toBe(40); expect(Object.keys(p.store.get().conflicts)).toEqual([]); expect(p.store.get().findings[f.id].title).toBe('Our own title'); }
    // every PC shows the same one of the two titles the model wrote
    const other = findingsOf(a, dealId).find((x) => x.body[0] === 'Point 2 as counsel wrote it.')!;
    expect(findingsOf(b, dealId).find((x) => x.id === other.id)!.title).toBe(other.title);
  });
  it('the same list imported, taken back and imported again on one PC holds each point once', async () => {
    const { a, dealId } = await twoPcs();
    const r = await a.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: LIST, points: points() });
    expect((await a.store.dispatch(Undo, { opId: (r as { value: { opId: string } }).value.opId })).ok).toBe(true);
    expect(findingsOf(a, dealId).length).toBe(0);
    expect((await a.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: LIST, points: points() })).ok).toBe(true);
    expect(findingsOf(a, dealId).length).toBe(40);
  });
  it('a finding closed on one PC before the sync stays closed on both, with nothing to choose', async () => {
    const { a, b, dealId } = await twoPcs();
    await a.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: LIST, points: points('aroe title') });
    await b.store.dispatch(ImportIssuesList, {
      dealId,
      doc: DOC,
      list: LIST,
      points: points('broe title', 'Financial'),
    });
    const f = findingsOf(a, dealId)[0];
    expect((await a.store.dispatch(SetFindingStatus, {
      dealId, findingId: f.id, status: 'closed', note: 'aroe settled it',
    })).ok).toBe(true);
    const g = findingsOf(b, dealId).find((x) => x.id !== f.id)!;
    await b.store.dispatch(EditFinding, { dealId, findingId: g.id, title: g.title, workstream: g.workstream,
      body: ['broe typed this detail.'] });
    await syncAll(a, b); await syncAll(a, b);
    for (const p of [a, b]) {
      expect(Object.keys(p.store.get().conflicts)).toEqual([]);
      expect(p.store.get().findings[f.id]).toMatchObject({ status: 'closed', note: 'aroe settled it' });
      expect(p.store.get().findings[g.id].body).toEqual(['broe typed this detail.']);
    }
  });
  it('an Undo on one PC before the sync takes back only its own import: the other PC\'s findings stand, and nothing typed is lost', async () => {
    const { a, b, dealId } = await twoPcs();
    const r = await a.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: LIST, points: points() });
    expect((await a.store.dispatch(Undo, { opId: (r as { value: { opId: string } }).value.opId })).ok).toBe(true);
    await b.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: LIST, points: points() });
    const g = findingsOf(b, dealId)[0];
    await b.store.dispatch(EditFinding, { dealId, findingId: g.id, title: g.title, workstream: g.workstream,
      body: ['broe typed this detail.'] });
    await syncAll(a, b); await syncAll(a, b);
    // B's import stands, as it would had the two never met, the one broe changed included, with nothing to choose
    for (const p of [a, b]) {
      expect(findingsOf(p, dealId).length).toBe(40);
      expect(Object.keys(p.store.get().conflicts)).toEqual([]);
      expect(p.store.get().findings[g.id].body).toEqual(['broe typed this detail.']);
    }
  });
  it('a list read in other capitals or without final periods on one PC is still one set of findings, and imported again joins them', async () => {
    const { a, b, dealId } = await twoPcs();
    await a.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: LIST, points: points() });
    await b.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: LIST, points: points().map((p) => ({ ...p, text: p.text.toUpperCase().replace(/\.$/, '') })) });
    await syncAll(a, b); await syncAll(a, b);
    for (const p of [a, b]) { expect(findingsOf(p, dealId).length).toBe(40); expect(Object.keys(p.store.get().conflicts)).toEqual([]); }
    // the same list again, in the first PC's capitals: every point joins, nothing is made twice or marked twice
    await b.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: LIST, points: points() });
    expect(findingsOf(b, dealId).length).toBe(40); expect(findingsOf(b, dealId).every((f) => f.onLists?.length === 1)).toBe(true);
  });
});

describe('an issues list removed on one PC while another changes it', () => {
  it('a finding retitled on the other PC before the sync is in two versions, and the removal\'s Undo still brings back the rest', async () => {
    const { a, b, dealId } = await twoPcs();
    await a.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: LIST, points: points() }); await syncAll(a, b);
    const f = findingsOf(b, dealId)[0];
    await b.store.dispatch(EditFinding, { dealId, findingId: f.id, title: 'broe’s title', workstream: f.workstream,
      body: f.body });
    const r = await a.store.dispatch(RemoveIssuesList, { dealId, doc: DOC }); expect(r.ok).toBe(true);
    await syncAll(a, b);
    expect(a.store.get().conflicts[f.id]).toBeTruthy();
    const u = await a.store.dispatch(Undo, { opId: (r as { value: { opId: string } }).value.opId });
    expect(u.ok).toBe(true); expect(a.store.get().ui.toasts.at(-1)?.text).toBe('Undone · Restored 39 findings · 1 finding in two versions, to choose first');
    await syncAll(a, b);
    for (const p of [a, b]) { expect(findingsOf(p, dealId).length).toBe(40); expect(Object.keys(p.store.get().conflicts)).toEqual([f.id]); }   // the 39, and the one in two versions
  });
  it('both PCs remove it before the sync: either one\'s Undo brings it all back', async () => {
    const { a, b, dealId } = await twoPcs();
    await a.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: LIST, points: points() }); await syncAll(a, b);
    const r = await a.store.dispatch(RemoveIssuesList, { dealId, doc: DOC });
    expect((await b.store.dispatch(RemoveIssuesList, { dealId, doc: DOC })).ok).toBe(true);
    await syncAll(a, b);
    const u = await a.store.dispatch(Undo, { opId: (r as { value: { opId: string } }).value.opId });
    expect(u.ok).toBe(true);
    await syncAll(a, b);
    for (const p of [a, b]) { expect(findingsOf(p, dealId).length).toBe(40); expect(Object.keys(p.store.get().conflicts).length).toBe(0); }
  });
  it('removed and undone, then removed again on both PCs before the sync: the Undo still brings it all back', async () => {
    const { a, b, dealId } = await twoPcs();
    await a.store.dispatch(ImportIssuesList, { dealId, doc: DOC, list: LIST, points: points() }); await syncAll(a, b);
    const first = await a.store.dispatch(RemoveIssuesList, { dealId, doc: DOC });
    expect((await a.store.dispatch(Undo, { opId: (first as { value: { opId: string } }).value.opId })).ok).toBe(true);
    await syncAll(a, b);
    const r = await a.store.dispatch(RemoveIssuesList, { dealId, doc: DOC });
    expect((await b.store.dispatch(RemoveIssuesList, { dealId, doc: DOC })).ok).toBe(true);
    await syncAll(a, b);
    const u = await a.store.dispatch(Undo, { opId: (r as { value: { opId: string } }).value.opId });
    expect(u.ok).toBe(true);
    await syncAll(a, b);
    for (const p of [a, b]) { expect(findingsOf(p, dealId).length).toBe(40); expect(Object.keys(p.store.get().conflicts).length).toBe(0); }
  });
  it('a finding put back and changed on the other PC before the removal\'s Undo reaches it stays as that PC has it, '
    + 'with nothing to choose (#401)', async () => {
    for (const order of ['undo first', 'edit first'] as const) {
      const { a, b, dealId, id, undo } = await removedOnA();
      if (order === 'undo first') expect((await undo()).ok).toBe(true);
      expect((await b.store.dispatch(RestoreFinding, { dealId, findingId: id })).ok).toBe(true);
      const theirs = { title: 'broe’s title', workstream: 'Legal', body: ['What broe found in the side letter.'] };
      expect((await b.store.dispatch(EditFinding, { dealId, findingId: id, ...theirs })).ok).toBe(true);
      if (order === 'edit first') expect((await undo()).ok).toBe(true);
      await syncAll(a, b);
      await syncAll(a, b);
      for (const p of [a, b]) {
        expect(Object.keys(p.store.get().conflicts)).toEqual([]);
        expect(p.store.get().findings[id]).toMatchObject(theirs);
        expect(findingsOf(p, dealId).length).toBe(40);
      }
    }
  });
  it('the removal\'s Undo and a change made since on each PC to a finding put back on the other are still two '
    + 'versions (#401)', async () => {
    const { a, b, dealId, id, undo } = await removedOnA();
    expect((await b.store.dispatch(RestoreFinding, { dealId, findingId: id })).ok).toBe(true);
    const was = b.store.get().findings[id];
    await b.store.dispatch(EditFinding, { dealId, findingId: id, title: 'broe’s title', workstream: was.workstream,
      body: was.body });
    expect((await undo()).ok).toBe(true);
    await a.store.dispatch(EditFinding, { dealId, findingId: id, title: 'aroe’s title', workstream: was.workstream,
      body: was.body });
    await syncAll(a, b);
    for (const p of [a, b]) expect(p.store.get().conflicts[id]).toBeTruthy();   // two people's words: a person chooses
  });
  it('a finding put back and deleted again on the other PC before the removal\'s Undo reaches it stays in Deleted, '
    + 'with nothing to choose (#401)', async () => {
    const { a, b, dealId, id, undo } = await removedOnA();
    expect((await b.store.dispatch(RestoreFinding, { dealId, findingId: id })).ok).toBe(true);
    expect((await b.store.dispatch(DeleteFinding, { dealId, findingId: id })).ok).toBe(true);
    expect((await undo()).ok).toBe(true);
    await syncAll(a, b);
    await syncAll(a, b);
    for (const p of [a, b]) {
      expect(Object.keys(p.store.get().conflicts)).toEqual([]);
      expect(p.store.get().findings[id]).toBeUndefined();
      expect(p.store.get().tombstones[id]).toBeTruthy();
      expect(findingsOf(p, dealId).length).toBe(39);
    }
  });
});
