/**
 * "Update from documents" while a person works on the same finding. The update's call to the model is held open,
 * the person acts, and then the reply lands: nothing they did may be dropped. Run on a deal of realistic size.
 */
import { describe, it, expect } from 'vitest';
import { Store } from '../../src/app/store';
import { memRepo, disk, ELSEWHERE } from '../adapters/memRepo';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import {
  CreateFinding,
  EditFinding,
  SetFindingStatus,
  AttachDocumentToFinding,
} from '../../src/app/commands/findings';
import { LINKED_RESPONSE_CHANGED_DURING_UPDATE } from '../../src/app/commands/findingReassessment';
import { reassess } from '../../src/app/findings';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { readCsv } from '../../src/domain/sheets';
import { prepareImport, suggestMapping } from '../../src/domain/importExport';
import { MemoryLocal } from '../adapters/local';
import { ok } from '../../src/domain/result';
import type { Source } from '../../src/domain/model';
import { dealList } from '../backend/dealList';

let t = 0; const clock = { now: () => new Date(Date.UTC(2026, 10, 16, 10, 0, 0, t++)).toISOString() };
let seq = 0; const ids = { next: (p: string) => `${p}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };

const rowsFrom = (csv: string) => { const t = readCsv(new TextEncoder().encode(csv)); if (!t.ok) throw new Error('csv'); return prepareImport(t.value.rows, suggestMapping(t.value.columns)).rows; };
const EPC: Source = { doc: 'EPC contract.pdf', loc: 'p. 80', docId: 'doc_epc' };
const settle = () => new Promise((r) => setTimeout(r, 0));
const QUESTIONS = 2000, FINDINGS = 120;

/** A deal of 2,000 questions and 120 findings. The finding under test cites the EPC contract and has two questions asked about it. */
async function world(reply: { body: string[]; sources: Source[] }) {
  const opts = { latency: [0, 0] as [number, number] }; const repo = memRepo(clock.now, disk());
  // the update's call is held open until the test lets it answer, as the backend does: new words and the sources they cite
  let answer!: () => void; let asked!: () => void; const calling = new Promise<void>((r) => { asked = r; }); const held = new Promise<void>((r) => { answer = r; });
  const ai = { ...mockAi(opts, repo), reassess: async () => { asked(); await held; return ok(reply); } };
  const store = new Store({
    repo,
    ai,
    docs: mockDocuments(opts),
    fs: {},
    sheets: csvCodec,
    session: mockSession(opts),
    local: new MemoryLocal(),
    clock,
    ids,
  });
  await store.boot(); await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.values(store.get().deals)[0].id; await store.loadDeal(dealId);
  for (let i = 0; i < FINDINGS; i++) await store.dispatch(CreateFinding, { dealId, title: `Finding ${i}`,
    workstream: 'Legal', body: [`Detail of finding ${i}. [^1]`], sources: [EPC], origin: 'chat' }, { quiet: true });
  const findingId = Object.values(store.get().findings).find((f) => f.title === `Finding ${FINDINGS >> 1}`)!.id;
  // the Q&A log comes in as one import; the two questions asked about the finding are added by hand
  const questions = dealList().items.slice(0, QUESTIONS - 2);
  const rows = rowsFrom(['No.,Question', ...questions.map((text, index) => `${index + 1},"${text}"`)].join('\n'));
  expect((await store.dispatch(ImportQuestions, { dealId, rows }, { quiet: true })).ok).toBe(true);
  for (const text of ['What is the liability cap under the EPC contract?', 'Has the cap been amended?']) await store.dispatch(CreateQuestion, { dealId, text, linkedFinding: findingId }, { quiet: true });
  const linked = Object.values(store.get().questions).filter((q) => q.linkedFinding === findingId);
  expect(Object.keys(store.get().questions).length).toBe(QUESTIONS); expect(linked.length).toBe(2);
  // a response on the first of them marks the finding, so the update is offered
  await store.dispatch(SetResponse, { dealId, questionId: linked[0].id, response: 'The cap is 20% of the contract price.' });
  const f = () => store.get().findings[findingId];
  expect(f().updated).toBe(true);
  /** press Update from documents, and return once the model has been asked; `done` settles when the reply has landed (wrapped, so awaiting press does not wait for it) */
  const press = async () => { const done = reassess(store, dealId, findingId); await calling; return { done }; };
  const last = (command: string) => Object.values(store.get().ops).filter((o) => o.command === command).at(-1)!;
  /** another PC marks the finding for a reason of its own, as the backend's check does, and the change syncs here */
  const markElsewhere = async (why: string, markedRound?: string) => {
    const { updatedOn: _was, ...data } = f();
    const marked = { ...data, updated: true, updatedWhy: why, updatedAt: ELSEWHERE.at, markedRound };
    repo.peer.change('finding', findingId, marked, ELSEWHERE);
    await repo.sync();
    await settle();
    await settle();
    expect(f().updatedWhy).toBe(why);
  };
  /** a person attaches a document to the finding */
  const attach = (source: Source) => store.dispatch(AttachDocumentToFinding, {
    dealId, findingId, doc: source.doc, docId: source.docId,
  });
  return { store, repo, dealId, findingId, linked, f, press, answer, last, markElsewhere, attach };
}
const GONE = 'A document it cites is no longer in the data room';
const ARRIVED = 'Covenant notice.pdf arrived';
const AM3 = { doc: 'EPC amendment 3.pdf', loc: 'p. 2', docId: 'doc_am3' };
const AM4 = { doc: 'EPC amendment 4.pdf', loc: 'p. 1', docId: 'doc_am4' };
/** a reply that cites amendment 3 */
const CITES_AM3 = { body: ['Amendment 3 lifts the cap. [^1]'], sources: [AM3] };
const NEW = { body: ['The liability cap is 20% of the contract price. [^1]'], sources: [{ doc: 'EPC contract.pdf',
  loc: 'p. 82', docId: 'doc_epc' }] };
const newBody = [['The liability cap is 20% of the contract price.', { cite: 1, before: ' ' }]];
const originalBody = [[`Detail of finding ${FINDINGS >> 1}.`, { cite: 1, before: ' ' }]];
const revisedAmendment = [['Amendment 3 lifts the cap.', { cite: 1, before: ' ' }]];

describe('Update from documents while a person works on the finding', () => {
  it('keeps the same warning when another check marked the finding while the reply was pending (#326)', async () => {
    const update = await world(NEW);
    await update.markElsewhere(ARRIVED, 'first-check');
    const { done } = await update.press();
    await update.markElsewhere(ARRIVED, 'second-check');
    update.answer();
    await done;
    expect(update.f()).toMatchObject({
      body: newBody, updated: true, updatedWhy: ARRIVED, markedRound: 'second-check',
    });
  }, 120000);

  it('clears an unchanged warning after reading its check, even if a person renamed the finding (#326)', async () => {
    const update = await world(NEW);
    await update.markElsewhere(ARRIVED, 'first-check');
    const { done } = await update.press();
    await update.store.dispatch(EditFinding, {
      dealId: update.dealId, findingId: update.findingId,
      title: 'Liability cap', workstream: 'Legal', body: update.f().body,
    });
    update.answer();
    await done;
    expect(update.f()).toMatchObject({ body: newBody, title: 'Liability cap', updated: false, updatedWhy: '' });
  }, 120000);

  it('keeps a source added while it ran, after the sources the new words cite, and leaves the mark so the next update reads it', async () => {
    const w = await world(NEW); const { done } = await w.press();
    await w.store.dispatch(AttachDocumentToFinding, { dealId: w.dealId, findingId: w.findingId, doc: 'EPC amendment 3.pdf', docId: 'doc_am3' });
    expect(w.f().updatedWhy).toBe('EPC amendment 3.pdf attached');
    w.answer(); await done;
    expect(w.f().body).toEqual(newBody);                                         // the update still lands
    expect(w.f().sources.map((x) => x.doc)).toEqual(['EPC contract.pdf', 'EPC amendment 3.pdf']);
    expect(w.f().sources[0].loc).toBe('p. 82');                                   // [1] in the new words still points at the place the reply cited
    expect(w.f()).toMatchObject({ updated: true, updatedWhy: 'EPC amendment 3.pdf attached' });
    // Undo of the update gives up only the new words: the source and the mark stay
    expect((await w.store.undo(w.last('ApplyReassessment').id)).ok).toBe(true);
    expect(w.f().body).toEqual(originalBody);
    expect(w.f().sources.map((x) => x.doc)).toEqual(['EPC contract.pdf', 'EPC amendment 3.pdf']); expect(w.f().updated).toBe(true);
  }, 120000);

  it('keeps the added source and the mark when the reply cites no sources; a source the reply cites too is listed once', async () => {
    const w = await world({ body: ['Nothing in the documents changes this.'], sources: [] }); const { done } = await w.press();
    await w.store.dispatch(AttachDocumentToFinding, { dealId: w.dealId, findingId: w.findingId, doc: 'EPC amendment 3.pdf', docId: 'doc_am3' });
    w.answer(); await done;
    expect(w.f().sources.map((x) => x.doc)).toEqual(['EPC contract.pdf', 'EPC amendment 3.pdf']);
    expect(w.f()).toMatchObject({ updated: true, updatedWhy: 'EPC amendment 3.pdf attached' });
    // the reply read the added document after all and cites it: it is not listed a second time
    const both = await world({ body: ['Amendment 3 lifts the cap. [^1]'], sources: [{ doc: 'EPC amendment 3.pdf',
      loc: 'p. 2', docId: 'doc_am3' }] });
    const { done: d2 } = await both.press();
    await both.store.dispatch(AttachDocumentToFinding, { dealId: both.dealId, findingId: both.findingId, doc: 'EPC amendment 3.pdf', docId: 'doc_am3' });
    both.answer(); await d2;
    expect(both.f().sources).toEqual([{ doc: 'EPC amendment 3.pdf', loc: 'p. 2', docId: 'doc_am3' }]);
    expect(both.f()).toMatchObject({ updated: false, updatedWhy: '' });           // it has read it, so nothing is left to read
  }, 240000);

  it('leaves the mark when a response arrives, or is reworded, on one of the finding’s questions while it ran', async () => {
    const w = await world(NEW); const { done } = await w.press();
    await w.store.dispatch(SetResponse, { dealId: w.dealId, questionId: w.linked[1].id, response: 'Amendment 3 raises it to 25%.' });   // another question answers
    w.answer(); await done;
    expect(w.f().body).toEqual(newBody);
    expect(w.f().updated).toBe(true); expect(w.f().updatedOn?.questions).toEqual(w.linked.map((q) => q.id));
    // a response that was already named by the mark is reworded: the mark does not change, and still must not be cleared
    const r = await world(NEW); const { done: d2 } = await r.press(); const mark = JSON.stringify([r.f().updatedWhy, r.f().updatedOn]);
    await r.store.dispatch(SetResponse, { dealId: r.dealId, questionId: r.linked[0].id, response: 'The cap is 25% of the contract price.' });
    expect(JSON.stringify([r.f().updatedWhy, r.f().updatedOn])).toBe(mark);
    r.answer(); await d2;
    expect(r.f().body).toEqual(newBody);
    expect(r.f().updated).toBe(true);
  }, 240000);

  it('marks a reply based on a withdrawn response and preserves the withdrawal on Undo', async () => {
    const w = await world(NEW);
    const questionId = w.linked[0].id;
    const previous = w.f();
    const { done } = await w.press();
    const removed = await w.store.dispatch(SetResponse, { dealId: w.dealId, questionId, response: '' });
    expect(removed.ok).toBe(true);
    expect(w.f().updated).toBe(false);
    w.answer();
    await done;
    expect(w.f()).toMatchObject({
      body: newBody,
      sources: NEW.sources,
      updated: true,
      updatedWhy: LINKED_RESPONSE_CHANGED_DURING_UPDATE,
    });
    expect(w.f().updatedOn).toBeUndefined();
    expect((await w.store.undo(w.last('ApplyReassessment').id)).ok).toBe(true);
    expect(w.f()).toMatchObject({ body: previous.body, sources: previous.sources, updated: false, updatedWhy: '' });
    expect(w.store.get().questions[questionId].response).toBe('');
  }, 120000);

  it('marks new wording when the last linked response is withdrawn on another PC while the update runs', async () => {
    const w = await world(NEW);
    const [first, second] = w.linked;
    await w.store.dispatch(SetResponse, {
      dealId: w.dealId, questionId: second.id, response: 'The signed amendment keeps the liability cap at 20%.',
    });
    const { done } = await w.press();
    await w.store.dispatch(SetResponse, { dealId: w.dealId, questionId: first.id, response: '' });
    expect(w.f().updatedOn?.questions).toEqual([second.id]);
    const peerRepo = memRepo(clock.now, { shared: w.repo.shared });
    const peer = new Store({ ...w.store.services, repo: peerRepo, local: new MemoryLocal() });
    await peer.boot();
    await peer.loadDeal(w.dealId);
    const removed = await peer.dispatch(SetResponse, { dealId: w.dealId, questionId: second.id, response: '' });
    expect(removed.ok).toBe(true);
    await w.repo.sync();
    await settle();
    expect(w.store.get().questions[second.id].response).toBe('');
    expect(w.f().updated).toBe(false);
    w.answer();
    await done;
    expect(w.f()).toMatchObject({
      body: newBody,
      updated: true,
      updatedWhy: LINKED_RESPONSE_CHANGED_DURING_UPDATE,
    });
    expect(w.f().updatedOn).toBeUndefined();
  }, 120000);

  it('replaces nothing on a finding closed while it ran, and the Undo on "Finding closed" still works', async () => {
    const w = await world(NEW); const { done } = await w.press();
    await w.store.dispatch(SetFindingStatus, { dealId: w.dealId, findingId: w.findingId, status: 'closed', note: 'Settled with the sponsor' });
    const closed = w.f(); const close = w.last('SetFindingStatus');
    w.answer(); await done;
    expect(w.f()).toEqual(closed);                                                // the closed finding is exactly as the person left it
    expect(w.store.get().ui.toasts.at(-1)!.text).toMatch(/^Not updated: the finding was closed meanwhile$/);
    expect((await w.store.undo(close.id)).ok).toBe(true);
    expect(w.f()).toMatchObject({ status: 'open', note: '', body: originalBody });
  }, 120000);

  it('says so when it replaced nothing because the words were changed while it ran, rather than ending without a word', async () => {
    const w = await world(NEW); const { done } = await w.press();
    await w.store.dispatch(EditFinding, { dealId: w.dealId, findingId: w.findingId, title: w.f().title,
      workstream: 'Legal', body: ['A person’s own words.'] });
    w.answer(); await done;
    expect(w.f().body).toEqual(['A person’s own words.']); expect(w.f().updated).toBe(true);
    expect(w.store.get().ui.toasts.at(-1)!.text).toBe('Not updated: the finding was changed meanwhile');
  }, 120000);

  it('clears the mark when nothing arrived while it ran, whatever else a person changed (title, a new question)',
    async () => {
    const w = await world(NEW); const { done } = await w.press();
    await w.store.dispatch(CreateQuestion, { dealId: w.dealId, text: 'Is amendment 3 signed?', linkedFinding: w.findingId });
    await w.store.dispatch(EditFinding, { dealId: w.dealId, findingId: w.findingId, title: 'Liability cap',
      workstream: 'Legal', body: w.f().body });
    w.answer(); await done;
    expect(w.f()).toMatchObject({ title: 'Liability cap', body: newBody, updated: false, updatedWhy: '' });
    expect(w.f().updatedOn).toBeUndefined(); expect(w.f().sources).toEqual(NEW.sources);
  }, 120000);

  it('keeps a mark set elsewhere while it ran when a document it cites is attached afterwards (#327)', async () => {
    const w = await world(CITES_AM3);
    const { done } = await w.press();
    await w.markElsewhere(GONE);
    await w.attach(AM3);
    expect(w.f()).toMatchObject({ updated: true, updatedWhy: GONE });   // the attach does not hide the other reason
    expect(w.f().sources.map((x) => x.doc)).toEqual(['EPC contract.pdf', AM3.doc]);
    w.answer();
    await done;
    expect(w.f()).toMatchObject({ body: revisedAmendment, updated: true, updatedWhy: GONE });
    // the other way round: attached first, marked elsewhere after
    const r = await world(CITES_AM3);
    const { done: d2 } = await r.press();
    await r.attach(AM3);
    await r.markElsewhere(GONE);
    r.answer();
    await d2;
    expect(r.f()).toMatchObject({ updated: true, updatedWhy: GONE });
  }, 240000);

  it('clears a mark it read when the only news is a document it cites; one it does not cite keeps the mark (#327)',
    async () => {
    // marked elsewhere before the update began, so the update reads the reason; then the cited document is attached
    const w = await world(CITES_AM3);
    await w.markElsewhere(GONE);
    const { done } = await w.press();
    await w.attach(AM3);
    w.answer();
    await done;
    expect(w.f()).toMatchObject({ updated: false, updatedWhy: '' });
    // the same, but the reply does not cite the attached document: it has not read it, so the mark stays
    const r = await world(NEW);
    await r.markElsewhere(GONE);
    const { done: d2 } = await r.press();
    await r.attach(AM3);
    r.answer();
    await d2;
    expect(r.f()).toMatchObject({ updated: true, updatedWhy: GONE });
    expect(r.f().sources.map((x) => x.doc)).toEqual(['EPC contract.pdf', AM3.doc]);
  }, 240000);

  it('names the newer document when a second one is attached while it ran (#327)',
    async () => {
    const w = await world(CITES_AM3);
    const { done } = await w.press();
    await w.attach(AM3);
    await w.attach(AM4);
    expect(w.f().updatedWhy).toBe(`${AM4.doc} attached`);
    w.answer();
    await done;
    expect(w.f()).toMatchObject({ updated: true, updatedWhy: `${AM4.doc} attached` });
  }, 120000);
});
