import { diligenceQuestions } from '../backend/dealList';
import { expectOk } from '../expectOk';
import { callHosted } from './hostedCatalogCall';
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { composeBackend, type Backend } from '../../src/backend/compose';
import { openMeaningIndex } from '../../src/backend/meaningIndex';
import { MeaningShare } from '../../src/backend/meaningShare';
import { fakeEncoder } from '../backend/meaningIndexKit';
import { StandInService } from '../../src/backend/service';
import { Store } from '../../src/app/store';
import { hostServices } from '../../src/host/runtime';
import { queueConversation } from '../../src/app/conversationIntake';
import { convKey } from '../../src/app/conversations';
import { ListDeals } from '../../src/app/actions/readDeals';
import { MemoryLocal } from '../adapters/local';
import { CreateDeal, DeleteDeal } from '../../src/app/commands/deals';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { fail, ok, resultValue } from '../../src/domain/result';
import { catalogJson } from '../../src/host/catalogPeer';
import { processTimeout } from './hostLifecycleHarness';

const roots: string[] = [];
function tmp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-recovery-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
}, processTimeout);

function backendAt(root: string, user = 'jdoe', shared = 'shared', shareMeaning = false) {
  const sharedPath = path.join(root, shared);
  const localPath = path.join(root, user, 'local');
  const meaning = shareMeaning ? openMeaningIndex({
    localPath, model: 'small', encoder: fakeEncoder(),
    shared: () => new MeaningShare(sharedPath, 'small', '0123456789abcdef', 384),
  }) : undefined;
  const backend = composeBackend({
    sharedPath, localPath, meaning, settleMs: 0,
    workPath: path.join(root, user, 'work'), label: user, user: () => user,
    service: new StandInService(() => '', ''),
  });
  onTestFinished(() => backend.close());
  return { ...backend, testMeaning: meaning };
}

function storeOn(backend: Backend, overrides: Partial<ReturnType<typeof hostServices>> = {}) {
  const store = new Store({ ...hostServices(backend), ...overrides, local: new MemoryLocal() });
  onTestFinished(async () => {
    await store.quiesce();
    store.closing();
    store.dispose();
  });
  return store;
}

it('round-trips kept suggestion facts in the conversation store', async () => {
  const backend = backendAt(tmp());
  const { conversations } = backend;
  const entry = {
    answer: 'answer-1', question: 'question-1', text: 'Is the lease signed?', proposed: true, order: 0,
  } as const;
  expect(await conversations.saveSuggested('deal:d1:c1', entry)).toEqual(ok(undefined));
  expect(await conversations.loadSuggested()).toEqual(ok({ 'deal:d1:c1': [entry] }));
}, processTimeout);

it('preserves the pending save marker after the conversation store refuses a verdict write', async () => {
  const backend = backendAt(tmp());
  const refusal = fail({ kind: 'failed', message: 'The local conversation copy could not be written' });
  const saveSuggested = vi.fn().mockResolvedValue(refusal);
  const verdict = { verdict: 'yes', why: 'It names the signed version.' } as const;
  const addresses = vi.fn().mockResolvedValue(ok(verdict));
  const store = storeOn(backend, {
    ai: { ...backend.ai, addresses }, conversations: { ...backend.conversations, saveSuggested },
  });
  await store.boot();
  resultValue(await store.dispatch(CreateDeal, { name: 'Bridge', folders: [] }));
  const dealId = Object.keys(store.get().deals)[0];
  await store.loadDeal(dealId, { gaps: false });
  const question = 'Which version was signed?';
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: question }));
  const questionId = Object.keys(store.get().questions)[0];
  const conversation = convKey({ kind: 'deal', dealId });
  const answerId = 'answer-1';
  store.setThread(conversation, [{
    id: answerId, role: 'ai', state: 'done', text: 'The June version.', at: '2026-11-01T00:00:00Z',
  }]);
  const result = await callHosted(store, {
    name: 'CheckSuggestion', input: { conversation, answerId, questionId },
  });
  expect(saveSuggested).toHaveBeenCalledExactlyOnceWith(conversation, {
    answer: answerId, question: questionId, text: question, verdict,
  });
  expect(catalogJson(result)).toEqual({ ...refusal, suggestionSavePending: true });
}, processTimeout);

