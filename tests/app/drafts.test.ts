import { describe, it, expect } from 'vitest';
import { History } from '../../src/app/actions/readAudit';
import { loggedResponse } from '../../src/domain/importExport';
import { Store } from '../../src/app/store';
import { draftRequestKey } from '../../src/app/actions/requestQuestionDraft';
import { memRepo, disk, refuseNext, refuse, quota, toAQuestion, ELSEWHERE, type MemRepo } from '../adapters/memRepo';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { CreateDeal } from '../../src/app/commands/deals';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { CreateQuestion, EditQuestionField, SetResponse, DeleteQuestion } from '../../src/app/commands/questions';
import { RequestDraft, DiscardDraft, AcceptDraft } from '../../src/app/commands/drafts';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { MemoryLocal } from '../adapters/local';
import { isDraftStale } from '../../src/domain/transitions';
import { runDraftAll, eligibleForDraft } from '../../src/app/actions/draftAll';
import type { AiService } from '../../src/ports';
import { ok, fail, resultValue } from '../../src/domain/result';

let t = 0; const clock = { now: () => new Date(Date.UTC(2026, 10, 9, 10, 0, 0, t++)).toISOString() };
let seq = 0; const ids = { next: (p: string) => `${p}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// These tests are about what the app does with a draft, so the draft itself is a fixed stand-in: found, with two sources.
const foundDraft: AiService['draft'] = async (i) => ok({ status: 'found', text: `The documents bear on this: ${i.questionText}`, sources: [{ doc: 'Information memorandum.pdf', loc: 'p. 22', docId: 'doc_im' }, { doc: 'Credit agreement (draft 1).pdf', loc: 'p. 142', docId: 'doc_fa' }] });
function make(ai?: Partial<AiService>, kv = disk()) {
  const opts = { latency: [0, 0] as [number, number] };
  const store = new Store({
    repo: memRepo(clock.now, kv),
    ai: { ...mockAi(opts), draft: foundDraft, ...ai },
    docs: mockDocuments(opts),
    fs: {},
    sheets: csvCodec,
    session: mockSession(opts),
    local: new MemoryLocal(),
    clock,
    ids,
  });
  return { store, kv };
}
async function dealWithQuestion(store: Store, text = 'Please confirm the lock-up test.') {
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Datum', folders: [] });
  const dealId = Object.keys(store.get().deals)[0];
  await store.dispatch(CreateQuestion, { dealId, text });
  const qid = Object.keys(store.get().questions)[0];
  return { dealId, qid };
}
const settle = async (store: Store, qid: string, status: string, tries = 50) => { for (let i = 0; i < tries; i++) { if (store.get().questions[qid]?.draft?.status === status) return; await sleep(10); } };

describe('drafts', () => {
  it('request → pending → found, then accept records response, provenance, responder, date and status in one operation; undo reverses all of it', async () => {
    const { store } = make();
    const { dealId, qid } = await dealWithQuestion(store);
    const r = await store.dispatch(RequestDraft, { dealId, questionId: qid });
    expect(r.ok).toBe(true);
    expect(store.get().questions[qid].draft?.status).toBe('pending');
    await settle(store, qid, 'found');
    const q1 = store.get().questions[qid];
    expect(q1.draft?.status).toBe('found'); expect(q1.draft?.sources.length).toBe(2);
    const a = await store.dispatch(AcceptDraft, { dealId, questionId: qid });
    expect(a.ok).toBe(true);
    const q2 = store.get().questions[qid];
    expect(q2.status).toBe('answered'); expect(q2.response).toBe(q1.draft!.text); expect(q2.provenance?.origin).toBe('ai'); expect(q2.respondedBy).toBe('[firm name]'); expect(q2.responded).toBe('2026-11-09'); expect(q2.draft).toBeUndefined();
    await store.undo((a as any).value.opId);
    const q3 = store.get().questions[qid];
    expect(q3.status).toBe('open'); expect(q3.response).toBe(''); expect(q3.draft?.status).toBe('found'); expect(q3.respondedBy).toBe('');
  });

  it('a draft longer than one Excel cell holds is a failed draft to retry, never cut and never saved', async () => {
    const long = 'The documents bear on this. '.repeat(1_500);   // 42,000 characters
    const { store } = make({ draft: async () => ok({ status: 'found', text: long, sources: [] }) });
    const { dealId, qid } = await dealWithQuestion(store);
    expect((await store.dispatch(RequestDraft, { dealId, questionId: qid })).ok).toBe(true);
    await settle(store, qid, 'failed');
    expect(store.get().questions[qid].draft).toMatchObject({
      status: 'failed', error: expect.stringContaining('longer than one cell'),
    });
    expect(JSON.stringify(store.get().questions[qid])).not.toContain('The documents bear on this.');
  });

  it('a used draft is the person\'s once its words change: the AI origin and its sources go, and Undo brings them back', async () => {
    const { store } = make();
    const { dealId, qid } = await dealWithQuestion(store);
    await store.dispatch(RequestDraft, { dealId, questionId: qid }); await settle(store, qid, 'found');
    await store.dispatch(AcceptDraft, { dealId, questionId: qid });
    const used = store.get().questions[qid];
    // spacing alone is not a change of words
    await store.dispatch(SetResponse, { dealId, questionId: qid, response: used.response + '  ' }, { quiet: true });
    expect(store.get().questions[qid].provenance).toMatchObject({ origin: 'ai' });
    const r = await store.dispatch(SetResponse, { dealId, questionId: qid, response: 'Held by the project company; expires 2041.' }, { quiet: true });
    const mine = store.get().questions[qid];
    expect(mine.provenance).toMatchObject({ origin: 'human', sources: [] }); expect(mine.status).toBe('answered');
    await store.undo((r as any).value.opId);
    const back = store.get().questions[qid];
    expect(back.provenance?.origin).toBe('ai'); expect(back.provenance?.sources.length).toBe(2);
  });

  it('a draft answers the wording it was asked for: editing the question makes it stale and acceptance is refused', async () => {
    const { store } = make();
    const { dealId, qid } = await dealWithQuestion(store);
    await store.dispatch(RequestDraft, { dealId, questionId: qid });
    await settle(store, qid, 'found');
    await store.dispatch(EditQuestionField, { dealId, questionId: qid, field: 'text', value: 'Please confirm the tax indemnity cap.' });
    expect(isDraftStale(store.get().questions[qid])).toBe(true);
    const a = await store.dispatch(AcceptDraft, { dealId, questionId: qid });
    expect(!a.ok && a.error.message).toMatch(/changed since/);
  });

  it.each([false, true])('a discarded request cannot affect its replacement (pending: %s)', async (pending) => {
    type Reply = Awaited<ReturnType<AiService['draft']>>;
    let finishFirst!: (reply: Reply) => void;
    let finishSecond!: (reply: Reply) => void;
    const firstReply = new Promise<Reply>((resolve) => {
      finishFirst = resolve;
    });
    const secondReply = new Promise<Reply>((resolve) => {
      finishSecond = resolve;
    });
    let calls = 0;
    const { store } = make({ draft: () => calls++ === 0 ? firstReply : secondReply });
    const { dealId, qid } = await dealWithQuestion(store);
    const input = { dealId, questionId: qid };
    const options = { idempotencyKey: draftRequestKey(qid) };
    const original = ok({ status: 'found' as const, text: 'FIRST (late)', sources: [] });
    const replacement = ok({ status: 'found' as const, text: 'second', sources: [] });
    try {
      const request = () => store.dispatch(RequestDraft, input, options);
      const first = resultValue(await request());
      let next: ReturnType<typeof request> | undefined;
      const unsubscribe = store.subscribe(({ questions }) => {
        if (!questions[qid].draft && !next) next = request();
      });
      try {
        resultValue(await store.dispatch(DiscardDraft, input));
      } finally {
        unsubscribe();
      }
      if (!next) throw new Error('Discard did not publish the question without its draft');
      const second = resultValue(await next);
      if (!pending) {
        finishSecond(replacement);
        await store.settled(second.opId);
      }
      finishFirst(original);
      await store.settled(first.opId);
      if (pending) {
        expect(store.get().questions[qid].draft).toMatchObject({ opId: second.opId, status: 'pending' });
        expect(await store.dispatch(RequestDraft, input, options)).toMatchObject({
          ok: false, error: { kind: 'rejected', reason: 'busy' },
        });
        finishSecond(replacement);
        await store.settled(second.opId);
      }
      expect(store.get().questions[qid].draft?.text).toBe('second');
      expect(calls).toBe(2);
    } finally {
      finishFirst(original);
      finishSecond(replacement);
      await store.quiesce();
      store.dispose();
    }
  });

  it('a failed AI call becomes a retryable Failed draft, not a stuck one', async () => {
    const ai: Partial<AiService> = { draft: async () => ({ ok: false, error: { kind: 'failed', message: 'model down' } }) };
    const { store } = make(ai);
    const { dealId, qid } = await dealWithQuestion(store);
    await store.dispatch(RequestDraft, { dealId, questionId: qid });
    await settle(store, qid, 'failed');
    expect(store.get().questions[qid].draft).toMatchObject({ status: 'failed', error: 'model down' });
  });

  it('a failed draft keeps the service\'s own cause beside the short message', async () => {
    const failure = { kind: 'failed' as const, message: 'The service did not answer', cause: 'HTTP 429: rate limit' };
    const { store } = make({ draft: async () => ({ ok: false, error: failure }) });
    const { dealId, qid } = await dealWithQuestion(store);
    await store.dispatch(RequestDraft, { dealId, questionId: qid });
    await settle(store, qid, 'failed');
    expect(store.get().questions[qid].draft?.error).toBe('The service did not answer (HTTP 429: rate limit)');
  });

  it('drafts left pending by a crashed session are marked failed when the deal loads', async () => {
    const kv = disk();
    const ai: Partial<AiService> = { draft: () => new Promise(() => {}) }; // never answers
    const { store } = make(ai, kv);
    const { dealId, qid } = await dealWithQuestion(store);
    await store.dispatch(RequestDraft, { dealId, questionId: qid });
    expect(store.get().questions[qid].draft?.status).toBe('pending');
    const { store: s2 } = make(undefined, kv);
    await s2.boot(); await s2.loadDeal(dealId);
    expect(s2.get().questions[qid].draft).toMatchObject({
      status: 'failed', error: expect.stringContaining('ended before'),
    });
  });

  it('using a draft as the response answers the question, with AI provenance and the firm as responder; ' +
    'there is no separate internal close', async () => {
    const { store } = make();
    const { dealId, qid } = await dealWithQuestion(store);
    await store.dispatch(RequestDraft, { dealId, questionId: qid });
    await settle(store, qid, 'found');
    const r = await store.dispatch(AcceptDraft, { dealId, questionId: qid });
    expect(r.ok).toBe(true);
    const q = store.get().questions[qid];
    expect(q.status).toBe('answered'); expect(q.provenance?.origin).toBe('ai'); expect('internal' in (q.provenance ?? {})).toBe(false); expect(q.respondedBy).toBe('[firm name]');
    expect(store.get().ui.toasts.at(-1)!.text).toBe(`Response recorded on Q${q.n}`);
  });

  it('a question with part of a response can be drafted: the draft waits beside the response, ' +
    'and replaces it only when asked; Undo brings the words back', async () => {
    const { store } = make();
    const { dealId, qid } = await dealWithQuestion(store);
    await store.dispatch(SetResponse, { dealId, questionId: qid, response: 'The sponsor confirms' });
    const r = await store.dispatch(RequestDraft, { dealId, questionId: qid });
    expect(r.ok).toBe(true);
    await settle(store, qid, 'found');
    expect(store.get().questions[qid].response).toBe('The sponsor confirms');
    const no = await store.dispatch(AcceptDraft, { dealId, questionId: qid });
    expect(no.ok).toBe(false); expect(store.get().questions[qid].response).toBe('The sponsor confirms');
    const draft = store.get().questions[qid].draft!.text;
    const yes = await store.dispatch(AcceptDraft, { dealId, questionId: qid, replace: true });
    expect(yes.ok).toBe(true);
    const q = store.get().questions[qid];
    expect(q.response).toBe(draft); expect(q.status).toBe('answered'); expect(q.provenance?.origin).toBe('ai'); expect(q.draft).toBeUndefined();
    await store.undo((yes as any).value.opId);
    const back = store.get().questions[qid];
    expect(back.response).toBe('The sponsor confirms'); expect(back.status).toBe('open'); expect(back.draft?.status).toBe('found');
  });

  it('a replace names the response it replaces: one changed since (a coworker\'s, synced in) is left as it is', async () => {
    const { store } = make();
    const { dealId, qid } = await dealWithQuestion(store);
    await store.dispatch(SetResponse, { dealId, questionId: qid, response: 'Mine more' });
    await store.dispatch(RequestDraft, { dealId, questionId: qid });
    await settle(store, qid, 'found');
    await store.dispatch(SetResponse, { dealId, questionId: qid, response: 'Coworker answer' });   // as if synced in after the save
    const r = await store.dispatch(AcceptDraft, { dealId, questionId: qid, replace: true, over: 'Mine more' }, { quiet: true });
    expect(r.ok).toBe(false); if (!r.ok) expect(r.error.message).toBe('Changed elsewhere');
    expect(store.get().questions[qid].response).toBe('Coworker answer'); expect(store.get().questions[qid].draft?.status).toBe('found');
    const yes = await store.dispatch(AcceptDraft, { dealId, questionId: qid, replace: true, over: 'Coworker answer' }, { quiet: true });
    expect(yes.ok).toBe(true); expect(store.get().ui.toasts.at(-1)!.text).toMatch(/replaced/);   // said, with its Undo, though asked quietly
  });

  it('Draft all\'s request is for a question with no response: one saved while it waited is left alone', async () => {
    const { store } = make();
    const { dealId, qid } = await dealWithQuestion(store);
    await store.dispatch(SetResponse, { dealId, questionId: qid, response: 'Typed meanwhile' });
    const r = await store.dispatch(RequestDraft, { dealId, questionId: qid, empty: true }, { quiet: true });
    expect(r.ok).toBe(false); expect(store.get().questions[qid].draft).toBeUndefined();
  });
});

// A draft is never left spinning with nothing running: when the question it was for comes back after the request ended, it
// shows as failed with Retry. A result that cannot be saved yet waits to be saved.
describe('a draft whose request has ended is never left pending', () => {
  /** an AI that answers only when told to, so the cause can be set up while the draft is out */
  const gated = () => { let open!: () => void; const gate = new Promise<void>((r) => { open = r; }); const ai: Partial<AiService> = { draft: async (i) => { await gate; return foundDraft(i); } }; return { ai, open }; };

  // A reply that cannot be saved is not thrown away: it waits, the draft still shown as being written, and is saved once it
  // can be, with no second request to the model.
  it('storage full when the result comes back: the reply waits and is saved once there is room', async () => {
    let asked = 0; const { ai, open } = gated(); const draft = ai.draft!; ai.draft = (i) => { asked++; return draft(i); };
    const { store, kv } = make(ai); Object.assign(store.replyWait, { first: 10, max: 40 });
    const { dealId, qid } = await dealWithQuestion(store);
    const r = await store.dispatch(RequestDraft, { dealId, questionId: qid });
    refuseNext(kv.local); open(); await store.settled((r as any).value.opId);
    expect(store.get().questions[qid].draft?.status).toBe('pending');
    await settle(store, qid, 'found');
    expect(store.get().questions[qid].draft?.status).toBe('found'); expect(asked).toBe(1);
  });

  it('the draft cannot be written when it comes back: the reply waits and is written once it can be', async () => {
    let asked = 0; const { ai, open } = gated(); const draft = ai.draft!; ai.draft = (i) => { asked++; return draft(i); };
    const { store } = make(ai); Object.assign(store.replyWait, { first: 10, max: 40 });
    const { dealId, qid } = await dealWithQuestion(store);
    const repo = store.services.repo as MemRepo;
    const r = await store.dispatch(RequestDraft, { dealId, questionId: qid });
    const back = refuse(repo.shared, toAQuestion, quota);                            // the shared folder takes no question changes just now
    open(); await store.settled((r as any).value.opId);
    expect(store.get().questions[qid].draft?.status).toBe('pending');
    back();
    await settle(store, qid, 'found');
    expect(store.get().questions[qid].draft?.status).toBe('found'); expect(asked).toBe(1);
  });

  it('a change from another PC held back mid-batch stops nothing: every draft of Draft all lands, none is left drafting', async () => {
    const { store } = make({ draft: async (i) => { await sleep(20); return foundDraft(i); } });
    const { dealId } = await dealWithQuestion(store);
    for (const t of ['Provide the capacity agreement.', 'Which ratio was agreed?', 'Confirm the grid date.', 'Send the insurance schedule.', 'Who is the EPC contractor?']) await store.dispatch(CreateQuestion, { dealId, text: t });
    const repo = store.services.repo as MemRepo;
    const run = runDraftAll(store, dealId); await sleep(5);
    repo.peer.hold(dealId, ELSEWHERE); await store.refreshSync();                       // a change from another PC that waits on one that has not arrived
    expect(store.get().sync?.waiting.length).toBe(1);
    await run;
    const qs = Object.values(store.get().questions).filter((q) => q.dealId === dealId);
    expect(qs.map((q) => q.draft?.status)).toEqual(qs.map(() => 'found'));
  });

  it('delete at once, then Undo after the request ended: the question comes back with a failed draft, not the dots', async () => {
    const { ai, open } = gated(); const { store } = make(ai);
    const { dealId, qid } = await dealWithQuestion(store);
    const r = await store.dispatch(RequestDraft, { dealId, questionId: qid });
    const del = await store.dispatch(DeleteQuestion, { dealId, questionId: qid }); expect(del.ok).toBe(true);
    open(); await store.settled((r as any).value.opId);
    await store.undo((del as any).value.opId);
    expect(store.get().questions[qid].draft?.status).toBe('failed');
    expect(store.get().questions[qid].draft?.error).toMatch(/ended before the answer came back/);
    expect(eligibleForDraft(store.get().questions[qid])).toBe(true);
  });

  it('Undo while the request is still running: the draft stays pending and its result lands', async () => {
    const { ai, open } = gated(); const { store } = make(ai);
    const { dealId, qid } = await dealWithQuestion(store);
    const r = await store.dispatch(RequestDraft, { dealId, questionId: qid });
    const del = await store.dispatch(DeleteQuestion, { dealId, questionId: qid });
    await store.undo((del as any).value.opId);
    expect(store.get().questions[qid].draft?.status).toBe('pending');
    open(); await store.settled((r as any).value.opId);
    expect(store.get().questions[qid].draft?.status).toBe('found');
  });
});

describe('the firm name', () => {
  it('comes from the control file, and stamps what we ask and answer (no Firm input in Settings)', async () => {
    const { store } = make(); const { dealId, qid } = await dealWithQuestion(store);
    expect(store.get().questions[qid].askedBy).toBe('[firm name]');
    await store.dispatch(RequestDraft, { dealId, questionId: qid }); await settle(store, qid, 'found');
    expect((await store.dispatch(AcceptDraft, { dealId, questionId: qid })).ok).toBe(true); expect(store.get().questions[qid].respondedBy).toBe('[firm name]');
  });
  it('preferences saved with a firm name from before load without it', async () => {
    const local = new MemoryLocal();
    local.write('prefs', { model: 'careful', firm: 'Old Name' });
    const store = new Store({
      repo: memRepo(clock.now),
      ai: mockAi({ latency: [0, 0] }),
      docs: mockDocuments({ latency: [0, 0] }),
      fs: {},
      sheets: csvCodec,
      session: mockSession({ latency: [0, 0] }),
      local,
      clock,
      ids,
    });
    await store.boot();
    expect(store.get().prefs).toEqual({ model: 'careful', qaSeen: {} });
  });

  it('Draft all counts a draft that failed as failed, not as "without an answer"', async () => {
    const { store } = make({ draft: async () => fail({ kind: 'unreachable', message: 'The AI provider can’t be reached' }) });
    const { dealId } = await dealWithQuestion(store, 'Please confirm the lock-up test.');
    await store.dispatch(CreateQuestion, { dealId, text: 'Provide the operating budget.' });
    const result = await runDraftAll(store, dealId);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.map(({ outcome }) => outcome)).toEqual(['failed', 'failed']);
    expect(Object.values(store.get().questions).map((q) => q.draft?.status)).toEqual(['failed', 'failed']);
  });

  it('Draft all leaves a response written after the batch began in place', async () => {
    const { store } = make(); const { dealId } = await dealWithQuestion(store, 'Please confirm the lock-up test.');
    await store.dispatch(CreateQuestion, { dealId, text: 'Provide the operating budget.' }); await store.dispatch(CreateQuestion, { dealId, text: 'Send the insurance report.' });
    const [, q2, q3] = Object.keys(store.get().questions);
    const run = runDraftAll(store, dealId);
    await store.dispatch(SetResponse, { dealId, questionId: q2, response: 'Sent on Nov 2.' });
    await run;
    const qs = store.get().questions;
    expect(qs[q3].draft?.status).toBe('found');
    expect(qs[q2].response, 'Q2, answered while its draft was out: the response stands').toBe('Sent on Nov 2.');
    // a question answered before its turn in a long batch (four are drafted at a time) is not drafted at all
    const more: string[] = []; for (const t of ['A?', 'B?', 'C?', 'D?', 'E?']) { await store.dispatch(CreateQuestion, { dealId, text: t }); more.push(Object.keys(store.get().questions).at(-1)!); }
    const run2 = runDraftAll(store, dealId);
    await store.dispatch(SetResponse, { dealId, questionId: more[4], response: 'Answered by hand.' });
    await run2;
    expect(store.get().questions[more[4]].draft, 'answered before its turn').toBeUndefined();
  });
});

describe('a check asked for while this PC was out of sync', () => {
  it('starts once the PC is back in sync, as asked, rather than saying it did not start', async () => {
    const asked: { deep?: boolean; only?: string }[] = []; let told = 0;
    const { store } = make({
      checked: async () => ok({ at: null, offerDeep: null, ...(told++ ? {} : { ended: { restart: 'deep' as const } }) }),   // told once, as the backend does
      checkAll: async (i) => {
        asked.push({ deep: i.deep, ...(i.only ? { only: i.only } : {}) });
        const summary = {
          at: '2026-11-15T10:00:00.000Z',
          itemsInRound: 1,
          findingsInRound: 0,
          toReassess: 0,
          newFindings: 0,
          offerDeep: false,
        };
        return ok(summary as any);
      },
    });
    await store.boot(); await store.dispatch(CreateDeal, { name: 'Datum', folders: [] }); const dealId = Object.keys(store.get().deals)[0];
    await store.refreshChecked(dealId); await sleep(10);
    expect(asked).toEqual([{ deep: true }]);
  });
});


it.each([
  { text: 'Old text [^5]. [^absent]', sources: [], expected: 'Old text [^5]. [^absent]' },
  { text: 'Old [^5]. New. [^1]', sources: [
    { doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1', draftCitationPrefixLength: 8 },
  ], expected: 'Old [^5]. New.' },
])('shows draft history as $expected without changing the stored entry', async ({ text, sources, expected }) => {
  const { store } = make({ draft: async () => ok({ status: 'found', text, sources }) });
  const { dealId, qid } = await dealWithQuestion(store);
  await store.dispatch(RequestDraft, { dealId, questionId: qid });
  await settle(store, qid, 'found');
  expect((await store.dispatch(AcceptDraft, { dealId, questionId: qid })).ok).toBe(true);
  const historyInput = History.input.parse({ deal: dealId, kind: 'question', record: qid });
  const history = resultValue(await History.run(store, historyInput));
  expect(history.items.find((entry) => entry.kind === 'response')?.to).toBe(expected);
  const audit = resultValue(await store.loadAudit(qid));
  expect(audit.find((entry) => entry.kind === 'response')?.to).toBe(text);
  expect(loggedResponse(store.get().questions[qid])).toBe(expected);
});

it('stores a spacing-only typed edit of a marked response as typed and keeps its markers, origin and sources (#1215)', async () => {
  const sources = [{ doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1' }];
  const { store } = make({ draft: async () => ok({ status: 'found', text: 'Terms agreed. [^1]', sources }) });
  const { dealId, qid } = await dealWithQuestion(store);
  await store.dispatch(RequestDraft, { dealId, questionId: qid });
  await settle(store, qid, 'found');
  expect((await store.dispatch(AcceptDraft, { dealId, questionId: qid })).ok).toBe(true);
  const same = await store.dispatch(SetResponse, { dealId, questionId: qid, response: 'Terms agreed.' });
  expect(same).toMatchObject({ ok: true, value: { unchanged: true } });
  const edit = await store.dispatch(SetResponse, { dealId, questionId: qid, response: 'Terms  agreed.' });
  expect(edit.ok).toBe(true);
  const after = store.get().questions[qid];
  expect(after.response).toBe('Terms  agreed. [^1]');
  expect(loggedResponse(after)).toBe('Terms  agreed.');
  expect(after.provenance?.sources).toEqual(sources);
});

it('imports its own plain cell unchanged and a spacing-only cell as the file has it (#1215, #288)', async () => {
  const sources = [{ doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1' }];
  const { store } = make({ draft: async () => ok({ status: 'found', text: 'Terms agreed. [^1]', sources }) });
  const { dealId, qid } = await dealWithQuestion(store);
  await store.dispatch(RequestDraft, { dealId, questionId: qid });
  await settle(store, qid, 'found');
  expect((await store.dispatch(AcceptDraft, { dealId, questionId: qid })).ok).toBe(true);
  const stored = store.get().questions[qid];
  const row = (response: string) => [{
    n: stored.n, text: stored.text, askedBy: stored.askedBy, received: '', workstream: '', priority: '',
    response, respondedBy: '', responded: '', status: '',
  } as const];
  const plain = await store.dispatch(ImportQuestions, { dealId, rows: row(loggedResponse(stored)) });
  expect(plain.ok && plain.value.unchanged).toBe(true);
  expect(store.get().questions[qid]).toEqual(stored);
  const spaced = await store.dispatch(ImportQuestions, { dealId, rows: row('Terms  agreed.') });
  expect(spaced.ok).toBe(true);
  const after = store.get().questions[qid];
  expect(after.response).toBe('Terms  agreed. [^1]');
  expect(loggedResponse(after)).toBe('Terms  agreed.');
  expect(after.provenance?.origin).toBe(stored.provenance?.origin);
  expect(after.provenance?.sources).toEqual(sources);
});

it('keeps the literal markers of a historical human response after taking a sourced draft', async () => {
  const sources = [{ doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1' }];
  const { store } = make({ draft: async () => ok({ status: 'found', text: 'Terms agreed. [^1]', sources }) });
  const { dealId, qid } = await dealWithQuestion(store);
  const target = { dealId, questionId: qid };
  const response = 'The seller wrote [^1] and [^absent].';
  expect((await store.dispatch(SetResponse, { ...target, response })).ok).toBe(true);
  expect((await store.dispatch(RequestDraft, target)).ok).toBe(true);
  await settle(store, qid, 'found');
  expect((await store.dispatch(AcceptDraft, { ...target, replace: true })).ok).toBe(true);
  const input = History.input.parse({ deal: dealId, kind: 'question', record: qid });
  const history = resultValue(await History.run(store, input));
  expect(history.items.filter((entry) => entry.kind === 'response').map((entry) => entry.to))
    .toEqual(['Terms agreed.', response]);
});

it.each([
  { text: 'Terms agreed. [^1]', response: 'Terms changed. [^2]', prefix: undefined },
  { text: 'Former answer. Terms agreed. [^1]', response: 'Former [^2] answer. Terms agreed. [^1]', prefix: 13 },
])('refuses a new invalid marker when a sourced draft changes to $response', async ({ text, response, prefix }) => {
  const sources = [{ doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1', draftCitationPrefixLength: prefix }];
  const { store } = make({ draft: async () => ok({ status: 'found', text, sources }) });
  const { dealId, qid } = await dealWithQuestion(store);
  const target = { dealId, questionId: qid };
  await store.dispatch(RequestDraft, target);
  await settle(store, qid, 'found');
  expect((await store.dispatch(AcceptDraft, target)).ok).toBe(true);
  const before = store.get().questions[qid];
  const edit = await store.dispatch(SetResponse, { ...target, response });
  expect(edit).toMatchObject({ ok: false, error: { message: 'Marker [^2] names no source.' } });
  expect(store.get().questions[qid]).toEqual(before);
});
