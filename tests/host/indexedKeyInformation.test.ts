// @vitest-environment node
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
import { createFolderRuntime, hostServices } from '../../src/host/runtime';
import { MemoryLocal } from '../adapters/local';
import { gate } from '../fixtures/gate';

async function lookupWithTarget(backend: Backend, dealId: string) {
  const [doc] = resultValue(await backend.docs.list!(dealId));
  const parties = [{
    role: 'Target', name: 'Proseware', sources: [{ docId: doc.docId, doc: doc.name, loc: 'A1' }],
  }];
  return ok({ sent: 1, parties, details: '' });
}

const cases = ['success', 'failure', 'empty', 'new documents'] as const;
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
  const release = gate<void>();
  const lookup = vi.spyOn(backend.ai, 'keyInformation').mockImplementation(async (dealId) => {
    await release.promise;
    if (end === 'failure') return fail({ kind: 'failed', message: 'Lookup unavailable' });
    if (end === 'empty') return ok({ sent: 0, parties: [], details: '' });
    return lookupWithTarget(backend, dealId);
  });
  const pass = backend.ai.firstPass;
  let dealAtFirstPass: Deal | undefined;
  const firstPass = vi.spyOn(backend.ai, 'firstPass').mockImplementation((dealId) => {
    dealAtFirstPass = runtime.store.get().deals[dealId];
    return pass(dealId);
  });
  const runtime = createFolderRuntime(root, backend, { ...hostServices(backend), local: new MemoryLocal() });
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
      await vi.waitFor(() => expect(firstPass).toHaveBeenCalledExactlyOnceWith(dealId), { timeout: 4_000 });
      expect(lookup).not.toHaveBeenCalled();
      firstPass.mockClear();
      addDocument();
      expect(await freshenOutcome(store, dealId)).toBe('finished');
    }
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce(), { timeout: 4_000 });
    expect(firstPass).not.toHaveBeenCalled();
    release.resolve();
    await vi.waitFor(() => expect(firstPass).toHaveBeenCalledExactlyOnceWith(dealId));
    expect(await firstPass.mock.results[0].value).toEqual(ok({ written: [], gaps: [], unsettled: [], marked: [] }));
    expect(dealAtFirstPass).toBeDefined();
    if (end === 'failure') expect(dealAtFirstPass?.keyInfoError).toBe('Lookup unavailable');
    else if (end === 'empty') expect(dealAtFirstPass?.keyInfoAt).toBe('');
    else expect(memoryText(dealAtFirstPass!, PARTIES_TOPIC)).toContain('Target: Proseware');
  } finally {
    release.resolve();
    await runtime.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
