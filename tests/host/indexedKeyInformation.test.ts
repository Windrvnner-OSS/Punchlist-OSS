// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { waitForStep } from '../deadlines';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { beginIndexing } from '../../src/app/indexing';
import { freshenOutcome } from '../../src/app/folderWatch';
import { composeBackend, type Backend } from '../../src/backend/compose';
import { StandInService } from '../../src/backend/service';
import { memoryText, PARTIES_TOPIC } from '../../src/domain/dealMemory';
import type { Deal } from '../../src/domain/model';
import { fail, ok, resultValue } from '../../src/domain/result';
import { createFolderRuntime, hostServices, type FolderRuntime } from '../../src/host/runtime';
import { MemoryLocal } from '../adapters/local';
import { gate } from '../fixtures/gate';
import { processTimeout } from './hostLifecycleHarness';

async function lookupWithTarget(backend: Backend, dealId: string) {
  const [doc] = resultValue(await backend.docs.list!(dealId));
  const parties = [{
    role: 'Target', name: 'Proseware', sources: [{ docId: doc.docId, doc: doc.name, loc: 'A1' }],
  }];
  return ok({ sent: 1, parties, details: '' });
}

const cases = ['success', 'failure', 'empty', 'new documents', 'poll error', 'write refusal'] as const;

function refuseFinishedPoll(backend: Backend) {
  const poll = backend.docs.poll.bind(backend.docs);
  let refused = false;
  vi.spyOn(backend.docs, 'poll').mockImplementation(async (dealId) => {
    const result = await poll(dealId);
    if (!refused && result.ok && result.value.done) {
      refused = true;
      return fail({ kind: 'unreachable', message: 'Indexing progress temporarily unavailable' });
    }
    return result;
  });
}

function refuseFinishedWrite(backend: Backend) {
  const transaction = backend.repo.transaction.bind(backend.repo);
  let refused = false;
  vi.spyOn(backend.repo, 'transaction').mockImplementation(async (input) => {
    if (!refused && input.writes.some((write) => write.kind === 'deal' && (write.data as Deal).stage === 'ready')) {
      refused = true;
      return fail({ kind: 'storageFull', message: 'Progress write temporarily unavailable' });
    }
    return transaction(input);
  });
}

/** Observe the deal the host hands off to the real first pass, without replacing the check. */
function recordFirstPassHandoffs({ backend, store }: FolderRuntime) {
  const released: Deal[] = [];
  const waiters: { count: number; done: () => void }[] = [];
  const original = backend.beforeIndexedFirstPass!;
  backend.beforeIndexedFirstPass = async (dealId) => {
    await original(dealId);
    released.push(store.get().deals[dealId]);
    for (const waiter of waiters.filter((entry) => released.length >= entry.count)) waiter.done();
  };
  /** Settles once `count` handoffs have been recorded, whether or not they already have. */
  const handedOff = (count: number) => new Promise<void>((done) => {
    if (released.length >= count) done();
    else waiters.push({ count, done });
  });
  return { released, handedOff };
}

it.each(cases)('starts the first pass after the lookup ends (%s)', async (end) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-indexed-'));
  const room = path.join(root, 'room');
  fs.mkdirSync(room);
  const addDocument = () => fs.copyFileSync('tests/fixtures/excel-1900.xlsx', path.join(room, 'Deal details.xlsx'));
  if (end !== 'new documents') addDocument();
  const backend = composeBackend({
    sharedPath: path.join(root, 'shared'),
    localPath: path.join(root, 'local'),
    workPath: path.join(root, 'work'),
    label: 'Office',
    user: () => 'Office',
    service: new StandInService(() => ''),
    settleMs: 0,
  });
  if (end === 'poll error') refuseFinishedPoll(backend);
  if (end === 'write refusal') refuseFinishedWrite(backend);
  const release = gate<void>();
  const looked = gate<void>();
  const lookup = vi.spyOn(backend.ai, 'keyInformation').mockImplementation(async (dealId) => {
    looked.resolve();
    await release.promise;
    if (end === 'failure') return fail({ kind: 'failed', message: 'Lookup unavailable' });
    if (end === 'empty') return ok({ sent: 0, parties: [], details: '' });
    return lookupWithTarget(backend, dealId);
  });
  const runtime = createFolderRuntime(root, backend, { ...hostServices(backend), local: new MemoryLocal() });
  const { released, handedOff } = recordFirstPassHandoffs(runtime);
  try {
    resultValue(await runtime.ready());
    const { store } = runtime;
    const created = resultValue(await store.dispatch(CreateDeal, {
      name: 'Proseware', folders: [{ path: room, label: 'Data room', files: 0, size: '' }],
    }));
    const dealId = created.created?.id ?? '';
    await beginIndexing(store, dealId, store.get().deals[dealId].folders);
    if (end === 'new documents') {
      // An empty room has nothing to look up and still reaches the first pass.
      await waitForStep(handedOff(1), 'the first pass for the empty room', 25_000);
      expect(released.map((deal) => deal.id)).toEqual([dealId]);
      expect(lookup).not.toHaveBeenCalled();
      released.length = 0;
      addDocument();
      expect(await freshenOutcome(store, dealId)).toBe('finished');
    }
    await waitForStep(looked.promise, 'indexed key information lookup to start', 25_000);
    expect(lookup).toHaveBeenCalledOnce();
    expect(released).toEqual([]);
    release.resolve();
    await waitForStep(handedOff(1), 'the first pass after lookup', 25_000);
    expect(released.map((deal) => deal.id)).toEqual([dealId]);
    await backend.idle();
    const [dealAtFirstPass] = released;
    if (end === 'failure') expect(dealAtFirstPass?.keyInfoError).toBe('Lookup unavailable');
    else if (end === 'empty') expect(dealAtFirstPass?.keyInfoAt).toBe('');
    else expect(memoryText(dealAtFirstPass!, PARTIES_TOPIC)).toContain('Target: Proseware');
  } finally {
    release.resolve();
    await runtime.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