it('reopening the backend keeps the exact multiline question', async () => {
  const root = tmp();
  const backend = backendAt(root);
  const store = storeOn(backend);
  await store.boot();
  expect(store.get().user?.name).toBe('jdoe');
  resultValue(await store.dispatch(CreateDeal, { name: 'Multiline', folders: [] }));
  const dealId = Object.values(store.get().deals)[0].id;
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Line one\nLine two' }));
  await store.quiesce();
  store.closing();
  store.dispose();
  await backend.close();
  const again = backendAt(root);
  const questions = resultValue(await again.repo.list('question', dealId));
  expect(questions.map(({ envelope }) => (envelope.data as { text: string }).text)).toEqual(['Line one\nLine two']);
}, processTimeout);

it('switching the shared folder does not carry over its records or conversations', async () => {
  const root = tmp();
  const at = (folder: string) => backendAt(root, 'jdoe', folder);
  const a = at('team');
  resultValue(await a.repo.transaction({ writes: [{ kind: 'question', id: 'q_secret', data: { dealId: 'd_1', text: 'Project Lucerne' }, expectedRev: null }] }));
  resultValue(await a.conversations.save('d_1', [{ id: 'm1', role: 'me', text: 'Project Lucerne terms?', state: 'done', at: '2026-11-14T00:00:00Z' }]));
  await a.close();
  const b = at('elsewhere');
  expect(resultValue(await b.repo.get('question', 'q_secret'))).toBe(null);
  expect(resultValue(await b.conversations.load())).toEqual({});
  const other = path.join(root, 'elsewhere');
  const leaked = fs.readdirSync(other).filter((name) => fs.readFileSync(path.join(other, name), 'utf8').includes('Lucerne'));
  expect(leaked).toEqual([]);
  await b.close();
  const back = at('team'); // Switching back retains its conversation.
  expect(resultValue(await back.repo.get('question', 'q_secret'))).not.toBe(null);
  expect(Object.keys(resultValue(await back.conversations.load()))).toEqual(['d_1']);
}, processTimeout);

it('refuses chat intake when the conversation save could not reach the backend', async () => {
  const backend = backendAt(tmp());
  const answer = vi.fn(async () => ok({ text: 'Answer', sources: [] }));
  let down = false;
  const { conversations } = backend;
  const store = storeOn(backend, {
    ai: { ...backend.ai, answer },
    conversations: {
      ...conversations,
      save: (...args) => down
        ? Promise.resolve(fail({ kind: 'unreachable', message: 'Conversation store closed' }))
        : conversations.save(...args),
    },
  });
  try {
    await store.boot();
    await store.conversationsRestored();
    down = true;
    const submitted = await queueConversation(
      store, { scope: { kind: 'all' }, text: 'Where is the agreement?' }, false,
    );
    expect(submitted.ok).toBe(false);
    expect(store.get().threads.all).toBeUndefined();
    expect(answer).not.toHaveBeenCalled();
  } finally {
    await store.quiesce();
    store.closing();
    store.dispose();
  }
}, processTimeout);

it('keeps a deal deleted on another PC as a recovered copy, at deal scale', async () => {
  const root = tmp();
  const A = storeOn(backendAt(root, 'office'));
  const B = storeOn(backendAt(root, 'laptop'));
  await A.boot();
  await B.boot();
  expectOk(await A.dispatch(CreateDeal, { name: 'Proseware', folders: [] }));
  const dealId = Object.values(A.get().deals)[0].id;
  await A.loadDeal(dealId, { gaps: false });
  const rows = diligenceQuestions().slice(0, 2_000).map((text, index) => ({
    n: index + 1, text,
    askedBy: 'Lender A', received: '2026-11-02', workstream: 'Financial', priority: '' as const,
    response: '', respondedBy: '', responded: '', status: '' as const,
  }));
  expectOk(await A.dispatch(ImportQuestions, { dealId, rows }, { quiet: true }));
  await B.refreshSync();
  await B.loadDeal(dealId, { gaps: false });
  const q = Object.values(B.get().questions).find((x) => x.dealId === dealId && x.n === 1234)!;
  // Capture what the first PC has seen before another PC changes the deal.
  const seen = resultValue(await A.services.repo.seen!());
  expectOk(await B.dispatch(SetResponse, { dealId, questionId: q.id, response: 'Typed on the laptop' }));
  await A.refreshSync(); // The first PC takes in the queued changes during confirmation.
  expectOk(await A.dispatch(DeleteDeal, { dealId, typedName: 'Project Proseware', seen }));
  await B.refreshSync();
  const recoveries = () => Object.values(B.get().deals).find((deal) => deal.name === 'Project Proseware (recovered)');
  // no event marks the recovered copy: it appears when the other PC's queued changes are applied
  await vi.waitFor(() => expect(recoveries()).toBeDefined(), { timeout: processTimeout, interval: 10 });
  const copy = recoveries()!;
  await B.loadDeal(copy.id, { gaps: false });
  const kept = Object.values(B.get().questions).filter((x) => x.dealId === copy.id);
  expect(kept).toHaveLength(2000);
  expect(kept.find((row) => row.n === 1234)?.response).toBe('Typed on the laptop');
  await A.refreshSync();
  expect(A.get().deals[dealId]).toBeUndefined();
  const officeDeals = resultValue(await ListDeals.run(A, {}));
  const laptopDeals = resultValue(await ListDeals.run(B, {}));
  expect(officeDeals.items.map(({ id }) => id)).not.toContain(copy.id);
  expect(laptopDeals.items.map(({ id }) => id)).toContain(copy.id);
}, processTimeout);

