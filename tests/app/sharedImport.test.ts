// @vitest-environment node
// The same question list imported on two PCs before they have each other's import: one set of questions, not two.
// Two Stores on two LogRepository installs, the change files carried across by hand, at deal scale (2,000 rows).
import { describe, it, expect } from 'vitest';
import { LogRepository, type Folder } from '../../src/backend/logRepository';
import { Store } from '../../src/app/store';
import { derivedId } from '../../src/domain/derivedId';
import { key } from '../../src/domain/checklist';
import { mockAi, mockDocuments } from '../../src/adapters/mocks';
import { MemoryLocal } from '../../src/adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { CreateDeal } from '../../src/app/commands/deals';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import {
  EditQuestionField,
  RenumberQuestion,
  SetResponse,
  DeleteQuestion,
  RestoreQuestion,
} from '../../src/app/commands/questions';
import { Undo } from '../../src/app/commands/undo';
import { dealQuestions } from '../../src/app/state';
import '../ui/keptTextSession';
import { visibleDeletedNotes as deletedOf } from '../../src/app/deletedView';

class Mem implements Folder {
  files = new Map<string, string>();
  list() { return [...this.files.keys()]; }
  size(n: string) { const t = this.files.get(n); return t == null ? -1 : Buffer.byteLength(t); }
  read(n: string) { return this.files.get(n) ?? null; }
  append(n: string, t: string) { this.files.set(n, (this.files.get(n) ?? '') + t); }
  write(n: string, t: string) { this.files.set(n, t); }
}
function carry(...fs: Mem[]) { for (const a of fs) for (const b of fs) if (a !== b) for (const [n, t] of a.files) { const have = b.files.get(n) ?? ''; if (t.length > have.length) b.files.set(n, t); } }
let idn = 0;
function pc(label: string, user: string, startMin = 0) {
  const shared = new Mem(), local = new Mem(); let tick = 0;
  // each PC's own clock, so the two imports are stamped at different times, as they would be
  const now = () => new Date(Date.UTC(2026, 10, 14, 9, startMin, 0, 0) + (tick++) * 1000).toISOString();
  const repo = new LogRepository({ shared, local, label, user: () => user, clock: now, newId: () => label.replace(/\W/g, '').toLowerCase() });
  const opts = { latency: [0, 0] as [number, number] };
  const store = new Store({ repo, ai: mockAi(opts), docs: mockDocuments(opts), fs: { pickFolders: null, pathFor: null, save: async () => ({ ok: true as const, value: 'saved' as const }) }, sheets: csvCodec,
    session: {
      load: async () => ({ ok: true as const, value: {
        user: { name: user, initials: 'XX' }, lastSeen: now(), models: [{ id: 'm', name: 'M' }], defaultModel: 'm',
      } }),
    },
    local: new MemoryLocal(),
    clock: { now }, ids: { next: (p: string) => `${p}_01HPRBFXXXXXXXXXXXT${String(idn++).padStart(7, '0')}` } } as any);
  return { repo, shared, local, store, label };
}
type PC = ReturnType<typeof pc>;
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };
async function syncAll(...ps: PC[]) { carry(...ps.map((p) => p.shared)); for (const p of ps) await p.repo.sync(); await settle(); }
const PARTIES = ['Lender A', 'Lender B', 'Bidder 1', 'Bidder 2'];
const TOPICS = ['revenue by customer', 'EBITDA adjustments', 'change of control clauses', 'pending litigation', 'pension deficit', 'capex plan', 'working capital peg', 'key employee retention'];
/** a deal-scale list: n rows, each its own wording, number and party; every fifth row with a response */
const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ n: i + 1, text: `Please provide ${TOPICS[i % TOPICS.length]} for entity ${Math.floor(i / TOPICS.length) + 1}, item ${i + 1}.`, askedBy: PARTIES[i % PARTIES.length],
  received: '2026-11-02', workstream: i % 2 ? 'Legal' : 'Financial', priority: '' as const, response: i % 5 === 0 ? `See data room folder 3.${i}` : '', respondedBy: i % 5 === 0 ? 'Target' : '', responded: '', status: '' as const }));
