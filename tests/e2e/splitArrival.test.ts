// @vitest-environment node
import { noted } from '../../src/ports/errorNotes';
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import fs from 'node:fs';
import { afterAll, expect, it, vi } from 'vitest';
import { aiOf, allEnded, logOf, pair, roots, until } from './splitKit';

afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

it('follows a document indexed on a joining PC during the first round', async () => {
  let holdLaptopJournal = false;
  const p = await pair({
    items: 40,
    syncFile: (file, direction) => !(holdLaptopJournal && direction === 'ba' && file.startsWith('docs-')),
  });
  try {
    const laptopDue = () => logOf(p.sync.B, p.dealId).find((line) => line.due?.by === p.B.backend.installId);
    // The real settle window can outlast a round on the stand-in model. Keep this round open until the laptop joins.
    p.svcA.set({ hold: () => laptopDue() ? undefined : until('the laptop to write due', () => !!laptopDue()) });
    const a = aiOf(p.A).firstPass(p.dealId);
    await until('the first pass to be under way', () => {
      p.net.now();
      return logOf(p.sync.B, p.dealId).some((line) => line.plan);
    });
    const { put, pdf } = await import('./kit');
    // Sync the round and its due line, but let the PC with the file start screening before its journal arrives.
    holdLaptopJournal = true;
    put(`${p.root}/vdr-B`, 'Amended credit agreement.pdf', pdf('Amendment one to the credit agreement', 2));
    const { startIndexing } = await import('../../src/app/indexing');
    await startIndexing(p.B.store, p.dealId, p.B.store.get().deals[p.dealId].folders);
    await until('the laptop to index it', async () => {
      const progress = await p.B.backend.docs.poll(p.dealId);
      return progress.ok && progress.value.done && (p.B.backend.docs as any).records(p.dealId).length === 3;
    });
    // Indexing starts no check: the laptop's person runs the first pass over its new document.
    void aiOf(p.B).firstPass(p.dealId).catch((error) => noted(error, 'a failure this test lets happen'));
    await a;
    await until('a PC to screen the amendment in the follow-up', () =>
      [...p.svcA.calls, ...p.svcB.calls].some((call) =>
        call.prompt.includes('have just arrived') && call.prompt.includes('Amended credit agreement')));
    holdLaptopJournal = false;
    await until('the third document to be followed through', () => {
      p.net.now();
      return logOf(p.sync.A, p.dealId).some((line) => line.done?.docs?.length === 3);
    }, 30000);
    await allEnded(p);
    expect(logOf(p.sync.A, p.dealId).some((line) => line.due?.by === p.B.backend.installId)).toBe(true);
  } finally { await p.close(); }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
