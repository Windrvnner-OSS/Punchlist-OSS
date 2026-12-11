import path from 'node:path';
import { processDeadlines } from '../setup/processDeadlines';
import { expect, test, vi } from 'vitest';
import type { CatalogRequest, ActionOutcome } from '../../src/app/dispatchCatalog';
import { STALE_MS } from '../../src/app/store';
import { composeBackend, type Backend } from '../../src/backend/compose';
import type { Question } from '../../src/domain/model';
import { fail, ok, resultValue, type Result } from '../../src/domain/result';
import { createCatalogPeer } from '../../src/host/catalogPeer';
import { startHost, type RunningHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { exchange } from '../fixtures/portfolioConflicts';
import { base, fakeTime, fixture, processTimeout, seed } from './hostLifecycleHarness';
import { seedPortfolio } from './hostLifecyclePortfolio';

function client(host: RunningHost) {
  const { signal } = new AbortController();
  const send = createCatalogPeer(signal);
  const request = (method: 'catalog.dispatch' | 'catalog.confirm', payload: unknown) =>
    host.accept((runtime) => send(runtime, { method, payload }) as Promise<Result<ActionOutcome>>, signal);
  return {
    dispatch: (input: CatalogRequest) => request('catalog.dispatch', input),
    confirm: (receipt: string) => request('catalog.confirm', { receipt, answer: { kind: 'approve' } }),
  };
}

function operationId(result: Result<ActionOutcome>) {
  const action = resultValue(result);
  if (action.kind !== 'command') throw new Error('Expected a recorded command');
  return action.opId;
}

function question(dealId: string, questionId: string) {
  return { name: 'GetQuestion', input: { deal: dealId, question: questionId } };
}

async function checkEdits(
  host: RunningHost, edit: { dealId: string; questionId: string; field: string; value: string },
) {
  const first = client(host);
  const second = client(host);
  const read = () => second.dispatch(question(edit.dealId, edit.questionId));
  const write = (value: string) => first.dispatch({ name: 'EditQuestionField', input: { ...edit, value } });
  const firstEditId = operationId(await write(edit.value));
  expect(await read()).toMatchObject({ value: { data: { text: edit.value } } });
  const runtime = host.active()!;
  const repo = runtime.backend.repo;
  const transaction = repo.transaction.bind(repo);
  const refusal = vi.spyOn(repo, 'transaction').mockImplementation((batch) =>
    batch.writes.some(({ kind }) => kind === 'question')
      ? Promise.resolve(fail({ kind: 'storageFull', message: 'Fixture disk is full' })) : transaction(batch));
  try {
    expect(await write('Refused text')).toMatchObject({ ok: false, error: { kind: 'storageFull' } });
    expect(await read()).toMatchObject({ value: { data: { text: edit.value } } });
    expect(Object.values(runtime.store.get().ops).some(({ state }) => state === 'failed')).toBe(true);
  } finally {
    refusal.mockRestore();
  }
  const target = { dealId: edit.dealId, questionId: edit.questionId };
  const preview = resultValue(await first.dispatch({ name: 'DeleteQuestion', input: target }));
  if (preview.kind !== 'confirmation') throw new Error('Expected a receipt');
  const deleted = operationId(await second.confirm(preview.receipt));
  expect(await read()).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(resultValue(await repo.get('tombstone', edit.questionId))?.envelope.data).toMatchObject({
    id: edit.questionId,
  });
  const undo = (opId: string) => second.dispatch({ name: 'Undo', input: { opId } });
  const restored = operationId(await undo(deleted));
  expect(resultValue(await repo.get('tombstone', edit.questionId))).toBeNull();
  expect(resultValue(await repo.get('op', deleted))?.envelope.data).toMatchObject({
    state: 'succeeded', undoneBy: restored,
  });
  expect(await read()).toMatchObject({ value: { data: { text: edit.value } } });
  expect(await undo(deleted)).toMatchObject({ ok: false });
  resultValue(await write('Edited again'));
  expect(await undo(firstEditId)).toMatchObject({ ok: false });
}

async function remoteEdit(
  home: Backend, homeFolder: string, officeFolder: string, id: string,
) {
  resultValue(await home.repo.sync!());
  const loaded = resultValue(await home.repo.get('question', id))!;
  resultValue(await home.repo.transaction({ writes: [{
    kind: 'question', id, data: { ...loaded.envelope.data as Question, text: 'Edited on the other PC' },
    expectedRev: loaded.rev,
  }] }));
  exchange(homeFolder, officeFolder);
}

async function checkConversation(host: RunningHost, dealId: string) {
  const first = client(host);
  resultValue(await first.dispatch({ name: 'Chat', input: { dealId, message: 'Summarize the portfolio' } }));
  const read = (peer: ReturnType<typeof client>) => peer.dispatch({ name: 'Chats', input: { deal: dealId, chat: '1' } });
  const messages = [{ text: 'Summarize the portfolio' }, { text: 'Exact conversation response', state: 'done' }];
  expect(await read(client(host))).toMatchObject({ ok: true, value: { data: { messages } } });
  return { messages, read };
}

test('two hosted peers read durable edits, deletion, and Undo at portfolio scale', async () => {
  const options = fixture();
  const other = fixture();
  const input = await seed(options);
  const created = composeBackend(options.backendOptions(options.folder));
  const home = composeBackend(other.backendOptions(other.folder));
  let host: RunningHost | undefined;
  try {
    const seeded = await seedPortfolio(
      created, home, options.folder, other.folder, input.dealId, input.questionId,
      new Date(base - STALE_MS).toISOString(),
    );
    await created.close();
    host = resultValue(await startHost({
      ...options, time: fakeTime(base),
      storeServices(backend) {
        const services = hostServices(backend);
        services.ai.answer = async () => ok({ text: 'Exact conversation response', sources: [] });
        return services;
      },
    }));
    const { store } = host.active()!;
    await store.loadDeal(input.dealId, { gaps: false });
    const { questions, findings, conflicts, ops } = store.get();
    expect(Object.keys(questions)).toHaveLength(2376);
    expect(Object.keys(findings)).toHaveLength(120);
    expect(Object.keys(conflicts)).toHaveLength(101);
    expect(ops[seeded.operation.id].state).toBe('interrupted');
    expect(questions[seeded.last.id].text).toBe(seeded.last.text);
    expect(findings[seeded.lastFinding.id].sources).toEqual(seeded.lastFinding.sources);
    const alternatives = conflicts[input.questionId].versions;
    expect(alternatives).toHaveLength(2);
    for (const { raw, by, from, at } of alternatives) {
      expect(raw).toMatchObject({ id: input.questionId });
      expect([by, from, at]).not.toContain('');
    }
    const edited = Object.values(questions).find(({ n }) => n === 102)!;
    const remote = Object.values(questions).find(({ n }) => n === 103)!;
    await checkEdits(host, { ...input, questionId: edited.id, value: 'Edited by the caller' });
    await remoteEdit(home, other.folder, options.folder, remote.id);
    await store.refreshSync();
    const peer = client(host);
    expect(await peer.dispatch(question(input.dealId, remote.id))).toMatchObject({
      ok: true, value: { data: { text: 'Edited on the other PC' } },
    });
    const { read, messages } = await checkConversation(host, input.dealId);
    resultValue(await host.changeFolder(path.join(options.home, 'other folder')));
    expect(await peer.dispatch(question(input.dealId, edited.id))).toMatchObject({ ok: false });
    resultValue(await host.changeFolder(options.folder));
    expect(await peer.dispatch(question(input.dealId, edited.id))).toMatchObject({
      ok: true, value: { data: { text: 'Edited again' } },
    });
    expect(await read(peer)).toMatchObject({ value: { data: { messages } } });
  } finally {
    await host?.close();
    await Promise.all([created.close(), home.close()]);
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