async function deleteWithConfirmation(store: Store, dealId: string) {
  const deleted = resultValue(await callHosted(
    store, { name: 'DeleteDeal', input: { dealId } },
    { kind: 'typeName', name: 'Project Proseware' }, { kind: 'approve' },
  ));
  expect(deleted.kind).toBe('command');
}

function searchFiles(directory: string) {
  return fs.readdirSync(directory).filter((name) => /^(?:words|meaning-pack1)-/.test(name)).sort();
}

function deliver(from: string, to: string, names: string[]) {
  for (const name of names) fs.copyFileSync(path.join(from, name), path.join(to, name));
}

function searchFixtures(directory: string, scope: string) {
  const pack = `meaning-pack1-small-0123456789abcdef-${scope}-${'a'.repeat(64)}-0123abcd`;
  const names = [`${pack}.bin`, `${pack} (1).bin`, `words-offline-${scope}-1 - Copy.jsonl`];
  for (const name of names) fs.writeFileSync(path.join(directory, name), 'synced bytes');
  return names.sort();
}

function dealFolder(room: string) {
  return { path: room, label: 'Data room', files: 0, size: '', indexed: 0, reviewed: 0 };
}

async function indexRoom(backend: Backend, dealId: string, room: string) {
  expectOk(await backend.docs.index(dealId, [dealFolder(room)]));
  await backend.drain();
}

function writeRoom(root: string) {
  const room = path.join(root, 'room');
  fs.mkdirSync(room);
  for (let index = 0; index < 120; index++) {
    fs.writeFileSync(path.join(room, `report-${index}.csv`), `Facility,Outstanding balance\nTerm loan,${index}\n`);
  }
  return room;
}

it.each(['freshen', 'index pass'] as const)('uses delivered words at the start of %s', async (operation) => {
  const root = tmp();
  const office = backendAt(root, 'office');
  const laptop = backendAt(root, 'laptop');
  const store = storeOn(office);
  await store.boot();
  const room = writeRoom(root);
  expectOk(await store.dispatch(CreateDeal, { name: 'Proseware', folders: [dealFolder(room)] }));
  const [dealId] = Object.keys(store.get().deals);
  await storeOn(laptop).boot();
  await indexRoom(office, dealId, room);
  await indexRoom(laptop, dealId, room);

  const shared = path.join(root, 'shared');
  const journal = path.join(shared, `words-${office.installId}-${dealId}-1.jsonl`);
  expect(searchFiles(shared)).toEqual([path.basename(journal)]);
  fs.renameSync(journal, journal + '.offline');
  fs.renameSync(room, room + '-offline');
  expect(resultValue(await laptop.docs.freshen!(dealId))).toBe('same');
  fs.renameSync(room + '-offline', room);
  fs.renameSync(journal + '.offline', journal);

  const stats = vi.spyOn(fs, 'statSync');
  const reads = vi.spyOn(fs, 'createReadStream');
  try {
    if (operation === 'freshen') {
      expect(resultValue(await laptop.docs.freshen!(dealId))).toBe('same');
    } else {
      await indexRoom(laptop, dealId, room);
    }
    const marks = stats.mock.calls.filter(([file, options]) => file === journal && options?.bigint);
    expect(marks).toHaveLength(1);
    expect(reads.mock.calls.filter(([file]) => String(file).startsWith(room + path.sep))).toEqual([]);
  } finally {
    reads.mockRestore();
    stats.mockRestore();
  }
}, processTimeout);

