// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { MemoryKeptImports } from '../../src/adapters/keptImports';
import type { KeptImportPart } from '../../src/ports';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';

const load = async () => {
  vi.resetModules();
  return import('../../src/app/keptImports');
};

describe('an import kept as it was left', () => {
  it('is ready at once without IndexedDB, and keeps each part as handed over', async () => {
    const k = await load();
    await k.keptImportsReady;
    const table = { rows: portfolioQuestions().map((text) => [text]) };
    k.keepImport('qa:d_1', { table, choices: { mode: 'append' } });
    expect(k.keptImport('qa:d_1')?.table).toBe(table);
    // a later change hands over the whole state again: the table is the same value, and only the choices change
    k.keepImport('qa:d_1', { table, choices: { mode: 'merge' } });
    expect(k.keptImport('qa:d_1')).toEqual({ table, choices: { mode: 'merge' } });
  });

  it('keeps a part left out as it was, so a paste alone does not take the list it came from', async () => {
    const k = await load();
    k.keepImport(k.importKey.checklist(), { paste: 'Insurance is in place', text: { lines: ['a'] } });
    k.keepImport(k.importKey.checklist(), { paste: 'Insurance is in place\nSurvey delivered' });
    expect(k.keptImport(k.importKey.checklist())).toEqual({
      paste: 'Insurance is in place\nSurvey delivered',
      text: { lines: ['a'] },
    });
  });

  it('keeps checklist drafts separate when one is dropped', async () => {
    const k = await load();
    k.keepImport(k.importKey.checklist('sector', 'Energy'), { kept: new Set([2]) });
    k.keepImport(k.importKey.checklist('sector', 'Transport'), { kept: new Set([5]) });
    k.dropImport(k.importKey.checklist('sector', 'Energy'));
    expect(k.keptImport(k.importKey.checklist('sector', 'Energy'))).toBeUndefined();
    expect(k.keptImport(k.importKey.checklist('sector', 'Transport'))?.kept).toEqual(new Set([5]));
    k.dropImport('none');   // nothing kept: nothing happens
  });
});

function defer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const portfolio = () => {
  const rows = portfolioQuestions().map((question) => [question]);
  const bytes = new TextEncoder().encode(rows.map(([question]) => question).join('\n'));
  return { table: { name: 'Portfolio lender requests.csv', rows, bytes }, choices: { mode: 'append' } };
};

async function start(port: MemoryKeptImports) {
  const keeper = await load();
  keeper.initializeKeptImports(port);
  await keeper.keptImportsReady;
  return keeper;
}

