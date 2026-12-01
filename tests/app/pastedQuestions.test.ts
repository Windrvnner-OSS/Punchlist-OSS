// @vitest-environment node
// Pasted questions added through the chat's tool: the model proposes the texts, code checks each against what the person
// wrote and the app adds them once, as one import. A paste is a couple of hundred questions; the log it lands in holds
// 2,000+ already, as a deal's does.
import { expect, it, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { mockAi, mockDocuments, mockSession } from '../../src/adapters/mocks';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { CreateDeal } from '../../src/app/commands/deals';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { COMMANDS } from '../../src/app/commands/all';
import { registry } from '../../src/app/commands/undo';
import { QuestionAdder, Claims } from '../../src/app/pastedQuestions';
import { dealQuestions } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { dealList } from '../backend/dealList';
import { disk, memRepo } from '../adapters/memRepo';

for (const command of COMMANDS) registry.set(command.name, command);
const at = new Date(2026, 10, 25, 0, 10).toISOString();
const clock = { now: () => at };
let seq = 0;
const ids = { next: (kind: string) => `${kind}_${String(++seq).padStart(26, '0')}` };
const { items } = dealList();
const pasted = items.slice(0, 250);                      // what a person pastes: a couple of hundred
const existing = items.slice(250);                       // what the deal's log already holds
const paste = pasted.join('\n');

async function start() {
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(clock.now, disk());
  const store = new Store({
    repo, ai: mockAi(opts, repo), docs: mockDocuments(opts),
    fs: { pickFolders: null, pathFor: null, save: async () => ({ ok: true, value: 'saved' as const }) },
    sheets: csvCodec, session: mockSession(opts), local: new MemoryLocal(), clock, ids,
  }, COMMANDS);
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Southridge', folders: [] });
  const dealId = Object.keys(store.get().deals)[0];
  await store.dispatch(ImportQuestions, { dealId, mode: 'append', rows: existing.map(row) });
  await store.loadDeal(dealId, { gaps: false });
  return { store, dealId };
}
const row = (text: string, k: number) => ({
  n: k + 1, text, askedBy: 'Counterparty', received: '', workstream: '', priority: '' as const, response: '',
  respondedBy: '', responded: '', status: '' as const,
});
const batches = (texts: string[], size: number) =>
  Array.from({ length: Math.ceil(texts.length / size) }, (_, k) => texts.slice(k * size, (k + 1) * size));

it('takes every one of 250 pasted lines, with nothing of the paste left over', () => {
  const claims = new Claims([paste]);
  for (const text of pasted) expect(claims.claim(text)).toBe(true);
  expect(claims.left()).toBe(0);
});

it('refuses a text the person did not write, however slightly it differs', () => {
  const claims = new Claims([paste]);
  const first = pasted[0];
  expect(claims.claim(pasted[1])).toBe(true);
  expect(claims.claim(first.replace(' has ', '  has '))).toBe(false);          // spacing changed
  expect(claims.claim(first.replace('An ', 'an '))).toBe(false);               // a capital changed
  expect(claims.claim(`${first} `)).toBe(false);                               // a space added
  expect(claims.claim('Please confirm the lock-up ratio.')).toBe(false);       // never said
  expect(claims.claim('')).toBe(false);
  expect(claims.claim('   ')).toBe(false);
  expect(new Claims(["Is the lender's consent needed?"]).claim('Is the lender’s consent needed?')).toBe(false);
  expect(claims.left()).toBeGreaterThan(0);
});

it('counts a repeated question as many times as the person wrote it', () => {
  const claims = new Claims(['Is the PPA in force?\nIs the PPA in force?\nQ3 2027 numbers?']);
  expect(claims.claim('Is the PPA in force?')).toBe(true);
  expect(claims.claim('Is the PPA in force?')).toBe(true);
  expect(claims.claim('Is the PPA in force?')).toBe(false);
  expect(claims.left()).toBe('Q32027numbers?'.length);
});

it('reports what of the paste no added question covers, and ignores messages nothing was taken from', () => {
  const claims = new Claims(['What did you mean by that?', paste]);
  for (const text of pasted.slice(0, 200)) claims.claim(text);
  const rest = pasted.slice(200).join('').replace(/\s/g, '').length;
  expect(claims.left()).toBe(rest);
});

it('adds 250 questions in three batches to a log of 2,150 as one import with one Undo, text unchanged', async () => {
  const { store, dealId } = await start();
  const adder = new QuestionAdder(store, dealId, [paste], 'run-1');
  for (const batch of batches(pasted, 100)) expect(adder.add({ questions: batch })).toMatch(/accepted (100|50)/);
  expect(dealQuestions(store.get(), dealId)).toHaveLength(existing.length);    // nothing is written until the run ends
  const done = await adder.finish();
  expect(done.ok).toBe(true);
  const added = dealQuestions(store.get(), dealId).filter((q) => q.askedBy === '').sort((a, b) => a.n - b.n);
  expect(added.map((q) => q.text)).toEqual(pasted);
  expect(dealQuestions(store.get(), dealId)).toHaveLength(items.length);
  const imports = Object.values(store.get().ops).filter((op) => op.command === 'ImportQuestions');
  expect(imports).toHaveLength(2);                                             // the log's own, and this paste
  expect((await store.undo((done as { value: { opId: string } }).value.opId)).ok).toBe(true);
  expect(dealQuestions(store.get(), dealId)).toHaveLength(existing.length);
});

it('keeps two identical questions of one paste apart, even when split across batches', async () => {
  const { store, dealId } = await start();
  const twice = 'Please provide the executed PPA.';
  const adder = new QuestionAdder(store, dealId, [`${twice}\n${twice}\nAnd the EPC contract.`], 'run-2');
  adder.add({ questions: [twice] });
  adder.add({ questions: [twice, 'And the EPC contract.'] });
  await adder.finish();
  expect(dealQuestions(store.get(), dealId).map((q) => q.text).filter((text) => !existing.includes(text)).sort())
    .toEqual([twice, twice, 'And the EPC contract.'].sort());
});

it('adds nothing a second time when the same paste is added again', async () => {
  const { store, dealId } = await start();
  const first = new QuestionAdder(store, dealId, [paste], 'run-3');
  first.add({ questions: pasted });
  await first.finish();
  const again = new QuestionAdder(store, dealId, [paste], 'run-4');
  again.add({ questions: pasted });
  await again.finish();
  expect(dealQuestions(store.get(), dealId)).toHaveLength(items.length);
});

it('tells the model what was refused and what of the paste is left, never repeating a question', async () => {
  const { store, dealId } = await start();
  const adder = new QuestionAdder(store, dealId, [paste], 'run-5');
  const told = adder.add({ questions: [pasted[0], 'A question nobody wrote', pasted[1]] });
  expect(told).toContain('accepted 2');
  expect(told).toContain('refused 1');
  expect(told).toMatch(/characters of the paste/);
  expect(told).not.toContain(pasted[0]);
  expect(told).not.toContain('A question nobody wrote');
  expect(adder.add('not a list')).toMatch(/list/);
  expect(adder.add({ questions: [pasted[0]] })).toContain('refused 1');         // the paste holds it once
});

it('writes nothing when the person is signed out, and says so', async () => {
  const { store, dealId } = await start();
  vi.spyOn(store, 'readOnly').mockReturnValue('Sign in to make changes');
  const adder = new QuestionAdder(store, dealId, [paste], 'run-6');
  expect(adder.add({ questions: pasted.slice(0, 5) })).toMatch(/Sign in/);
  const done = await adder.finish();
  expect(done.ok).toBe(true);
  expect(dealQuestions(store.get(), dealId)).toHaveLength(existing.length);
});

it('says how many of a batch are already in the log, which it will not add again', async () => {
  const { store, dealId } = await start();
  const again = existing[7];
  const adder = new QuestionAdder(store, dealId, [`${again}\n${paste}`], 'run-7');
  const told = adder.add({ questions: [again, pasted[0], pasted[1]] });
  expect(told).toContain('accepted 3');
  expect(told).toMatch(/1 of them (is|are) already in the log/);
  await adder.finish();
  expect(dealQuestions(store.get(), dealId)).toHaveLength(existing.length + 2);
});

it('says where in the batch the refused entries stood, so the model can send them right', async () => {
  const { store, dealId } = await start();
  const adder = new QuestionAdder(store, dealId, [paste], 'run-8');
  const told = adder.add({ questions: [pasted[0], 'not written', pasted[1], 'nor this'] });
  expect(told).toContain('refused 2 (entries 2, 4)');
});

it('counts the latest message as the paste while nothing has been taken from any', () => {
  const claims = new Claims(['What is open?', paste]);
  expect(claims.claim('A text nobody wrote')).toBe(false);
  expect(claims.left()).toBe(paste.replace(/\s/g, '').length);
});