it('uses word coverage delivered during an index pass at the next pass', async () => {
  const root = tmp();
  const office = backendAt(root, 'office');
  const laptop = backendAt(root, 'laptop');
  const store = storeOn(office);
  await store.boot();
  const room = writeRoom(root);
  expectOk(await store.dispatch(CreateDeal, { name: 'Proseware', folders: [dealFolder(room)] }));
  const [dealId] = Object.keys(store.get().deals);
  await storeOn(laptop).boot();
  await indexRoom(office, dealId, room);
  await indexRoom(laptop, dealId, room);

  const shared = path.join(root, 'shared');
  const original = path.join(shared, `words-${office.installId}-${dealId}-1.jsonl`);
  const offline = original + '.offline';
  const delivered = path.join(shared, `words-peer-${dealId}-1.jsonl`);
  const own = path.join(shared, `words-${laptop.installId}-${dealId}-1.jsonl`);
  expect(fs.existsSync(own)).toBe(false);
  fs.renameSync(original, offline);
  fs.renameSync(room, room + '-offline');
  expect(resultValue(await laptop.docs.freshen!(dealId))).toBe('same');
  fs.renameSync(room + '-offline', room);
  const readdir = fs.promises.readdir;
  const listing = vi.spyOn(fs.promises, 'readdir').mockImplementation((directory, options) => {
    if (directory !== room) return readdir(directory, options);
    fs.copyFileSync(offline, delivered);
    // Leave the room unavailable for this pass so it cannot build its own coverage.
    return Promise.resolve([]);
  });
  const stats = vi.spyOn(fs, 'statSync');
  const reads = vi.spyOn(fs, 'createReadStream');
  try {
    await indexRoom(laptop, dealId, room);
    expect(fs.existsSync(delivered)).toBe(true);
    expect(stats.mock.calls.some(([file]) => file === delivered)).toBe(false);
    expect(fs.existsSync(own)).toBe(false);
    listing.mockRestore();
    await indexRoom(laptop, dealId, room);
    expect(reads.mock.calls.filter(([file]) => String(file).startsWith(room + path.sep))).toEqual([]);
    expect(fs.existsSync(own)).toBe(false);
  } finally {
    listing.mockRestore();
    stats.mockRestore();
    reads.mockRestore();
  }
}, processTimeout);

it('sweeps only the confirmed deal’s shared search files and local word mirrors', async () => {
  const root = tmp();
  const backend = backendAt(root, 'office', 'shared', true);
  const store = storeOn(backend);
  await store.boot();
  const room = writeRoom(root);
  expectOk(await store.dispatch(CreateDeal, { name: 'Proseware', folders: [dealFolder(room)] }));
  const [dealId] = Object.keys(store.get().deals);
  await indexRoom(backend, dealId, room);
  const shared = path.join(root, 'shared');
  const local = path.join(root, 'office', 'local');
  expect(searchFiles(shared).some((name) => name.startsWith('meaning-pack1-'))).toBe(true);
  expect(searchFiles(local)).toContain(`words-${backend.installId}-${dealId}-1.jsonl`);
  searchFixtures(shared, dealId);
  const other = searchFixtures(shared, `prefix${dealId}suffix`);
  const otherConflict = `words-offline-prefix${dealId}suffix-1-sync-conflict-${dealId}-1.jsonl`;
  fs.writeFileSync(path.join(shared, otherConflict), 'another deal’s word counts');
  other.push(otherConflict);
  await deleteWithConfirmation(store, dealId);
  expect(searchFiles(shared)).toEqual(other.sort());
  expect(searchFiles(local)).toEqual([]);
}, processTimeout);

