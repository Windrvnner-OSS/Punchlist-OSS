// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { EditMemory } from '../../src/app/commands/dealMemory';
import { CreateFinding } from '../../src/app/commands/findings';
import { beginIndexing } from '../../src/app/indexing';
import { composeBackend } from '../../src/backend/compose';
import { StandInService } from '../../src/backend/service';
import { fail, resultValue } from '../../src/domain/result';
import { createFolderRuntime, hostServices } from '../../src/host/runtime';
import { MemoryLocal } from '../adapters/local';
import { lockupChecklist } from '../backend/aiKit';
import { isAgentAsk, recordsIn } from '../backend/reviewKit';
import { pdf, put, until } from '../e2e/kit';
import { logOf } from '../e2e/splitKit';
import { deferred } from '../fixtures/deferred';
import { processTimeout } from '../deadlines';

function memoryModel(beforeEdit: () => Promise<unknown>, offline: () => boolean) {
  const create = (topic: string, text: string) => JSON.stringify({
    tool: 'memory', command: 'create', path: `/memories/${topic}`, file_text: text,
  });
  let turn = 0;
  return new StandInService(async (call) => {
    if (!isAgentAsk(call)) return '{}';
    if (offline()) throw Object.assign(new Error('Test service offline'), { code: 'unreachable' });
    turn++;
    if (turn === 1) return JSON.stringify({ tool: 'memory', command: 'view', path: '/memories' });
    if (turn === 2) {
      await beforeEdit();
      return create('Facility', '1.25x lock-up ratio');
    }
    if (turn === 3) return create('Terms', 'Credit Agreement');
    return JSON.stringify({
      items: recordsIn(call.prompt).map(({ tag }) => ({ id: tag, result: 'gap', need: 'Current agreement' })),
    });
  }, 'Office');
}

