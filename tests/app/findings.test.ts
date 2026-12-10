import { describe, it, expect, vi } from 'vitest';
import { Store } from '../../src/app/store';
import { History } from '../../src/app/actions/readAudit';
import { ok, resultValue } from '../../src/domain/result';
import { memRepo, disk } from '../adapters/memRepo';
import { mockAi, mockDocuments, mockSession, mockFirstPass } from '../adapters/mocks';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import { RequestDraft, ApplyDraft, AcceptDraft } from '../../src/app/commands/drafts';
import {
  CreateFinding,
  EditFinding,
  SetFindingStatus,
  ReviewFinding,
  DeleteFinding,
  ApplyReassessment,
} from '../../src/app/commands/findings';
import { findingHistory, reassess } from '../../src/app/findings';
import { plainCited } from '../../src/domain/citedValue';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { MemoryLocal } from '../adapters/local';
import { dealFindings } from '../../src/app/state';

let t = 0; const clock = { now: () => new Date(Date.UTC(2026, 10, 9, 10, 0, 0, t++)).toISOString() };
let seq = 0; const ids = { next: (p: string) => `${p}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function make(kv = disk()) {
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(clock.now, kv);
  const store = new Store({
    repo,
    ai: mockAi(opts, repo),
    docs: mockDocuments(opts),
    fs: {},
    sheets: csvCodec,
    session: mockSession(opts),
    local: new MemoryLocal(),
    clock,
    ids,
  });
  return { store, kv, repo };
}
async function deal(store: Store, name = 'Datum') { await store.boot(); await store.dispatch(CreateDeal, { name, folders: [] }); const id = Object.values(store.get().deals).find((d) => d.name === `Project ${name}`)!.id; await store.loadDeal(id); return id; }

async function findingToReview(store: Store) {
  const dealId = await deal(store);
  await store.dispatch(CreateFinding, {
    dealId, title: 'Distribution test omits the reserve shortfall', workstream: 'Legal',
  });
  return dealFindings(store.get(), dealId)[0];
}

describe('findings', () => {
  it('chat create binds local markers while human create stays literal', async () => {
    const { store } = make();
    const dealId = await deal(store);
    const sources = [{ doc: 'Report.pdf', loc: 'p. 1', docId: 'doc_report' }];
    const body = ['A [^1] [^2]'];
    for (const origin of ['chat', 'human'] as const) {
      const result = await store.dispatch(CreateFinding, {
        dealId, title: origin, workstream: 'Legal', body, sources, origin,
      });
      expect(result.ok).toBe(true);
      const finding = dealFindings(store.get(), dealId).find((record) => record.title === origin);
      expect(finding?.body).toEqual(origin === 'chat' ? [['A', { cite: 1, before: ' ' }, ' [^2]']] : body);
      expect(finding?.sources).toEqual(sources);
    }
  });

  it('a detail a person rewrites is their own words, not cited by every source', async () => {
    const { store } = make(); const dealId = await deal(store);
    const sources = [{ doc: 'Technical advisor report.pdf', loc: 'p. 41', docId: 'doc_ta' }];
    await store.dispatch(CreateFinding, { dealId, title: 'Availability is optimistic', workstream: 'Technical',
      body: ['The advisor assumes 98%. [^1]'], sources, origin: 'chat' });
    const f = dealFindings(store.get(), dealId)[0]; expect(f.ownWords).toBeUndefined();
    await store.dispatch(EditFinding, { dealId, findingId: f.id, title: f.title, workstream: f.workstream,
      body: ['The advisor assumes 98%. I think that is too high.'] });
    expect(store.get().findings[f.id].ownWords).toBe(true);
    await store.dispatch(EditFinding, { dealId, findingId: f.id, title: 'Availability looks high',
      workstream: f.workstream, body: store.get().findings[f.id].body });
    expect(store.get().findings[f.id].ownWords).toBe(true);                    // a change to the title alone keeps it
  });

  it('an update from the documents never replaces words or a review changed while it ran', async () => {
    const { store } = make(); const dealId = await deal(store);
    await store.dispatch(CreateFinding, { dealId, title: 'Lock-up is loose', workstream: 'Legal', body: ['Original detail.'] }); const f0 = dealFindings(store.get(), dealId)[0];
    const from = {
      body: f0.body, reviewed: null, sources: f0.sources, mark: JSON.stringify([false, '', null]), responses: '',
    };
    // B, while A's update runs
    await store.dispatch(EditFinding, { dealId, findingId: f0.id, title: f0.title, workstream: f0.workstream,
      body: ['B rewrote this.'] });
    const ctx = { at: clock.now(), actor: 'adoe', firm: '', opId: 'op_y', ids };
    const r = ApplyReassessment.plan(store.get(), { dealId, findingId: f0.id, requestOpId: 'op_x', from, result: { body: ['The model’s new wording.'], sources: [] } }, ctx as any);
    expect(r.ok).toBe(false); expect((r as any).error.message).toMatch(/^Not updated: the finding was changed meanwhile$/);
    const unchanged = ApplyReassessment.plan(store.get(), { dealId, findingId: f0.id, requestOpId: 'op_x', from: { ...from, body: ['B rewrote this.'] }, result: { body: ['The model’s new wording.'], sources: [] } }, ctx as any);
    expect(unchanged.ok).toBe(true);
  });

  it('a reassessed human finding keeps its citations, also after a person edits the detail (#288)', async () => {
    const { store } = make();
    const dealId = await deal(store);
    await store.dispatch(CreateFinding, {
      dealId, title: 'Rate is high', workstream: 'Legal', body: ['See footnote [^3].'],
    });
    const f0 = dealFindings(store.get(), dealId)[0];
    const from = {
      body: f0.body, reviewed: null, sources: f0.sources, mark: JSON.stringify([false, '', null]), responses: '',
    };
    const source = { doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1' };
    const ctx = { at: clock.now(), actor: 'adoe', firm: '', opId: 'op_z', ids };
    const r = ApplyReassessment.plan(store.get(), { dealId, findingId: f0.id, requestOpId: 'op_x', from,
      result: { body: ['The revised rate is 5%. [^1]'], sources: [source] } }, ctx as any);
    expect(r.ok).toBe(true);
    const reassessed = (r as any).value.upserts.find((u: any) => u.kind === 'finding').record;
    expect(reassessed.origin).toBe('human');
    expect(plainCited(reassessed.body[0])).toBe('The revised rate is 5%.');
    expect(plainCited(f0.body[0])).toBe('See footnote [^3].');
    const state = { ...store.get(), findings: { ...store.get().findings, [reassessed.id]: reassessed } };
    const { title, workstream, body, sources } = reassessed;
    const base = { title, workstream, body, sources };
    const edit = EditFinding.input.safeParse({ dealId, findingId: reassessed.id, ...base,
      body: [['The revised rate is 5.5%.', { cite: 1, before: ' ' }]], base });
    const e = EditFinding.plan(state, edit.data!, { ...ctx, opId: 'op_e' } as any);
    expect(e.ok).toBe(true);
    const edited = (e as any).value.upserts.find((u: any) => u.kind === 'finding').record;
    expect(plainCited(edited.body[0])).toBe('The revised rate is 5.5%.');
    const typed = EditFinding.input.safeParse({ dealId, findingId: reassessed.id, ...base,
      body: ['Human note, see footnote [^2]'], base });
    const t = EditFinding.plan(state, typed.data!, { ...ctx, opId: 'op_t' } as any);
    const own = (t as any).value.upserts.find((u: any) => u.kind === 'finding').record;
    expect(plainCited(own.body[0])).toBe('Human note, see footnote [^2]');
  });

  it('a finding with no workstream, as from an issues list, has its title edited alone (#1062)', async () => {
    const { store } = make(); const dealId = await deal(store);
    await store.dispatch(CreateFinding, { dealId, title: 'Survey not dated', workstream: 'Legal', body: ['Detail.'] });
    const f = dealFindings(store.get(), dealId)[0];
    const state = { ...store.get(), findings: { ...store.get().findings, [f.id]: { ...f, workstream: '' } } };
    const base = { title: f.title, workstream: '', body: f.body };
    const ctx = { at: clock.now(), actor: 'adoe', firm: '', opId: 'op_ws', ids };
    const input = EditFinding.input.safeParse({ dealId, findingId: f.id, ...base, title: 'Survey is not dated', base });
    expect(input.success).toBe(true);
    const r = EditFinding.plan(state, input.data!, ctx as any);
    expect(r.ok).toBe(true);
    expect((r as any).value.upserts[0].record).toMatchObject({ title: 'Survey is not dated', workstream: '' });
  });

  it('saving an edit writes only what this person changed, never undoing a change made elsewhere meanwhile', async () => {
    const { store } = make(); const dealId = await deal(store);
    await store.dispatch(CreateFinding, { dealId, title: 'Lock-up is loose', workstream: 'Legal', body: ['Detail.'] }); const f = dealFindings(store.get(), dealId)[0];
    // what A's edit card opened with
    const base = { title: f.title, workstream: f.workstream, body: f.body };
    // B changes the workstream
    await store.dispatch(EditFinding, { dealId, findingId: f.id, ...base, workstream: 'Financial' });
    const r = await store.dispatch(EditFinding, { dealId, findingId: f.id, ...base, title: 'Lock-up test is loose', base });   // A changes only the title
    expect(r.ok).toBe(true);
    expect(store.get().findings[f.id]).toMatchObject({ title: 'Lock-up test is loose', workstream: 'Financial' });
    // both changed the same field: refused, with the reason, rather than one silently winning
    const clash = { dealId, findingId: f.id, ...base, workstream: 'Tax', base };
    const both = await store.dispatch(EditFinding, clash, { quiet: true });
    expect(both.ok).toBe(false); expect((both as any).error.message).toMatch(/changed elsewhere/i);
  });

  it('a title has one limit for making and editing, and a title already longer can still be edited', async () => {
    const { store } = make(); const dealId = await deal(store);
    const long = 'L'.repeat(301);
    const made = await store.dispatch(CreateFinding, { dealId, title: long, workstream: 'Legal' }, { quiet: true });
    expect(made.ok).toBe(false); expect((made as any).error.fields?.title ?? (made as any).error.message).toMatch(/under 300/);
    // a finding written before the limit (or by the model) with a 400-character title: still editable, but may not grow
    await store.dispatch(CreateFinding, { dealId, title: 'Short for now', workstream: 'Legal' }); const f = dealFindings(store.get(), dealId)[0];
    const s = store.get(); const state = { ...s, findings: { ...s.findings, [f.id]: { ...f, title: 'T'.repeat(400) } } };
    const ctx = { at: clock.now(), actor: 'adoe', firm: '', opId: 'op_x', ids };
    const edit = (title: string) => EditFinding.plan(state, { dealId, findingId: f.id, title, workstream: 'Legal',
      body: [] }, ctx as any);
    expect(edit('T'.repeat(399)).ok).toBe(true); expect(edit('T'.repeat(400) + ' more').ok).toBe(false); expect(edit('T'.repeat(300)).ok).toBe(true);
  });

  it('a person creates a finding with no sources; it has no code, and can be deleted and restored', async () => {
    const { store } = make(); const dealId = await deal(store);
    const r = await store.dispatch(CreateFinding, { dealId, title: 'Step-in period is short', workstream: 'Legal' });
    expect(r.ok).toBe(true);
    const f = dealFindings(store.get(), dealId)[0];
    expect('code' in f).toBe(false); expect(f.origin).toBe('human'); expect(f.raisedBy).toBe('jdoe'); expect(f.sources.length).toBe(0);
    const del = await store.dispatch(DeleteFinding, { dealId, findingId: f.id });
    expect(dealFindings(store.get(), dealId).length).toBe(0);
    expect(store.get().tombstones[f.id].kind).toBe('finding');
    await store.undo((del as any).value.opId);
    expect(dealFindings(store.get(), dealId)[0].id).toBe(f.id);
  });

  it('ids are unique across deals, and deleting a finding in one deal leaves the other alone', async () => {
    const { store } = make(); const a = await deal(store, 'Datum'); await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }); const b = Object.values(store.get().deals).find((d) => d.name === 'Project Proseware')!.id; await store.loadDeal(b);
    await store.dispatch(CreateFinding, { dealId: a, title: 'one', workstream: 'Legal' });
    await store.dispatch(CreateFinding, { dealId: b, title: 'other deal', workstream: 'Legal' });
    const fa = dealFindings(store.get(), a)[0]; const fb = dealFindings(store.get(), b)[0];
    expect(fa.id).not.toBe(fb.id);
    await store.dispatch(DeleteFinding, { dealId: a, findingId: fa.id });
    expect(dealFindings(store.get(), b).length).toBe(1);               // deleting in one deal leaves the other alone
    await store.dispatch(CreateFinding, { dealId: a, title: 'two', workstream: 'Legal' });
    expect(dealFindings(store.get(), a).map((f) => f.title)).toEqual(['two']);
  });

  it('closing with a note is one operation; undo restores status and note together', async () => {
    const { store, repo } = make(); const dealId = await deal(store);
    await store.dispatch(CreateFinding, { dealId, title: 'x', workstream: 'Legal' });
    const f = dealFindings(store.get(), dealId)[0];
    const r = await store.dispatch(SetFindingStatus, { dealId, findingId: f.id, status: 'closed', note: 'Confirmed with counsel' });
    expect(store.get().findings[f.id]).toMatchObject({ status: 'closed', note: 'Confirmed with counsel' });
    await store.undo((r as any).value.opId);
    expect(store.get().findings[f.id]).toMatchObject({ status: 'open', note: '' });
    const au = await repo.audit(f.id);
    expect(au.ok && au.value.map((a) => a.kind)).toEqual(['created', 'status', 'note', 'undone']);
  });

  it('review is set and cleared only by ReviewFinding and records who', async () => {
    const { store } = make(); const dealId = await deal(store);
    await store.dispatch(CreateFinding, { dealId, title: 'x', workstream: 'Legal' });
    const f = dealFindings(store.get(), dealId)[0];
    await store.dispatch(ReviewFinding, { dealId, findingId: f.id, reviewed: true });
    expect(store.get().findings[f.id].reviewed?.by).toBe('jdoe');
    await store.dispatch(ReviewFinding, { dealId, findingId: f.id, reviewed: false });
    expect(store.get().findings[f.id].reviewed).toBeNull();
  });

  it.each(['status', 'review'] as const)('does not write a finding when its %s stays the same', async (field) => {
    const { store, repo } = make();
    const finding = await findingToReview(store);
    const target = { dealId: finding.dealId, findingId: finding.id };
    const result = field === 'status'
      ? await store.dispatch(SetFindingStatus, { ...target, status: 'open' })
      : await store.dispatch(ReviewFinding, { ...target, reviewed: false });

    const saved = await repo.get('finding', finding.id);
    expect(saved.ok && saved.value?.envelope.rev).toBe(finding.rev);
    expect(result).toMatchObject({ ok: true, value: { unchanged: true } });
  });

  it('Undo restores the reviewer and time from the review cleared on this PC (#337)', async () => {
    const { store, repo } = make();
    const finding = await findingToReview(store);
    const reviewed = { by: 'Prior reviewer', at: '2026-11-01T08:00:00.000Z' };
    repo.peer.change('finding', finding.id, { ...finding, reviewed }, { ...reviewed, from: 'PC B' });
    await repo.sync();
    await vi.waitFor(() => expect(store.get().findings[finding.id].reviewed).toEqual(reviewed));

    const target = { dealId: finding.dealId, findingId: finding.id };
    const cleared = await store.dispatch(ReviewFinding, { ...target, reviewed: false });
    if (!cleared.ok) throw new Error(cleared.error.message);
    expect(store.get().findings[finding.id].reviewed).toBeNull();
    const audit = await repo.audit(finding.id);
    expect(audit.ok && audit.value.at(-1)).toMatchObject({
      kind: 'unreviewed', recordId: finding.id, dealId: finding.dealId,
    });
    const undone = await store.undo(cleared.value.opId);
    expect(undone.ok).toBe(true);
    expect(store.get().findings[finding.id].reviewed).toEqual(reviewed);
    const saved = await repo.get('finding', finding.id);
    expect(saved.ok && saved.value?.envelope.data).toMatchObject({ reviewed });
  });

  it('Undo removes a newly given review (#337)', async () => {
    const { store } = make();
    const finding = await findingToReview(store);
    const target = { dealId: finding.dealId, findingId: finding.id };
    const given = await store.dispatch(ReviewFinding, { ...target, reviewed: true });
    if (!given.ok) throw new Error(given.error.message);
    expect(store.get().findings[finding.id].reviewed).not.toBeNull();
    expect((await store.undo(given.value.opId)).ok).toBe(true);
    expect(store.get().findings[finding.id].reviewed).toBeNull();
  });

  it('Undo cannot restore a review or overwrite a finding edited on another PC after clearing it (#337)', async () => {
    const { store, repo } = make();
    const finding = await findingToReview(store);
    const target = { dealId: finding.dealId, findingId: finding.id };
    await store.dispatch(ReviewFinding, { ...target, reviewed: true });
    const cleared = await store.dispatch(ReviewFinding, { ...target, reviewed: false });
    if (!cleared.ok) throw new Error(cleared.error.message);

    const before = store.get().findings[finding.id];
    const title = 'Distribution test was corrected in the revised agreement';
    const editor = { by: 'Other PC user', from: 'PC B', at: clock.now() };
    repo.peer.change('finding', finding.id, { ...before, title }, editor);
    await repo.sync();
    await vi.waitFor(() => expect(store.get().findings[finding.id].title).toBe(title));
    const undone = await store.undo(cleared.value.opId);
    expect(undone.ok ? '' : undone.error.message).toBe(
      `Not undone: “Review” still stands because “${title}” changed since.`,
    );
    expect(store.get().findings[finding.id]).toMatchObject({ title, reviewed: null });
  });

  it('a response on a linked question offers reassessment; reassess replaces the body, clears the mark, keeps the previous assessment in the audit, and can be undone', async () => {
    const { store, repo } = make(); const dealId = await deal(store);
    await store.dispatch(CreateFinding, { dealId, title: 'x', workstream: 'Legal', body: ['Original view.'] });
    const f = dealFindings(store.get(), dealId)[0];
    await store.dispatch(CreateQuestion, { dealId, text: 'Please confirm.', linkedFinding: f.id });
    const q = Object.values(store.get().questions)[0];
    expect(q.linkedFinding).toBe(f.id);
    await store.dispatch(SetResponse, { dealId, questionId: q.id, response: 'Confirmed.' });
    expect(store.get().findings[f.id].updated).toBe(true); expect(store.get().findings[f.id].updatedWhy).toBe(`Response received on Q${q.n}`);
    await reassess(store, dealId, f.id);
    const f2 = store.get().findings[f.id];
    expect(f2.body).toEqual(['Reassessed.']); expect(f2.updated).toBe(false); expect(f2.updatedWhy).toBe('');                 // the reason goes with the mark
    const au = await repo.audit(f.id);
    const re = au.ok ? au.value.find((a) => a.kind === 'reassessed') : null;
    expect(re?.from).toEqual(['Original view.']);
    const op = Object.values(store.get().ops).find((o) => o.command === 'ApplyReassessment')!;
    await store.undo(op.id);
    expect(store.get().findings[f.id].body).toEqual(['Original view.']);
    expect(store.get().findings[f.id].updated).toBe(true);
  });

  it('a draft used in place of a linked question\'s response marks the finding, and Undo takes that mark back off', async () => {
    const { store } = make(); const dealId = await deal(store);
    await store.dispatch(CreateFinding, { dealId, title: 'x', workstream: 'Legal', body: ['Original view.'] });
    const f = dealFindings(store.get(), dealId)[0];
    await store.dispatch(CreateQuestion, { dealId, text: 'Please confirm.', linkedFinding: f.id });
    const q = Object.values(store.get().questions)[0];
    await store.dispatch(SetResponse, { dealId, questionId: q.id, response: 'Confirmed.' });
    await reassess(store, dealId, f.id); expect(store.get().findings[f.id].updated).toBe(false);
    await store.dispatch(RequestDraft, { dealId, questionId: q.id });
    const opId = store.get().questions[q.id].draft!.opId!;
    await store.dispatch(ApplyDraft, { dealId, questionId: q.id, requestOpId: opId, result: { status: 'found', text: 'Confirmed. The documents agree.', sources: [] } });
    const used = await store.dispatch(AcceptDraft, { dealId, questionId: q.id, replace: true });
    expect(used.ok).toBe(true); expect(store.get().findings[f.id].updated).toBe(true);
    await store.undo((used as any).value.opId);
    expect(store.get().questions[q.id].response).toBe('Confirmed.'); expect(store.get().findings[f.id].updated).toBe(false);
  });

  it('an update that replaces the words clears the review given to the old ones, says so, keeps who gave it, and Undo puts both back; an update that changes no word leaves the review', async () => {
    const { store, repo } = make(); const dealId = await deal(store);
    await store.dispatch(CreateFinding, { dealId, title: 'x', workstream: 'Legal', body: ['Original view.'] });
    const f = dealFindings(store.get(), dealId)[0];
    await store.dispatch(ReviewFinding, { dealId, findingId: f.id, reviewed: true });
    const given = store.get().findings[f.id].reviewed!; expect(given.by).toBe('jdoe');
    await reassess(store, dealId, f.id);
    expect(store.get().findings[f.id].body).toEqual(['Reassessed.']); expect(store.get().findings[f.id].reviewed).toBeNull();
    expect(store.get().ui.toasts.at(-1)!.text).toBe('Finding updated · review cleared');
    const au = await repo.audit(f.id); const op = Object.values(store.get().ops).find((o) => o.command === 'ApplyReassessment')!;
    const un = au.ok ? au.value.find((a) => a.kind === 'unreviewed' && a.opId === op.id) : null;
    expect(un?.from).toEqual(given);                                             // the cleared review stays on the record of the update that cleared it
    await store.undo(op.id);
    expect(store.get().findings[f.id].body).toEqual(['Original view.']); expect(store.get().findings[f.id].reviewed).toEqual(given);
    // the same words again: nothing a person read has changed, so the review stands
    await store.dispatch(EditFinding, { dealId, findingId: f.id, title: 'x', workstream: 'Legal',
      body: ['Reassessed.'] });
    await store.dispatch(ReviewFinding, { dealId, findingId: f.id, reviewed: false });
    await store.dispatch(ReviewFinding, { dealId, findingId: f.id, reviewed: true });
    await reassess(store, dealId, f.id);
    expect(store.get().findings[f.id].body).toEqual(['Reassessed.']); expect(store.get().findings[f.id].reviewed?.by).toBe('jdoe');
    expect(store.get().ui.toasts.at(-1)!.text).toBe('Finding updated');
  });

  it('the first pass writes through the repository; the app hears through the change feed and never re-raises a deleted finding', async () => {
    const { store, repo } = make(); const dealId = await deal(store);
    await mockFirstPass(repo, dealId);
    await sleep(20);
    const fs = dealFindings(store.get(), dealId);
    expect(fs.length).toBe(3); expect(fs.every((f) => f.origin === 'ai' && f.sources.length >= 1)).toBe(true);
    await store.dispatch(DeleteFinding, { dealId, findingId: fs[0].id });
    await mockFirstPass(repo, dealId);
    await sleep(20);
    expect(dealFindings(store.get(), dealId).length).toBe(2);
    expect(dealFindings(store.get(), dealId).some((f) => f.title === fs[0].title)).toBe(false);
  });

  it('a deal opened by several callers at once asks for its gaps and unread responses once', async () => {
    const { store } = make(); const dealId = await deal(store);
    let gaps = 0, responses = 0; const g = store.services.ai.gaps; store.services.ai.gaps = (id) => { gaps++; return g(id); };
    const r = store.services.ai.responses; store.services.ai.responses = (id) => { responses++; return r ? r(id) : Promise.resolve({ ok: true, value: undefined }) as any; };
    (store as any).gapsAsked.clear();                                             // as when the deal is opened again in a new session
    await Promise.all([store.loadDeal(dealId), store.loadDeal(dealId), store.loadDeal(dealId)]); await store.loadDeal(dealId); await sleep(20);
    expect([gaps, responses]).toEqual([1, 1]);
  });

  it('the gaps are refreshed when findings change, and no summary is asked for (Overview has none)', async () => {
    const { store, repo } = make(); const dealId = await deal(store);
    let briefs = 0; const brief = store.services.ai.dealBrief; store.services.ai.dealBrief = (id) => { briefs++; return brief(id); };
    let gaps = 0; const g = store.services.ai.gaps; store.services.ai.gaps = (id) => { gaps++; return g(id); };
    await mockFirstPass(repo, dealId);
    await sleep(40);
    const before = gaps; const fs = dealFindings(store.get(), dealId);
    await store.dispatch(SetFindingStatus, { dealId, findingId: fs[0].id, status: 'closed' }); await sleep(40);
    expect(gaps).toBeGreaterThan(before); expect(store.get().gaps[dealId]).toBeDefined(); expect(briefs).toBe(0);
  });
});

it('leaves historical markers literal when the finding is unavailable', () => {
  const history = findingHistory({ audit: { finding: [{
    opId: 'change', recordId: 'finding', dealId: 'deal', at: clock.now(), actor: 'reviewer', kind: 'reassessed',
    from: ['Date unknown. [^absent] Rate agreed. [^1]'], to: ['Date agreed. [^1]'],
  }] }, findings: {} }, 'finding');
  expect(history.previous?.text).toBe('Date unknown. [^absent] Rate agreed. [^1]');
});

it('refuses an explicit out-of-range object but not the same text', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const body = ['See [2], [2019] and $[250]. [^1]'];
  const title = 'Terms';
  const workstream = 'Legal';
  const sources = [{ doc: 'Report.pdf', docId: 'report', loc: 'p. 1' }];
  expect((await store.dispatch(CreateFinding, { dealId, title, workstream, body, sources, origin: 'chat' })).ok)
    .toBe(true);
  const findingId = dealFindings(store.get(), dealId)[0].id;
  const edit = await store.dispatch(EditFinding, {
    dealId, findingId, title, workstream, body: [['New text.', { cite: 3 }]],
  });
  expect(edit).toMatchObject({ ok: false, error: { message: 'A citation does not name a source on this finding' } });
  expect(store.get().findings[findingId].body).toEqual([['See [2], [2019] and $[250].', { cite: 1, before: ' ' }]]);
  const literal = ['New text. [^3]'];
  expect((await store.dispatch(EditFinding, { dealId, findingId, title, workstream, body: literal })).ok).toBe(true);
  expect(store.get().findings[findingId].body).toEqual(literal);
});

it('reassessment replaces the current citation map and keeps old literal history', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const old = 'Earlier clause [^1].';
  const next = 'New clause. [^1]';
  const sources = [{ doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1' }];
  store.services.ai.reassess = async () => ok({ body: [next], sources });
  expect((await store.dispatch(CreateFinding, {
    dealId, title: 'Terms', workstream: 'Legal', origin: 'chat', body: [old],
  })).ok).toBe(true);
  const { id } = dealFindings(store.get(), dealId)[0];
  const update = await reassess(store, dealId, id);
  expect(store.get().findings[id]).toMatchObject({
    body: [['New clause.', { cite: 1, before: ' ' }]], sources,
  });
  const input = History.input.parse({ deal: dealId, kind: 'finding', record: id });
  const history = resultValue(await History.run(store, input));
  expect(history.items.find((entry) => entry.kind === 'reassessed')).toMatchObject({
    from: [old], to: ['New clause.'],
  });
  expect(history.standing?.previous?.text).toBe(old);
  const audit = resultValue(await store.loadAudit(id));
  expect(audit.find((entry) => entry.kind === 'reassessed')).toMatchObject({
    from: [old], to: [['New clause.', { cite: 1, before: ' ' }]],
  });
  expect(update?.ok).toBe(true);
  const written = Object.values(store.get().ops).find((op) => op.command === 'ApplyReassessment');
  expect(written?.inverse).toMatchObject({ input: { snapshot: { body: [old], sources: [] } } });
});

async function citedFinding() {
  const { store } = make();
  const dealId = await deal(store);
  const sources = [{ doc: 'A.pdf', docId: 'a', loc: 'p. 1' }];
  const title = 'Terms';
  const workstream = 'Legal';
  expect((await store.dispatch(CreateFinding, {
    dealId, title, workstream, body: ['A[^1]', 'B'], sources, origin: 'chat',
  })).ok).toBe(true);
  const finding = dealFindings(store.get(), dealId)[0];
  return { store, finding, input: { dealId, findingId: finding.id, title, workstream } };
}

it('plain replacement keeps removed pieces in audit and Undo restores them exactly', async () => {
  const { store, finding, input } = await citedFinding();
  const body = ['B', 'Replacement'];
  const edit = resultValue(await store.dispatch(EditFinding, { ...input, body }));
  expect(finding.body).toEqual([['A', { cite: 1 }], 'B']);
  expect(store.get().findings[finding.id]).toMatchObject({ body, sources: finding.sources });
  const audit = resultValue(await store.loadAudit(finding.id));
  expect(audit.at(-1)).toMatchObject({ kind: 'edited', field: 'body', to: body });
  expect(audit.at(-1)?.from).toEqual(finding.body);
  expect((await store.undo(edit.opId)).ok).toBe(true);
  expect(store.get().findings[finding.id].body).toEqual(finding.body);
});

it('deleting all detail keeps evidence and undo', async () => {
  const { store, finding, input } = await citedFinding();
  const edit = resultValue(await store.dispatch(EditFinding, { ...input, body: [] }));
  expect(store.get().findings[finding.id]).toMatchObject({ body: [], sources: finding.sources });
  const audit = resultValue(await store.loadAudit(finding.id));
  expect(audit.at(-1)).toMatchObject({ field: 'body', from: finding.body, to: [] });
  expect((await store.undo(edit.opId)).ok).toBe(true);
  expect(store.get().findings[finding.id]).toMatchObject({ body: finding.body, sources: finding.sources });
});

it('keeps a typed citation lookalike as a plain string', async () => {
  const { store, finding, input } = await citedFinding();
  const body = ['A [^1]'];
  expect((await store.dispatch(EditFinding, { ...input, body })).ok).toBe(true);
  expect(store.get().findings[finding.id].body).toEqual(body);
});

it('moves an explicit point to another paragraph without duplicating it', async () => {
  const { store, finding, input } = await citedFinding();
  const body = ['A', ['B', { cite: 1 }]];
  expect((await store.dispatch(EditFinding, { ...input, body, base: finding })).ok).toBe(true);
  expect(store.get().findings[finding.id].body).toEqual(body);
});

it('rejects a stale explicit edit when reassessment changes only the sources', async () => {
  const { store, finding, input } = await citedFinding();
  const sources = [{ doc: 'B.pdf', docId: 'b', loc: 'p. 1' }];
  const result = { body: ['A[^1]', 'B'], sources };
  expect((await store.dispatch(ApplyReassessment, { ...input, requestOpId: 'reassess', result })).ok).toBe(true);
  const current = store.get().findings[finding.id];
  expect(current.body).toEqual(finding.body);
  const body = ['A', ['B', { cite: 1 }]];
  expect((await store.dispatch(EditFinding, { ...input, body, base: finding })).ok).toBe(false);
  expect(store.get().findings[finding.id]).toEqual(current);
  expect((await store.dispatch(EditFinding, {
    ...input, title: 'Revised', body: finding.body, base: finding,
  })).ok).toBe(true);
  expect(store.get().findings[finding.id]).toMatchObject({ body: finding.body, sources });
});

it('an appended source preserves observed ordinals but does not authorize new ones', async () => {
  const { store, finding, input } = await citedFinding();
  const ctx = { at: clock.now(), actor: 'reviewer', firm: '', opId: 'edit', ids, commands: new Map() };
  const sources = [...finding.sources, { doc: 'B.pdf', docId: 'b', loc: 'p. 1' }];
  const state = store.get();
  const live = { ...state, findings: { ...state.findings, [finding.id]: { ...finding, sources } } };
  const body = (cite: number) => ['A', ['B', { cite }]];
  const plan = (cite: number, base?: typeof finding) =>
    EditFinding.plan(live, { ...input, body: body(cite), base }, ctx);
  expect(plan(1, finding)).toMatchObject({ ok: true, value: { upserts: [{ record: { sources, body: body(1) } }] } });
  expect(plan(2, finding).ok).toBe(false);
  expect(plan(2).ok).toBe(true);
  const reordered = { ...finding, sources: [...sources].reverse() };
  const longer = { ...finding, sources: [...sources, { doc: 'C.pdf', docId: 'c', loc: 'p. 1' }] };
  expect(plan(1, reordered).ok).toBe(false);
  expect(plan(1, longer).ok).toBe(false);
  const unobserved = { title: finding.title, workstream: finding.workstream, body: finding.body };
  expect(EditFinding.plan(live, { ...input, body: body(1), base: unobserved }, ctx).ok).toBe(false);
  expect(EditFinding.plan(live, { ...input, body: ['Replacement'], base: unobserved }, ctx).ok).toBe(true);
});

it('reassessment does not bind an invalid marker to an unread attachment', async () => {
  const { store, finding, input } = await citedFinding();
  const ctx = { at: clock.now(), actor: 'reviewer', firm: '', opId: 'edit', ids, commands: new Map() };
  const source = { doc: 'B.pdf', docId: 'b', loc: 'p. 1' };
  const state = store.get();
  const sources = [...finding.sources, source];
  const live = { ...state, findings: { ...state.findings, [finding.id]: { ...finding, sources } } };
  const from = { sources: finding.sources, body: finding.body, reviewed: null, responses: '', mark: '' };
  const plan = ApplyReassessment.plan(live, {
    ...input, requestOpId: 'read', from, result: { body: ['Revised [^1] [^2]'], sources: finding.sources },
  }, ctx);
  const body = [['Revised', { cite: 1, before: ' ' }, ' [^2]']];
  expect(plan).toMatchObject({
    ok: true, value: {
      upserts: [{ record: { body, sources } }],
      audit: [{ from: finding.body, to: body }],
      inverse: { input: { snapshot: { sources } } },
    },
  });
});