it('sweeps offline search files on replay and after delayed delivery while recovering unseen edits', async () => {
  const root = tmp();
  const room = writeRoom(root);
  const office = backendAt(root, 'office', 'office-share');
  const laptop = backendAt(root, 'laptop', 'laptop-share', true);
  const officeShare = path.join(root, 'office-share');
  const laptopShare = path.join(root, 'laptop-share');
  const officeStore = storeOn(office);
  const laptopStore = storeOn(laptop);
  await officeStore.boot();
  await laptopStore.boot();
  expectOk(await officeStore.dispatch(CreateDeal, { name: 'Proseware', folders: [dealFolder(room)] }));
  const [dealId] = Object.keys(officeStore.get().deals);
  const rows = diligenceQuestions().slice(0, 120).map((text, index) => ({
    n: index + 1, text, askedBy: '', received: '', workstream: '', priority: '' as const,
    response: '', respondedBy: '', responded: '', status: '' as const,
  }));
  expectOk(await officeStore.dispatch(ImportQuestions, { dealId, rows }, { quiet: true }));
  const deliverChanges = () => deliver(
    officeShare, laptopShare, fs.readdirSync(officeShare).filter((name) => name.startsWith('changes-')),
  );
  deliverChanges();
  await laptopStore.refreshSync();
  await laptopStore.loadDeal(dealId, { gaps: false });
  const question = Object.values(laptopStore.get().questions).find((row) => row.n === 120)!;
  await deleteWithConfirmation(officeStore, dealId);
  expectOk(await laptopStore.dispatch(SetResponse, {
    dealId, questionId: question.id, response: 'The balance is unchanged.',
  }));
  await indexRoom(laptop, dealId, room);
  const late = searchFiles(laptopShare);
  expect(late.some((name) => name.startsWith('meaning-pack1-'))).toBe(true);
  expect(late.some((name) => name.startsWith('words-'))).toBe(true);
  deliver(laptopShare, officeShare, late);
  deliverChanges();
  await laptopStore.refreshSync();
  expect(searchFiles(laptopShare)).toEqual([]);
  expect(searchFiles(path.join(root, 'laptop', 'local'))).toEqual([]);
  deliver(officeShare, laptopShare, late);
  await indexRoom(laptop, dealId, room);
  expect(searchFiles(laptopShare).filter((name) => name.includes(`-${dealId}-`))).toEqual([]);
  // A late file delivered after that pass is swept by the next look at an unchanged room too.
  deliver(officeShare, laptopShare, late);
  await laptop.docs.freshen?.(dealId);
  expect(searchFiles(laptopShare).filter((name) => name.includes(`-${dealId}-`))).toEqual([]);
  const recovered = () => Object.values(laptopStore.get().deals).find(({ name }) => name.endsWith('(recovered)'));
  await vi.waitFor(() => expect(recovered()).toBeDefined(), { timeout: processTimeout / 2, interval: 10 });
  const copy = recovered()!;
  await laptopStore.loadDeal(copy.id, { gaps: false });
  const kept = Object.values(laptopStore.get().questions).filter((row) => row.dealId === copy.id);
  expect(kept).toHaveLength(120);
  expect(kept.find((row) => row.n === 120)?.response).toBe('The balance is unchanged.');
}, processTimeout);

it('records the exact sweep error and retries on the next pass', async () => {
  const root = tmp();
  const backend = backendAt(root);
  const store = storeOn(backend);
  await store.boot();
  expectOk(await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }));
  const [dealId] = Object.keys(store.get().deals);
  const shared = path.join(root, 'shared');
  const [pack] = searchFixtures(shared, dealId);
  const remove = fs.rmSync;
  const failure = new Error('The sync client holds the search pack open');
  const busy = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
    if (file === path.join(shared, pack)) throw failure;
    return remove(file, options);
  });
  try {
    await deleteWithConfirmation(store, dealId);
    expect(backend.failures.read().map(({ cause }) => cause)).toContain(failure.message);
    expect(searchFiles(shared)).toEqual([pack]);
  } finally {
    busy.mockRestore();
  }
  await indexRoom(backend, dealId, writeRoom(root));
  expect(searchFiles(shared)).toEqual([]);
}, processTimeout);

it('refuses new search writes from an indexing pass for a purged deal', async () => {
  const root = tmp();
  const backend = backendAt(root, 'office', 'shared', true);
  const store = storeOn(backend);
  await store.boot();
  expectOk(await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }));
  const [dealId] = Object.keys(store.get().deals);
  await deleteWithConfirmation(store, dealId);
  const cover = vi.spyOn(backend.testMeaning!, 'cover');
  await indexRoom(backend, dealId, writeRoom(root));
  expect.soft(searchFiles(path.join(root, 'shared'))).toEqual([]);
  expect.soft(searchFiles(path.join(root, 'office', 'local'))).toEqual([]);
  expect(cover.mock.calls.map(([scope]) => scope)).not.toContain(dealId);
}, processTimeout);

it('sweeps search files delivered before the next host start', async () => {
  const root = tmp();
  const backend = backendAt(root);
  const store = storeOn(backend);
  await store.boot();
  expectOk(await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }));
  const [dealId] = Object.keys(store.get().deals);
  await deleteWithConfirmation(store, dealId);
  await backend.close();
  const shared = path.join(root, 'shared');
  searchFixtures(shared, dealId);
  backendAt(root);
  expect(searchFiles(shared)).toEqual([]);
}, processTimeout);

it('reads the Q&A log stamp and settles its kept edits', async () => {
  const { qaLogs } = backendAt(tmp());
  const folder = tmp();
  const file = 'Log.csv';
  fs.writeFileSync(path.join(folder, file), 'No.,Question,Response\n1,DSCR?,\n');
  const contents = await qaLogs.read({ folder, file }, { sheet: 'Sheet1', headerRow: 1 });
  expectOk(contents);
  if (contents.ok) expect(await qaLogs.stamp({ folder, file })).toEqual(ok(contents.value.stamp));
  expect(await qaLogs.settle!({ folder: tmp(), file: 'Log.csv', kept: [] })).toEqual(ok({ gone: [] }));
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