async function withMemoryHost(
  beforeEdit: (runtime: ReturnType<typeof createFolderRuntime>, dealId: string) => Promise<unknown>,
  testRound: (
    runtime: ReturnType<typeof createFolderRuntime>, dealId: string, sharedPath: string, reconnect: () => void,
  ) => Promise<void>,
  inTouch?: () => Promise<boolean>,
) {
  const root = mkdtempSync(join(tmpdir(), 'punchlist-first-pass-memory-'));
  const room = join(root, 'room');
  const sharedPath = join(root, 'shared');
  put(room, 'Credit agreement.pdf', pdf('The Credit Agreement sets a 1.25x lock-up ratio.'));
  let offline = true;
  let humanEdit: () => Promise<unknown>;
  const service = memoryModel(() => humanEdit(), () => offline);
  const backend = composeBackend({
    sharedPath, localPath: join(root, 'local'), workPath: join(root, 'work'),
    label: 'Office', user: () => 'Office', service, checklist: () => lockupChecklist, settleMs: 0,
    inTouch,
    timing: { watch: 40, retryFirst: 40, retryMax: 200, giveUp: 400, retryEvery: 150 },
  });
  const runtime = createFolderRuntime(root, backend, { ...hostServices(backend), local: new MemoryLocal() });
  const { store } = runtime;
  try {
    resultValue(await runtime.ready());
    const created = resultValue(await store.dispatch(CreateDeal, {
      name: 'Facility', folders: [{ path: room, label: 'Data room', files: 0, size: '' }],
    }));
    const dealId = created.created!.id;
    humanEdit = () => beforeEdit(runtime, dealId);
    await beginIndexing(store, dealId, store.get().deals[dealId].folders);
    await until('the deal to be ready', () => store.get().deals[dealId].stage === 'ready');
    await testRound(runtime, dealId, sharedPath, () => { offline = false; });
  } finally {
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const notes = { topic: 'Notes', text: 'Typed during the check' };
const changes = [{ topic: 'Facility', text: '1.25x lock-up ratio' }, { topic: 'Terms', text: 'Credit Agreement' }];

test('the hosted first pass resumes and saves changed topics in one Undo over an unrelated human edit', async () => {
  const humanEdit = async ({ store }: ReturnType<typeof createFolderRuntime>, dealId: string) =>
    resultValue(await store.dispatch(EditMemory, { dealId, ...notes }));
  await withMemoryHost(humanEdit, async ({ backend, store }, dealId, sharedPath, reconnect) => {
    const ai = backend.ai as typeof backend.ai & { firstPass(id: string): Promise<unknown> };
    expect(await ai.firstPass(dealId)).toMatchObject({ ok: false, error: { kind: 'unreachable' } });
    reconnect();
    await until('the background round to save memory', () => store.get().deals[dealId].memory.length === 3);
    await backend.idle();

    expect(store.get().deals[dealId].memory).toEqual([notes, ...changes]);
    const journal = logOf(sharedPath, dealId);
    const done = journal.find((line) => line.done?.round);
    expect(journal.filter((line) => line.agentMemory)).toMatchObject([
      { round: done?.done?.round, agentMemory: { memory: changes } },
    ]);
    const saved = Object.values(store.get().ops).filter((op) => op.command === 'ApplyAgentMemory');
    expect(saved).toHaveLength(1);
    expect(store.get().ui.toasts).toContainEqual(expect.objectContaining({
      text: 'Updated deal memory (Facility, Terms)', action: { label: 'Undo', opId: saved[0].id },
    }));
    resultValue(await store.undo(saved[0].id));
    await ai.firstPass(dealId);
    await backend.idle();
    expect(store.get().deals[dealId].memory).toEqual([notes]);
  });
}, processTimeout);

test.each(['loading the deal', 'joining the round'] as const)(
  'a foreground check %s lets the earlier background round save its memory once',
  async (stage) => {
    const scope = new AsyncLocalStorage<true>();
    const entered = deferred<void>();
    const release = deferred<void>();
    const pauseInCommand = async () => {
      if (!scope.getStore()) return;
      entered.resolve();
      await release.promise;
    };
    const inTouch = async () => {
      if (stage === 'joining the round') await pauseInCommand();
      return true;
    };
    await withMemoryHost(async () => undefined, async ({ backend, store }, dealId, sharedPath, reconnect) => {
      const check = () => backend.ai.checkAll!({ dealId, deep: true });
      expect(await check()).toMatchObject({ ok: false });
      const get = backend.repo.get.bind(backend.repo);
      const pause = vi.spyOn(backend.repo, 'get').mockImplementation(async (kind, id) => {
        if (kind === 'deal' && stage === 'loading the deal') await pauseInCommand();
        return get(kind, id);
      });
      const later = scope.run(true, check);
      try {
        await entered.promise;
        reconnect();
        await until('the earlier round to finish', () => logOf(sharedPath, dealId).some((line) => line.done?.round));
        await backend.idle();
        expect(store.get().deals[dealId].memory).toEqual(changes);
      } finally {
        release.resolve();
        await later;
        pause.mockRestore();
      }
      expect(resultValue(await later).memory).toBeUndefined();
      const done = logOf(sharedPath, dealId).filter((line) => line.done?.round);
      expect(done).toHaveLength(stage === 'loading the deal' ? 2 : 1);
    }, inTouch);
  },
);

test.each(['finished first pass', 'draft document search', 'standalone finding search'] as const)(
  'a %s retries refused memory and offers Undo',
  async (source) => {
    await withMemoryHost(async () => undefined, async ({ backend, store }, dealId, sharedPath, reconnect) => {
      const ai = backend.ai as typeof backend.ai & { firstPass(id: string): Promise<unknown> };
      const message = 'Could not write the deal.';
      const cause = 'Fixture storage refused the write.';
      const write = store.writeAgentMemory.bind(store);
      let refuse = true;
      const save = vi.spyOn(store, 'writeAgentMemory').mockImplementation(async (...args) => {
        if (source === 'finished first pass') {
          expect(logOf(sharedPath, dealId).some((line) => line.done?.round)).toBe(true);
        }
        return refuse ? fail({ kind: 'failed', message, cause }) : write(...args);
      });

      if (source === 'finished first pass') {
        expect(await ai.firstPass(dealId)).toMatchObject({ ok: false, error: { kind: 'unreachable' } });
        reconnect();
      } else {
        reconnect();
        if (source === 'draft document search') {
          await ai.draft({ dealId, questionId: 'q_1', questionText: 'Confirm the facility size.' });
        } else {
          const created = resultValue(await store.dispatch(CreateFinding, {
            dealId, title: 'Facility size', workstream: 'Legal',
          }));
          await ai.reassess({ dealId, findingId: created.created!.id });
        }
      }
      await until('the background writer to attempt saving memory', () => save.mock.calls.length > 0, 3000);
      await backend.idle();
      expect(store.get().ui.toasts).toContainEqual(expect.objectContaining({
        text: 'Could not write the deal. (Fixture storage refused the write.)', glyph: 'warn',
      }));

      refuse = false;
      await until('the refused changes to reach the deal', () => store.get().deals[dealId].memory.length === 2, 3000);
      await backend.idle();
      expect(save.mock.calls.length).toBeGreaterThan(1);
      const saved = Object.values(store.get().ops).filter((op) => op.command === 'ApplyAgentMemory');
      if (source === 'finished first pass') expect(saved).toHaveLength(1);
      // Topics from separate saves may land in either order.
      expect(store.get().deals[dealId].memory).toHaveLength(changes.length);
      expect(store.get().deals[dealId].memory).toEqual(expect.arrayContaining(changes));
      for (const { id } of saved) {
        expect(store.get().ui.toasts).toContainEqual(expect.objectContaining({
          text: expect.stringMatching(/^Updated deal memory /), action: { label: 'Undo', opId: id },
        }));
      }
      if (source === 'finished first pass') {
        resultValue(await store.undo(saved[0].id));
        await ai.firstPass(dealId);
        await backend.idle();
        expect(store.get().deals[dealId].memory).toEqual([]);
      }
    });
  },
);
