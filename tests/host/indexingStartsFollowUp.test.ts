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
import { processDeadlines } from '../setup/processDeadlines';

// Two real hosts and an indexing run exceed the 5 s default on a loaded Windows runner.
vi.setConfig(processDeadlines('testTimeout'));

type WithFirstPass = { firstPass(dealId: string): Promise<unknown> };
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const ROW = { id: 'i_1', text: 'An item' } as never;
const PASS = ok({ written: [], gaps: [], unsettled: [], marked: [] });

/** A host on the folder, with the lookup, the checklist and the first pass stood in for and watched (#1739). */
function openHost(root: string) {
  const backend = composeBackend({
    sharedPath: path.join(root, 'shared'),
    localPath: path.join(root, 'local'),
    workPath: path.join(root, 'work'),
    label: 'Office',
    user: () => 'Office',
    service: new StandInService(() => JSON.stringify({ summary: 'A document.', keywords: [] })),
    settleMs: 0,
  });
  const lookup = vi.spyOn(backend.ai, 'keyInformation').mockResolvedValue(ok({
    sent: 1, parties: [], changes: [], notes: [],
  }));
  vi.spyOn(backend.ai, 'checklist').mockResolvedValue(ok([ROW]));
  const firstPass = vi.spyOn(backend.ai as typeof backend.ai & WithFirstPass, 'firstPass').mockResolvedValue(PASS);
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

/** Finished indexing looks up and checks by itself; a folder look that finds a document checks once it is quiet. */
it('looks up and checks after indexing and after a quiet folder look, and a restart checks again', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-indexing-starts-nothing-'));
  roots.push(root);
  const room = path.join(root, 'room');
  fs.mkdirSync(room);
  fs.writeFileSync(path.join(room, 'Deal details.csv'), 'item,status\nTerm sheet,signed\n');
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
    await vi.waitFor(() => expect(first.firstPass).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    expect(first.lookup).toHaveBeenCalledTimes(1);
    // a folder look that finds a new document waits for a quiet look: the next one that finds nothing more pays
    fs.writeFileSync(path.join(room, 'Side letter.csv'), 'item,status\nSide letter,signed\n');
    expect(await freshenOutcome(store, dealId)).toBe('finished');
    await first.backend.idle();
    expect(resultValue(await first.backend.docs.list!(dealId))).toHaveLength(2);
    expect(first.firstPass).toHaveBeenCalledTimes(1);
    await vi.waitFor(async () => expect(await freshenOutcome(store, dealId)).toBe('same'), { timeout: 10_000 });
    await vi.waitFor(() => expect(first.firstPass).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    // the lookup is once per deal
    expect(first.lookup).toHaveBeenCalledTimes(1);
  } finally {
    await first.runtime.close();
  }
  // a restart owes the follow-up again (#1739): the lookup is done and skipped, the check follows only what it missed
  const second = openHost(root);
  try {
    resultValue(await second.runtime.ready());
    expect(second.runtime.store.get().deals[dealId].stage).toBe('ready');
    await vi.waitFor(() => expect(second.firstPass).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    await second.backend.idle();
    expect(second.lookup).not.toHaveBeenCalled();
  } finally {
    await second.runtime.close();
  }
});