describe('port-backed imports without a window', () => {
  it('restores bytes, model results and updated choices part by part without rewriting the file', async () => {
    const port = new MemoryKeptImports();
    const write = vi.spyOn(port, 'write');
    const first = await start(port);
    const key = first.importKey.checklist('sector', 'Portfolio');
    const original = portfolio();
    first.keepImport(key, original);
    await Promise.resolve();

    const layout = { questionColumn: 0, name: 'Lender Requests' };
    const checks = new Set([1, 2099]);
    first.keepImport(key, { table: original.table, choices: { mode: 'merge' }, layout, checks });
    await first.flushKeptImports();
    expect(write.mock.calls.map(([changes]) => changes.map((change) => 'part' in change && change.part))).toEqual([
      ['table', 'choices'], ['choices', 'layout', 'checks'],
    ]);

    const restarted = await start(port);
    expect(restarted.keptImport(key)).toEqual({ ...original, choices: { mode: 'merge' }, layout, checks });
    expect(restarted.keptImport(key)?.table).not.toBe(original.table);
  });

  it('keeps newer choices when an older snapshot finishes loading after a quick reopen', async () => {
    const port = new MemoryKeptImports();
    const read = defer<KeptImportPart[]>();
    vi.spyOn(port, 'read').mockReturnValueOnce(read.promise);
    const first = await load();
    first.initializeKeptImports(port);
    const key = first.importKey.checklist('sector', 'Portfolio');
    const other = first.importKey.checklist();
    const newer = portfolio();
    expect(first.areKeptImportsReady()).toBe(false);
    first.keepImport(key, newer);
    read.resolve([
      { key, part: 'choices', value: { mode: 'merge' } },
      { key, part: 'submission', value: { key: 'qa-import:earlier' } },
      { key: other, part: 'paste', value: 'Confirm warranty dates' },
    ]);
    await first.keptImportsReady;
    expect(first.areKeptImportsReady()).toBe(true);
    expect(first.keptImport(key)).toEqual(newer);
    expect(first.keptImport(other)).toEqual({ paste: 'Confirm warranty dates' });
  });

  it('leaves earlier parts readable on a failed batch and retries the whole current snapshot', async () => {
    const port = new MemoryKeptImports();
    const first = await start(port);
    const key = first.importKey.checklist('sector', 'Portfolio');
    const original = portfolio();
    expect(await first.saveImport(key, original)).toBe(true);
    const changed = { table: { ...original.table, name: 'Revised lender requests.csv' }, choices: { mode: 'merge' } };
    const write = vi.spyOn(port, 'write').mockResolvedValueOnce(false);
    expect(await first.saveImport(key, changed)).toBe(false);
    expect(first.keptImport(key)).toEqual(changed);
    expect(await port.read()).toEqual([
      { key, part: 'table', value: original.table }, { key, part: 'choices', value: original.choices },
    ]);

    const checks = new Set([20, 1200]);
    first.keepImport(key, { checks });
    await Promise.resolve();
    expect(write.mock.calls[1]?.[0].map((change) => 'part' in change && change.part)).toEqual([
      'table', 'choices', 'checks',
    ]);
    const restarted = await start(port);
    expect(restarted.keptImport(key)).toEqual({ ...changed, checks });
  });

  it('does not commit a checkbox to older bytes while a workbook replacement is awaiting refusal', async () => {
    const port = new MemoryKeptImports();
    const first = await start(port);
    const key = first.importKey.checklist('sector', 'Portfolio');
    const original = portfolio();
    expect(await first.saveImport(key, original)).toBe(true);
    const refused = defer<boolean>();
    vi.spyOn(port, 'write').mockReturnValueOnce(refused.promise);
    const table = { ...original.table, bytes: new Uint8Array([71, 72, 73]) };
    first.keepImport(key, { table });
    await Promise.resolve();
    first.keepImport(key, { checks: new Set([1, 2000]) });
    await Promise.resolve();
    expect(await port.read()).not.toContainEqual({ key, part: 'checks', value: new Set([1, 2000]) });
    refused.resolve(false);
    await vi.waitFor(async () => {
      const saved = await port.read();
      expect(saved).toContainEqual({ key, part: 'table', value: table });
      expect(saved).toContainEqual({ key, part: 'checks', value: new Set([1, 2000]) });
    });
  });

  it('reports the refusal of the automatic batch that contained a waiting checkpoint', async () => {
    const port = new MemoryKeptImports();
    const first = await start(port);
    const key = first.importKey.checklist('sector', 'Portfolio');
    const pending = defer<void>();
    const write = port.write.bind(port);
    vi.spyOn(port, 'write').mockImplementationOnce(async (changes) => {
      await pending.promise;
      return write(changes);
    }).mockResolvedValueOnce(false);

    first.keepImport(key, { paste: 'Who owns the guarantee?' });
    await Promise.resolve();
    first.keepImport(key, { choices: { mode: 'merge' } });
    await Promise.resolve();
    const checkpoint = first.saveImport(key, { submission: { key: 'qa-import:portfolio' } });
    await Promise.resolve();
    pending.resolve();

    expect(await checkpoint).toBe(false);
    expect((await port.read()).some(({ part }) => part === 'submission')).toBe(false);
  });
});
