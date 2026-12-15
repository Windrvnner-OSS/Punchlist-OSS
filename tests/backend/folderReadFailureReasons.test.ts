// @vitest-environment node
import { expect, it } from 'vitest';
import { AgentRun } from '../../src/backend/agentRun';
import { FolderPass } from '../../src/backend/agentFolderPass';
import { doc } from './folderReadKit';

it('Folder result keeps fitting not-read reasons', async () => {
  const docs = Array.from({ length: 400 }, (_, index) => ({ dealId: 'd1', rec: doc(`Permits/${index}.pdf`) }));
  const batches = Array.from({ length: 100 }, (_, index) => ({
    first: index * 4 + 1, last: index * 4 + 4, recs: docs.slice(index * 4, index * 4 + 4), units: [],
  }));
  const heading = 'Permits';
  const kit = {
    models: async () => ({ fast: 'fast' }),
    send: async () => {
      throw new Error('Provider refused the batch');
    },
  };
  const reasons = async (budget: number) => {
    const run = new AgentRun(kit as never, { message: 'Check permits' } as never, { steps: [], toolStop: new AbortController() } as never,
      { width: 4, searchPage: 25, chars: budget, limit: budget * 2 });
    const pass = new FolderPass(run, { label: heading, lookFor: 'permits', toRead: docs.length }, batches, 4);
    await pass.readAll();
    const result = pass.result(heading);
    expect(result.length).toBeLessThanOrEqual(budget);
    expect(result).toContain('100 batches could not be read.');
    return result;
  };
  const full = await reasons(10000);
  const first = full.match(/Not read: ([^;]+)/)?.[1];
  expect(first).toBeDefined();
  expect(full).not.toContain('more reasons not shown');
  const partial = await reasons(300);
  expect.soft(partial).toContain(first);
  expect.soft(partial).toMatch(/\d+ more reasons not shown/);
  const counted = await reasons(120);
  expect(counted).toContain('100 more reasons not shown');
  expect(counted).not.toContain(first);
});

it('Folder result keeps the failure text the batch read raised', async () => {
  const docs = [{ dealId: 'd1', rec: doc('Permits/one.pdf') }];
  const batches = [{ first: 1, last: 1, recs: docs, units: [] }];
  const kit = {
    models: async () => ({ fast: 'fast' }),
    send: async () => {
      throw new Error('Provider refused the batch');
    },
  };
  const run = new AgentRun(kit as never, { message: 'Check permits' } as never, { steps: [], toolStop: new AbortController() } as never,
    { width: 4, searchPage: 25, chars: 10000, limit: 20000 });
  const pass = new FolderPass(run, { label: 'Permits', lookFor: 'permits', toRead: 1 }, batches, 4);
  await pass.readAll();
  expect(pass.result('Permits')).toContain('Provider refused the batch');
});
