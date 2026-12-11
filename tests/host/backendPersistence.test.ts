import { diligenceQuestions } from '../backend/dealList';
import { expectOk } from '../expectOk';
import { callHosted } from './hostedCatalogCall';
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { composeBackend, type Backend } from '../../src/backend/compose';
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

function backendAt(root: string, user = 'jdoe', shared = 'shared') {
  const backend = composeBackend({
    sharedPath: path.join(root, shared), localPath: path.join(root, user, 'local'),
    workPath: path.join(root, user, 'work'), label: user, user: () => user,
    service: new StandInService(() => '', ''),
  });
  onTestFinished(() => backend.close());
  return backend;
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