async function twoPCs() {
  const A = pc('PC A', 'adoe'), B = pc('Laptop', 'bdoe', 7); await A.store.boot(); await B.store.boot();
  const r = await A.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }); expect(r.ok).toBe(true); await A.store.settled((r as any).value.opId);
  const dealId = Object.values(A.store.get().deals)[0].id;
  await syncAll(A, B); await A.store.loadDeal(dealId, { gaps: false }); await B.store.loadDeal(dealId, { gaps: false });
  return { A, B, dealId };
}
const run = async (p: PC, cmd: any, input: any) => { const r = await p.store.dispatch(cmd, input); expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true); await p.store.settled((r as any).value.opId); return r as any; };
const qs = (p: PC, dealId: string) => dealQuestions(p.store.get(), dealId);
const clashes = (p: PC) => Object.keys(p.store.get().conflicts).length;

describe('the same list imported on two PCs before they sync', () => {
  it('2,000 rows imported on both PCs are 2,000 questions after the files sync, each in one version', async () => {
    const { A, B, dealId } = await twoPCs(); const file = rows(2000);
    await run(A, ImportQuestions, { dealId, rows: file });
    await run(B, ImportQuestions, { dealId, rows: file });
    await syncAll(A, B);
    for (const p of [A, B]) { expect(qs(p, dealId)).toHaveLength(2000); expect(clashes(p)).toBe(0); expect(new Set(qs(p, dealId).map((q) => q.n)).size).toBe(2000); }
  }, 120_000);

  it('coalesces independent imports with 150 variants in each name field', async () => {
    const { A, B, dealId } = await twoPCs();
    const file = rows(2000).map((row, index) => {
      // Both files contain a spelling that stands for each party variant.
      if (index >= 450 && index < 600) return { ...row, askedBy: `MULLER ${index - 450}` };
      if (index >= 450) return row;
      return {
        ...row,
        askedBy: `Muller ${index}`,
        workstream: `Legal ${index}`,
        respondedBy: index >= 300 ? `ヒカリ Capital ${index}` : `Target ${index}`,
        // Isolate the responder field from the author on response provenance.
        response: index >= 300 ? '' : row.response,
      };
    });
    const variants = file.map((row, index) => {
      if (index < 150) return { ...row, askedBy: row.askedBy.replace('Muller', 'MÜLLER') };
      if (index < 300) return { ...row, workstream: row.workstream.replace('Legal', 'LÉGAL') };
      if (index < 450) return { ...row, respondedBy: row.respondedBy.replace('ヒカリ', 'ひかり') };
      return row;
    });
    await run(A, ImportQuestions, { dealId, rows: file });
    await run(B, ImportQuestions, { dealId, rows: variants });
    await syncAll(A, B);
    for (const peer of [A, B]) {
      expect([qs(peer, dealId).length, clashes(peer)]).toEqual([2000, 0]);
    }
  }, 120_000);

  it('keeps distinct import IDs for inner spaces and a final period', async () => {
    const { A, B, dealId } = await twoPCs();
    const file = rows(2);
    const original = [{ ...file[0], askedBy: 'Lender  A' }, { ...file[1], askedBy: 'Acme.' }];
    const variants = [{ ...file[0], askedBy: 'Lender A' }, { ...file[1], askedBy: 'Acme' }];
    await run(A, ImportQuestions, { dealId, rows: original });
    await run(B, ImportQuestions, { dealId, rows: variants });
    await syncAll(A, B);
    for (const peer of [A, B]) {
      expect(qs(peer, dealId).map((row) => row.askedBy).sort()).toEqual(['Acme', 'Acme.', 'Lender  A', 'Lender A']);
      expect(clashes(peer)).toBe(0);
    }
  });

  it('an edit and a renumbering made on one PC after its import stand, with no second version, when the other PC imports the same list', async () => {
    const { A, B, dealId } = await twoPCs();
    const file = rows(2000);
    file[9] = { ...file[9], n: 9 };
    await run(A, ImportQuestions, { dealId, rows: file });
    const q7 = qs(A, dealId)[6];
    const q9 = qs(A, dealId)[9];
    const q11 = qs(A, dealId)[10];
    // An older import could have left the duplicate file number on both rows.
    expect(await A.repo.transaction({
      writes: [{ kind: 'question', id: q9.id, expectedRev: q9.rev, data: { ...q9, n: 9 } }],
    })).toMatchObject({ ok: true });
    await A.store.retryDeal(dealId);
    await run(A, EditQuestionField, { dealId, questionId: q7.id, field: 'text', value: 'Reworded on A' });
    await run(A, RenumberQuestion, { dealId, questionId: q9.id });
    await run(A, SetResponse, { dealId, questionId: q11.id, response: 'Typed on A' });
    await run(B, ImportQuestions, { dealId, rows: file });
    await syncAll(A, B);
    for (const p of [A, B]) {
      expect(qs(p, dealId)).toHaveLength(2000); expect(clashes(p)).toBe(0);
      expect(p.store.get().questions[q7.id].text).toBe('Reworded on A');
      expect(p.store.get().questions[q9.id].n).toBe(A.store.get().questions[q9.id].n);
      expect(p.store.get().questions[q11.id].response).toBe('Typed on A');
    }
  }, 120_000);

  it('a change made on each PC to its own copy of the same question is two versions for a person to choose between', async () => {
    const { A, B, dealId } = await twoPCs(); const file = rows(200);
    await run(A, ImportQuestions, { dealId, rows: file }); await run(B, ImportQuestions, { dealId, rows: file });
    const id = qs(A, dealId).find((q) => q.n === 3)!.id; expect(B.store.get().questions[id]).toBeDefined();
    await run(A, EditQuestionField, { dealId, questionId: id, field: 'text', value: 'A’s words' });
    await run(B, EditQuestionField, { dealId, questionId: id, field: 'text', value: 'B’s words' });
    await syncAll(A, B);
    for (const p of [A, B]) { expect(qs(p, dealId)).toHaveLength(200); expect(Object.keys(p.store.get().conflicts)).toEqual([id]); }
  }, 60_000);

  it('real duplicates within one list stay separate questions, on one PC and after two PCs import it', async () => {
    const { A, B, dealId } = await twoPCs(); const file = rows(300);
    const dup = { ...file[10] }; const twice = [...file, dup, { ...file[20], n: null }, { ...file[20], n: null }];
    await run(A, ImportQuestions, { dealId, rows: twice });
    expect(qs(A, dealId)).toHaveLength(303);
    await run(B, ImportQuestions, { dealId, rows: twice });
    await syncAll(A, B);
    for (const p of [A, B]) { expect(qs(p, dealId)).toHaveLength(303); expect(clashes(p)).toBe(0); expect(qs(p, dealId).filter((q) => q.text === dup.text)).toHaveLength(2); }
  }, 60_000);

  // #1770: A new question takes the next free number, so two PCs holding different logs number one file differently.
  it('a file numbered differently on the two PCs is one set of questions, each in one version', async () => {
    const { A, B, dealId } = await twoPCs();
    const earlier = rows(150).map((row) => ({ ...row, text: `Earlier log: ${row.text}` }));
    await run(A, ImportQuestions, { dealId, rows: earlier });
    const file = rows(1000);
    await run(A, ImportQuestions, { dealId, rows: file });
    await run(B, ImportQuestions, { dealId, rows: file });
    const onA = qs(A, dealId).find((q) => q.text === file[0].text)!;
    const onB = qs(B, dealId).find((q) => q.text === file[0].text)!;
    expect([onA.id, onA.n, onB.n]).toEqual([onB.id, 151, 1]);
    await run(A, EditQuestionField, { dealId, questionId: onA.id, field: 'text', value: 'Reworded on A' });
    await run(A, SetResponse, { dealId, questionId: qs(A, dealId)[200].id, response: 'Typed on A' });
    await syncAll(A, B);
    for (const p of [A, B]) {
      expect(qs(p, dealId)).toHaveLength(1150); expect(clashes(p)).toBe(0);
      expect(p.store.get().questions[onA.id].text).toBe('Reworded on A');
      expect(p.store.get().questions[qs(A, dealId)[200].id].response).toBe('Typed on A');
      expect(qs(p, dealId).filter((q) => q.text.startsWith('Earlier log:'))).toHaveLength(150);
    }
    expect(new Set(qs(A, dealId).map((q) => q.n)).size).toBe(1150);
    expect(qs(B, dealId).map((q) => q.n).sort()).toEqual(qs(A, dealId).map((q) => q.n).sort());
  }, 120_000);

  it('the same party asking the same words under another number, or another party under the same number, is its own question', async () => {
    const { A, B, dealId } = await twoPCs(); const base = rows(1)[0];
    const file = [base, { ...base, n: 2 }, { ...base, askedBy: 'Lender B' }];
    await run(A, ImportQuestions, { dealId, rows: file }); await run(B, ImportQuestions, { dealId, rows: file });
    await syncAll(A, B);
    for (const p of [A, B]) { expect(qs(p, dealId)).toHaveLength(3); expect(clashes(p)).toBe(0); }
  }, 60_000);

  it('importing a 1,000-row lender file twice on one PC leaves the same 1,000 questions', async () => {
    const { A, dealId } = await twoPCs();
    const file = rows(1000);
    await run(A, ImportQuestions, { dealId, rows: file });
    const before = qs(A, dealId);
    const again = await run(A, ImportQuestions, { dealId, rows: file });
    expect(again.value.unchanged).toBe(true);
    expect(qs(A, dealId)).toEqual(before);
  }, 60_000);

  it('a question deleted on one PC after its import, and brought in again by the other PC unaware, stays deleted and can be restored', async () => {
    const { A, B, dealId } = await twoPCs(); const file = rows(400);
    await run(A, ImportQuestions, { dealId, rows: file });
    const gone = qs(A, dealId).find((q) => q.n === 5)!;
    await run(A, DeleteQuestion, { dealId, questionId: gone.id });
    await run(B, ImportQuestions, { dealId, rows: file });
    await syncAll(A, B);
    for (const p of [A, B]) { expect(qs(p, dealId)).toHaveLength(399); expect(clashes(p)).toBe(0); expect(p.store.get().tombstones[gone.id]).toBeDefined(); }
    await run(B, RestoreQuestion, { dealId, questionId: gone.id });
    await syncAll(A, B);
    for (const p of [A, B]) expect(qs(p, dealId)).toHaveLength(400);
  }, 60_000);

  it('Undo of an import on one PC takes back only its own copies: the other PC’s import of the same list stands, and the undone ones wait in Recently deleted', async () => {
    const { A, B, dealId } = await twoPCs(); const file = rows(400);
    const r = await run(B, ImportQuestions, { dealId, rows: file });
    await run(B, Undo, { opId: r.value.opId });
    expect(qs(B, dealId)).toHaveLength(0); expect(deletedOf(B.store.get(), dealId)).toHaveLength(400);
    await run(A, ImportQuestions, { dealId, rows: file });
    await syncAll(A, B);
    for (const p of [A, B]) { expect(qs(p, dealId)).toHaveLength(400); expect(clashes(p)).toBe(0); expect(deletedOf(p.store.get(), dealId)).toHaveLength(0); }
  }, 60_000);

  it('Undo of an import on both PCs leaves no questions, every one restorable', async () => {
    const { A, B, dealId } = await twoPCs(); const file = rows(300);
    const a = await run(A, ImportQuestions, { dealId, rows: file });
    const b = await run(B, ImportQuestions, { dealId, rows: file });
    await run(A, Undo, { opId: a.value.opId }); await run(B, Undo, { opId: b.value.opId });
    await syncAll(A, B);
    for (const p of [A, B]) { expect(qs(p, dealId)).toHaveLength(0); expect(clashes(p)).toBe(0); expect(deletedOf(p.store.get(), dealId)).toHaveLength(300); }
    const one = deletedOf(A.store.get(), dealId)[0];
    await run(A, RestoreQuestion, { dealId, questionId: one.id }); await syncAll(A, B);
    for (const p of [A, B]) expect(qs(p, dealId)).toHaveLength(1);
  }, 60_000);

  it('the same list saved with other capitals and final periods makes no choices', async () => {
    const { A, B, dealId } = await twoPCs(); const file = rows(500);
    const resaved = file.map((row, index) => ({
      ...row,
      text: index % 2 ? row.text.toUpperCase() : row.text.replace(/\.$/, ''),
      askedBy: index < PARTIES.length || index % 3 ? row.askedBy : row.askedBy.toLowerCase(),
    }));
    await run(A, ImportQuestions, { dealId, rows: file }); await run(B, ImportQuestions, { dealId, rows: resaved });
    await syncAll(A, B);
    for (const p of [A, B]) { expect(qs(p, dealId)).toHaveLength(500); expect(clashes(p)).toBe(0); }
    expect(qs(A, dealId).map((q) => q.text).sort()).toEqual(qs(B, dealId).map((q) => q.text).sort());
  }, 60_000);

  it('two PCs that number the same imported rows differently end with one question each, not a choice per row', async () => {
    const { A, B, dealId } = await twoPCs();
    const lenderA = rows(200).map((r) => ({ ...r, askedBy: 'Lender A' }));
    const lenderB = rows(200).map((r) => ({ ...r, askedBy: 'Lender B', text: `Confirm whether lease ${r.n} at site ${r.n * 7} renews automatically.` }));   // wording unlike Lender A's, so merge never reads it as theirs
    const loose = rows(50).map((r) => ({ ...r, n: null, askedBy: 'Bidder 1', text: `Unnumbered: ${r.text}` }));
    // Only A has Lender A's list, which takes Q1–Q200.
    await run(A, ImportQuestions, { dealId, rows: lenderA });
    await run(A, ImportQuestions, { dealId, rows: lenderB }); await run(B, ImportQuestions, { dealId, rows: lenderB });
    await run(A, ImportQuestions, { dealId, rows: loose }); await run(B, ImportQuestions, { dealId, rows: loose });
    const edited = qs(B, dealId).find((q) => q.text === lenderB[4].text)!;
    await run(B, EditQuestionField, { dealId, questionId: edited.id, field: 'workstream', value: 'Typed on B' });
    await syncAll(A, B);
    for (const p of [A, B]) {
      expect(qs(p, dealId)).toHaveLength(450); expect(clashes(p)).toBe(0);
      // the higher numbers stood, so no unchanged question holds a number twice; the one B edited keeps B's number (5), which
      // Lender A's question 5 also holds: marked "Same number" for a person to renumber, as any shared number is
      const held = qs(p, dealId).filter((q) => q.n === p.store.get().questions[edited.id].n);
      expect(new Set(qs(p, dealId).map((q) => q.n)).size).toBe(449); expect(held.map((q) => q.askedBy).sort()).toEqual(['Lender A', 'Lender B']);
      expect(p.store.get().questions[edited.id].workstream).toBe('Typed on B');
    }
    expect(qs(A, dealId).map((q) => [q.id, q.n]).sort()).toEqual(qs(B, dealId).map((q) => [q.id, q.n]).sort());
  }, 120_000);

  it('Undo of an import on one PC leaves the other PC’s import whole, its typed responses included, at deal scale', async () => {
    const { A, B, dealId } = await twoPCs(); const file = rows(2000);
    await run(A, ImportQuestions, { dealId, rows: file });
    const typed = qs(A, dealId).slice(0, 20);
    for (const q of typed) await run(A, SetResponse, { dealId, questionId: q.id, response: `Typed on A for Q${q.n}` });
    const r = await run(B, ImportQuestions, { dealId, rows: file }); await run(B, Undo, { opId: r.value.opId });
    await syncAll(A, B);
    for (const p of [A, B]) {
      expect([qs(p, dealId).length, clashes(p), deletedOf(p.store.get(), dealId).length]).toEqual([2000, 0, 0]);
      for (const q of typed) expect(p.store.get().questions[q.id].response).toBe(`Typed on A for Q${q.n}`);
    }
  }, 120_000);

  it('after an Undo the other PC’s import outlives, the questions carry no deletion: they can be deleted, and a re-import calls none restored', async () => {
    const { A, B, dealId } = await twoPCs(); const file = rows(50);
    await run(A, ImportQuestions, { dealId, rows: file });
    const r = await run(B, ImportQuestions, { dealId, rows: file }); await run(B, Undo, { opId: r.value.opId });
    await syncAll(A, B);
    for (const p of [A, B]) expect(Object.keys(p.store.get().tombstones)).toHaveLength(0);
    const id = qs(A, dealId)[0].id; await run(A, DeleteQuestion, { dealId, questionId: id }); await run(B, DeleteQuestion, { dealId, questionId: qs(B, dealId)[1].id });
    await syncAll(A, B);
    for (const p of [A, B]) { expect(qs(p, dealId)).toHaveLength(48); expect(deletedOf(p.store.get(), dealId)).toHaveLength(2); expect(clashes(p)).toBe(0); }
    const again = await run(A, ImportQuestions, { dealId, rows: [{ ...file[5], workstream: 'Tax' }] });
    expect(A.store.get().questions[qs(A, dealId).find((q) => q.text === file[5].text)!.id].workstream).toBe('Tax'); expect(again.value).toBeDefined();
  }, 60_000);

  it('a person’s deletion of a copy they typed into stands over the other PC’s import Undo, so what they typed can be restored', async () => {
    const { A, B, dealId } = await twoPCs(); const file = rows(300);
    await run(B, ImportQuestions, { dealId, rows: file });
    const q4 = qs(B, dealId).find((q) => q.n === 4)!;
    await run(B, SetResponse, { dealId, questionId: q4.id, response: 'Typed on B' }); await run(B, DeleteQuestion, { dealId, questionId: q4.id });
    const r = await run(A, ImportQuestions, { dealId, rows: file }); await run(A, Undo, { opId: r.value.opId });
    await syncAll(A, B);
    for (const p of [A, B]) { expect(clashes(p)).toBe(0); expect(deletedOf(p.store.get(), dealId).find((t) => t.id === q4.id)).toBeDefined(); }
    await run(A, RestoreQuestion, { dealId, questionId: q4.id }); await syncAll(A, B);
    for (const p of [A, B]) expect(p.store.get().questions[q4.id].response).toBe('Typed on B');
  }, 60_000);
});

