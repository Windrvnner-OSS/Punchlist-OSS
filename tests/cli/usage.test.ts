// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { run } from '../../src/cli/main';
import { POSITIONALS } from '../../src/cli/positionals';
import { ok } from '../../src/domain/result';
import { deal, make } from '../app/conversationsKit';
import { expect, it, vi } from 'vitest';
import type { UsageEntry } from '../../src/ports/usage';

it('lists usage and prints each full entry and every numeric total as JSON', async ({ onTestFinished }) => {
  const home = mkdtempSync(path.join(tmpdir(), 'punchlist-usage-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const usageLog = vi.fn(async (): Promise<UsageEntry[]> => entries);
  const { store } = make({ ai: { usageLog } });
  await store.boot();
  const dealId = await deal(store, 'Ledger');
  const counts = {
    calls: 2, docs: 3, sent: 4, received: 5, inputTokens: 6, outputTokens: 7,
    cacheReadTokens: 1, cacheWriteTokens: 2, unreported: 1,
  };
  const doubled = Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, value * 2]));
  const first = { run: 'firstPass', dealId, at: '2026-01-02T01:00:00Z' };
  const line = { model: 'standard', kind: 'review', ...counts };
  const entries = [
    { ...first, calls: [line, { ...line, model: 'fast' }] },
    { ...first, run: 'checkAll', calls: [{ ...line, kind: 'check' }] },
    { line: 3, raw: '{', error: 'Damaged usage log line' },
  ];
  const stdout = new PassThrough();
  let out = '';
  stdout.on('data', (chunk) => { out += String(chunk); });
  const catalog = createCatalogSession(store);
  onTestFinished(catalog.dispose);
  const go = (...argv: string[]) => run({
    argv, home, rows: TYPED_NAMES, descriptions: catalog.describe(), positionals: POSITIONALS,
    pageSize: 25, io: { stdin: new PassThrough(), stdout, stderr: new PassThrough() },
    connect: async () => ok({
      dispatch: catalog.dispatch,
      stageFile: async () => { throw new Error('No files expected'); },
      confirm: async () => { throw new Error('No confirmation expected'); },
    }),
  });
  expect(await catalog.dispatch({ name: 'Usage', input: { dealId: 'Ledger' } })).toMatchObject({ ok: true });
  expect(usageLog).toHaveBeenLastCalledWith({ dealId, since: undefined });

  expect(await go('--help')).toBe(0);
  expect(out).toMatch(/^ +usage\b/m);
  out = '';
  const exit = await go('usage', '--deal', 'Project Ledger', '--since', '2026-01-01', '--format', 'json');
  expect(exit, out).toBe(0);
  expect(usageLog).toHaveBeenCalledWith({ dealId, since: '2026-01-01' });
  expect(JSON.parse(out).data).toEqual({
    entries,
    byModel: { standard: doubled, fast: counts },
    byKind: { review: doubled, check: counts },
    byRun: { firstPass: doubled, checkAll: counts },
  });

  expect(await go('open', 'Project Ledger')).toBe(0);
  expect(await go('usage')).toBe(0);
  expect(usageLog).toHaveBeenLastCalledWith({ dealId: undefined, since: undefined });
});
