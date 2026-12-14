// @vitest-environment node
import { waitForStep } from '../deadlines';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { beginIndexing } from '../../src/app/indexing';
import { composeBackend } from '../../src/backend/compose';
import { StandInService } from '../../src/backend/service';
import { ok, resultValue } from '../../src/domain/result';
import { createFolderRuntime, hostServices } from '../../src/host/runtime';
import { MemoryLocal } from '../adapters/local';

/** Finished indexing starts neither the key-information lookup nor the first check; the person runs each. */
it('leaves the lookup and the first check to their own commands once indexing ends', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-indexing-starts-nothing-'));
  const room = path.join(root, 'room');
  fs.mkdirSync(room);
  fs.copyFileSync('tests/fixtures/excel-1900.xlsx', path.join(room, 'Deal details.xlsx'));
  const backend = composeBackend({
    sharedPath: path.join(root, 'shared'),
    localPath: path.join(root, 'local'),
    workPath: path.join(root, 'work'),
    label: 'Office',
    user: () => 'Office',
    service: new StandInService(() => ''),
    settleMs: 0,
  });
  const lookup = vi.spyOn(backend.ai, 'keyInformation').mockResolvedValue(ok({ sent: 0, parties: [], details: '' }));
  const withFirstPass = backend.ai as typeof backend.ai & { firstPass(dealId: string): Promise<unknown> };
  const firstPass = vi.spyOn(withFirstPass, 'firstPass');
  const runtime = createFolderRuntime(root, backend, { ...hostServices(backend), local: new MemoryLocal() });
  try {
    resultValue(await runtime.ready());
    const { store } = runtime;
    const created = resultValue(await store.dispatch(CreateDeal, {
      name: 'Proseware', folders: [{ path: room, label: 'Data room', files: 0, size: '' }],
    }));
    const dealId = created.created?.id ?? '';
    await beginIndexing(store, dealId, store.get().deals[dealId].folders);
    const ready = new Promise<void>((done) => {
      const off = store.subscribe((state) => {
        if (state.deals[dealId]?.stage !== 'ready') return;
        off();
        done();
      });
    });
    await waitForStep(ready, 'the deal to be ready', 25_000);
    await backend.idle();
    expect(lookup).not.toHaveBeenCalled();
    expect(firstPass).not.toHaveBeenCalled();
  } finally {
    await runtime.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