it('builds an ID from the party in lowercase with accents removed, whichever spelling each PC’s file has', async () => {
  const { A, B, dealId } = await twoPCs();
  const spelled = (parties: string[]) => rows(40).map((row, index) => ({ ...row, askedBy: parties[index % 4] }));
  await run(A, ImportQuestions, { dealId, rows: spelled(['Müller Capital', 'Lender A', 'ACME', 'Zoë']) });
  await run(B, ImportQuestions, { dealId, rows: spelled(['MULLER CAPITAL', 'lender a', 'Acme', 'ZOE']) });
  await syncAll(A, B);
  const id = (row: { n: number; text: string }, party: string) => derivedId('q', [dealId, String(row.n), party, key(row.text)]);
  const first = rows(40)[0];
  expect(qs(A, dealId)).toHaveLength(40);
  expect(qs(B, dealId)).toHaveLength(40);
  expect(qs(A, dealId).map((row) => row.id)).toContain(id(first, 'muller capital'));
  expect([clashes(A), clashes(B)]).toEqual([0, 0]);
});

it('never gives two different parties one ID on two PCs (other letters, spaces, a final period)', async () => {
  const { A, B, dealId } = await twoPCs();
  const [row] = rows(1);
  const sets: [string, string][] = [
    ['Йота Банк', 'Иота Банк'],
    ['Lender  A', 'Lender A'],
    ['Lender B.', 'Lender B'],
  ];
  for (const [first, second] of sets) {
    await run(A, ImportQuestions, { dealId, rows: [{ ...row, askedBy: first }] });
    await run(B, ImportQuestions, { dealId, rows: [{ ...row, askedBy: second }] });
  }
  await syncAll(A, B);
  expect(qs(A, dealId)).toHaveLength(sets.length * 2);
  expect([clashes(A), clashes(B)]).toEqual([0, 0]);
});

it('keeps different workstreams on the same imported ID in two versions', async () => {
  const { A, B, dealId } = await twoPCs();
  const [row] = rows(1);
  await run(A, ImportQuestions, { dealId, rows: [{ ...row, workstream: 'Real Estate' }] });
  await run(B, ImportQuestions, { dealId, rows: [{ ...row, workstream: 'Real  Estate' }] });
  await syncAll(A, B);
  expect([clashes(A), clashes(B)]).toEqual([1, 1]);
});

it('coalesces the name on a response imported on two PCs', async () => {
  const { A, B, dealId } = await twoPCs();
  const [row] = rows(1);
  await run(A, ImportQuestions, { dealId, rows: [{ ...row, respondedBy: 'Spónsor' }] });
  await run(B, ImportQuestions, { dealId, rows: [{ ...row, respondedBy: 'SPONSOR' }] });
  await syncAll(A, B);
  expect([clashes(A), clashes(B)]).toEqual([0, 0]);
});
