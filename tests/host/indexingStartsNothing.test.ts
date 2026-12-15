// @vitest-environment node
import { waitForStep } from '../deadlines';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { freshenOutcome } from '../../src/app/folderWatch';
import { beginIndexing } from '../../src/app/indexing';
import { composeBackend } from '../../src/backend/compose';
import { StandInService } from '../../src/backend/service';
import { ok, resultValue } from '../../src/domain/result';
import { createFolderRuntime, hostServices } from '../../src/host/runtime';
import { MemoryLocal } from '../adapters/local';
import { pdf, put } from '../e2e/kit';
import { processDeadlines } from '../setup/processDeadlines';

// Two real hosts and an indexing run exceed the 5 s default on a loaded Windows runner.
vi.setConfig(processDeadlines('testTimeout'));

type WithFirstPass = { firstPass(dealId: string): Promise<unknown> };
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** A host on the folder, with the lookup and the first pass watched; neither may be called by indexing. */
function openHost(root: string) {
  const backend = composeBackend({
    sharedPath: path.join(root, 'shared'),
    localPath: path.join(root, 'local'),
    workPath: path.join(root, 'work'),
    label: 'Office',
    user: () => 'Office',
    service: new StandInService(() => ''),
    settleMs: 0,
  });
  const lookup = vi.spyOn(backend.ai, 'keyInformation').mockResolvedValue(ok({
    sent: 0, parties: [], changes: [], notes: [],
  }));
  const firstPass = vi.spyOn(backend.ai as typeof backend.ai & WithFirstPass, 'firstPass');
  const runtime = createFolderRuntime(root, backend, { ...hostServices(backend), local: new MemoryLocal() });
  return { backend, runtime, lookup, firstPass };
}

function dealReady(store: ReturnType<typeof openHost>['runtime']['store'], dealId: string) {
  return new Promise<void>((done) => {
    const off = store.subscribe((state) => {
      if (state.deals[dealId]?.stage !== 'ready') return;
      off();
      done();
    });
  });
}

/** Finished indexing, a folder look that finds a new document, and a restart start neither command. */
it('leaves the lookup and the first check to their own commands', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-indexing-starts-nothing-'));
  roots.push(root);
  const room = path.join(root, 'room');
  fs.mkdirSync(room);
  fs.copyFileSync('tests/fixtures/excel-1900.xlsx', path.join(room, 'Deal details.xlsx'));
  const first = openHost(root);
  let dealId = '';
  try {
    resultValue(await first.runtime.ready());
    const { store } = first.runtime;
    const created = resultValue(await store.dispatch(CreateDeal, {
      name: 'Proseware', folders: [{ path: room, label: 'Data room', files: 0, size: '' }],
    }));
    dealId = created.created?.id ?? '';
    await beginIndexing(store, dealId, store.get().deals[dealId].folders);
    await waitForStep(dealReady(store, dealId), 'the deal to be ready', 25_000);
    await first.backend.idle();
    expect(resultValue(await first.backend.docs.list!(dealId))).toHaveLength(1);
    // a folder look that finds a new document records its counts and starts nothing either
    put(room, 'Side letter.pdf', pdf('A side letter to the credit agreement.'));
    expect(await freshenOutcome(store, dealId)).toBe('finished');
    await first.backend.idle();
    expect(resultValue(await first.backend.docs.list!(dealId))).toHaveLength(2);
    expect(first.lookup).not.toHaveBeenCalled();
    expect(first.firstPass).not.toHaveBeenCalled();
  } finally {
    await first.runtime.close();
  }
  // a restart picks up a ready deal that was never looked up, and starts nothing
  const second = openHost(root);
  try {
    resultValue(await second.runtime.ready());
    expect(second.runtime.store.get().deals[dealId].stage).toBe('ready');
    await second.backend.idle();
    expect(second.lookup).not.toHaveBeenCalled();
    expect(second.firstPass).not.toHaveBeenCalled();
  } finally {
    await second.runtime.close();
  }
});
