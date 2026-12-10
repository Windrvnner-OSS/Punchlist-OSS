// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { memFolder } from '../adapters/memFolder';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { RequestDraft } from '../../src/app/commands/drafts';
import { SetResponse } from '../../src/app/commands/questions';
import { runDraftAll } from '../../src/app/actions/draftAll';
import { composeBackend } from '../../src/backend/compose';
import { Question } from '../../src/domain/model';
import { ok, resultValue } from '../../src/domain/result';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { base, fixture, seed } from '../host/hostLifecycleHarness';
import { seedPortfolio } from '../host/hostLifecyclePortfolio';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { processTimeout } from '../deadlines';

const recordFolders = new Map<string, ReturnType<typeof memFolder>>();

vi.mock(import('../../src/backend/nodeFolder'), async (original) => {
  const actual = await original();
  return {
    ...actual,
    nodeFolder(...args: Parameters<typeof nodeFolder>) {
      const folder = actual.nodeFolder(...args);
      const records = recordFolders.get(args[0]);
      // A substituted folder must not read journal bytes through the disk adapter.
      return records ? { ...folder, ...records, readChanged: undefined } : folder;
    },
  };
});

/** Keep the real two-PC history, but don't test thousands of physical flushes in a Draft All behavior test. */
function memoryRecords(directory: string) {
  const folder = memFolder();
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isFile()) folder.write(entry.name, readFileSync(path.join(directory, entry.name), 'utf8'));
  }
  recordFolders.set(directory, folder);
}

async function portfolio(options: ReturnType<typeof fixture>) {
  const peer = fixture();
  const input = await seed(options);
  const office = composeBackend(options.backendOptions(options.folder));
  const home = composeBackend(peer.backendOptions(peer.folder));
  try {
    const { last, lastFinding } = await seedPortfolio(
      office, home, options.folder, peer.folder, input.dealId, input.questionId, new Date(base).toISOString(),
    );
    const questions = resultValue(await office.repo.list('question', input.dealId));
    const findings = resultValue(await office.repo.list('finding', input.dealId));
    return { ...input, last, lastFinding, questions, findings };
  } finally {
    await Promise.all([office.close(), home.close()]);
  }
}

test('draft all protects saved responses and reaches the last eligible portfolio question', async () => {
  const options = fixture();
  const before = await portfolio(options);
  onTestFinished(() => { recordFolders.clear(); });
  memoryRecords(options.folder);
  memoryRecords(options.install.places().localPath);
  const answer = 'The required conditions are stated in the credit agreement.';
  const sources = [{ doc: 'Credit agreement.pdf', loc: 'p. 2', docId: 'credit-agreement' }];
  const draft = vi.fn(async (_request: { questionId: string }) =>
    ok({ status: 'found' as const, text: answer, sources }));
  const host = resultValue(await startHost({
    ...options,
    storeServices(backend) {
      return { ...hostServices(backend), ai: { ...backend.ai, draft } };
    },
  }));
  try {
    const { dealId } = before;
    const runtime = host.active()!;
    const { store, backend } = runtime;
    await store.loadDeal(dealId, { gaps: false });
    const [first, second] = Object.values(store.get().questions)
      .filter((q) => !store.get().conflicts[q.id] && q.id !== before.last.id);
    const firstResponse = 'The signed contract was provided.';
    const secondResponse = 'The schedule follows separately.';
    for (const [questionId, response] of [[first.id, firstResponse], [second.id, secondResponse]]) {
      resultValue(await store.dispatch(SetResponse, { dealId, questionId, response }));
    }
    const heldRecords = resultValue(await backend.repo.list('question', dealId));
    const result = resultValue(await host.accept(() => runDraftAll(store, dealId)));
    const outcomes = new Map(result.map(({ questionId, outcome }) => [questionId, outcome]));
    expect(outcomes.size).toBe(portfolioQuestions().length - 2);
    expect(outcomes.has(first.id)).toBe(false);
    expect(outcomes.has(second.id)).toBe(false);
    expect(outcomes.get(before.last.id)).toBe('drafted');
    const called = draft.mock.calls.map(([request]) => request.questionId);
    const eligible = before.questions.filter(({ id, conflict }) => !conflict && id !== first.id && id !== second.id);
    expect(called.sort()).toEqual(eligible.map(({ id }) => id).sort());
    const records = resultValue(await backend.repo.list('question', dealId));
    const protectedIds = new Set([first.id, second.id]);
    expect(records.filter(({ id, conflict }) => conflict || protectedIds.has(id)))
      .toEqual(heldRecords.filter(({ id, conflict }) => conflict || protectedIds.has(id)));
    const final = records.find(({ id }) => id === before.last.id)!;
    expect(Question.parse(final.envelope.data).draft).toMatchObject({ text: answer, sources });
    expect(resultValue(await backend.repo.list('finding', dealId))).toEqual(before.findings);
  } finally {
    await host.close();
  }
}, processTimeout);

test('a restarted host reads the final portfolio question and its draft receipts from disk', async () => {
  const options = fixture();
  const { dealId, last, questions } = await portfolio(options);
  expect(questions).toHaveLength(2376);
  expect(questions.filter(({ conflict }) => conflict)).toHaveLength(101);
  const input = { dealId, questionId: last.id };
  const answer = 'The credit agreement states the conditions.';
  const sources = [{ doc: 'Credit agreement.pdf', loc: 'p. 2', docId: 'credit-agreement' }];
  const host = resultValue(await startHost({
    ...options,
    storeServices(backend) {
      const draft = async () => ok({ status: 'found' as const, text: answer, sources });
      return { ...hostServices(backend), ai: { ...backend.ai, draft } };
    },
  }));
  let opId: string;
  try {
    const { store } = host.active()!;
    await store.loadDeal(dealId, { gaps: false });
    ({ opId } = resultValue(await host.accept(() => store.dispatch(RequestDraft, input))));
    await store.settled(opId);
  } finally {
    await host.close();
  }
  const restarted = resultValue(await startHost({ ...options, storeServices: hostServices }));
  try {
    const { repo } = restarted.active()!.backend;
    const record = resultValue(await repo.get('question', last.id));
    expect(Question.parse(record?.envelope.data).draft).toMatchObject({ opId, status: 'found', text: answer, sources });
    const request = resultValue(await repo.get('op', opId));
    expect(request?.envelope.data).toMatchObject({
      command: 'RequestDraft', state: 'succeeded', resultRevs: { [last.id]: 2 },
    });
    expect(resultValue(await repo.list('op')).map(({ envelope }) => envelope.data)).toContainEqual(
      expect.objectContaining({ command: 'ApplyDraft', state: 'succeeded', resultRevs: { [last.id]: 3 } }),
    );
  } finally {
    await restarted.close();
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
