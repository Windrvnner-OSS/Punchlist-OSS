// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { failureParts, ok } from '../../src/domain/result';
import { allDeals, openedDeal, resolveDealArg, saveOpenedDeal, stableNumbers } from '../../src/cli/current';

const rows = Array.from({ length: 60 }, (_, at) => ({ id: `d_${at}`, name: `Project Deal ${at}` }));
const read = async (page: number) => ok({ items: rows.slice((page - 1) * 25, page * 25), page, pages: 3, total: 60 });

async function dealList() {
  const result = await allDeals(read);
  if (!result.ok) throw new Error('expected deals');
  return result.value;
}

test('all deals are read across every page in the host order and numbered from 1', async () => {
  const result = await allDeals(read);
  if (!result.ok) throw new Error('expected deals');
  expect(result.value).toHaveLength(60);
  expect(result.value[0]).toMatchObject({ number: 1, id: 'd_0' });
  expect(result.value[59]).toMatchObject({ number: 60, id: 'd_59' });
});

test('a number names the deal at that position, even past the first page', async () => {
  const deals = await dealList();
  expect(resolveDealArg('26', deals)).toMatchObject({ ok: true, value: { id: 'd_25', label: { number: 26 } } });
});

test('a number outside the list is refused with the fix', async () => {
  const deals = await dealList();
  expect(resolveDealArg('99', deals)).toMatchObject({
    ok: false, error: { kind: 'notFound', message: expect.stringContaining('punchlist deals') },
  });
});

test('a name or id is passed to the host to resolve and labeled when it is in the list', async () => {
  const deals = await dealList();
  expect(resolveDealArg('Deal 3', deals)).toMatchObject({ ok: true, value: { id: 'Deal 3', label: { number: 4 } } });
  expect(resolveDealArg('Unknown', deals)).toMatchObject({ ok: true, value: { id: 'Unknown', label: null } });
});

test('the opened deal is saved as an id alone, readable only by its owner', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cli-current-'));
  expect(saveOpenedDeal(home, 'd_7')).toEqual({ ok: true, value: undefined });
  expect(JSON.parse(readFileSync(path.join(home, 'cli.json'), 'utf8'))).toMatchObject({ deal: 'd_7' });
  if (process.platform !== 'win32') expect(statSync(path.join(home, 'cli.json')).mode & 0o077).toBe(0);
  expect(openedDeal(home)).toEqual({ ok: true, value: 'd_7' });
});

test('no file means no opened deal', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cli-current-'));
  expect(openedDeal(home)).toEqual({ ok: true, value: undefined });
});

test('the opened deal is saved even when the install home does not exist yet', () => {
  const home = path.join(mkdtempSync(path.join(tmpdir(), 'cli-current-')), 'fresh', 'Punchlist');
  saveOpenedDeal(home, 'd_8');
  expect(openedDeal(home)).toEqual({ ok: true, value: 'd_8' });
});

test('a saved choice of the wrong shape is retained with its diagnostic', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cli-current-'));
  writeFileSync(path.join(home, 'cli.json'), '{"deal":17}');
  const warnings: string[] = [];
  expect(openedDeal(home, (warning) => warnings.push(warning))).toEqual({ ok: true, value: undefined });
  expect(warnings.join('')).toContain('The saved deal is not text');
  const [backup] = readdirSync(home);
  expect(readFileSync(path.join(home, backup!), 'utf8')).toBe('{"deal":17}');
});

test('a save that cannot be written is a result, not an exception, and leaves no temporary file', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cli-current-'));
  mkdirSync(path.join(home, 'cli.json'));
  expect(saveOpenedDeal(home, 'd_2')).toMatchObject({
    ok: false, error: {
      kind: 'failed',
      message: 'cli.json could not be saved',
      cause: expect.objectContaining({ message: expect.stringContaining(path.join(home, 'cli.json')) }),
    },
  });
  expect(readdirSync(home)).toEqual(['cli.json']);
});

test('a home that is not a folder is refused, not thrown', () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'cli-current-')), 'plain');
  writeFileSync(file, 'x');
  expect(saveOpenedDeal(file, 'd_1')).toMatchObject({ ok: false });
});

test('a number keeps naming its deal when deals are added or removed, and is never reused', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cli-current-'));
  const row = (id: string) => ({ id, name: id, number: 0 });
  const first = stableNumbers(home, [row('a'), row('b')]);
  expect(first).toMatchObject({ ok: true, value: [{ id: 'a', number: 1 }, { id: 'b', number: 2 }] });
  const later = stableNumbers(home, [row('c'), row('b')]);
  expect(later).toMatchObject({ ok: true, value: [{ id: 'b', number: 2 }, { id: 'c', number: 3 }] });
  const deals = later.ok ? later.value : [];
  expect(resolveDealArg('1', deals)).toMatchObject({ ok: false });
  expect(resolveDealArg('2', deals)).toMatchObject({ ok: true, value: { id: 'b' } });
  saveOpenedDeal(home, 'b');
  expect(stableNumbers(home, [row('b')])).toMatchObject({ ok: true, value: [{ id: 'b', number: 2 }] });
});

test('a damaged selection is retained and treated as no selection', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'punchlist-state-'));
  const damaged = '{"deal": ';
  writeFileSync(path.join(home, 'cli.json'), damaged);
  const warnings: string[] = [];
  expect(openedDeal(home, (warning) => warnings.push(warning))).toMatchObject({ ok: true, value: undefined });
  const [backup] = readdirSync(home);
  expect(backup).toMatch(/^cli\.json\.damaged-/);
  expect(readFileSync(path.join(home, backup!), 'utf8')).toBe(damaged);
  expect(warnings.join('')).toContain('Unexpected end of JSON input');
  expect(warnings.join('')).toContain(backup);
});

test('selection read and save retain the underlying error object', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'punchlist-state-'));
  mkdirSync(path.join(home, 'cli.json'));
  for (const result of [openedDeal(home), saveOpenedDeal(home, 'd_1')]) {
    expect(result).toMatchObject({
      ok: false,
      error: { cause: expect.objectContaining({ cause: expect.objectContaining({ code: 'EISDIR' }) }) },
    });
  }
});

test('Open keeps damaged selection bytes', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cli-current-'));
  const file = path.join(home, 'cli.json');
  const saved = { deal: 'd_0', other: Array.from({ length: 500 }, (_, index) => `d_${index}`) };
  writeFileSync(file, JSON.stringify(saved));
  expect(saveOpenedDeal(home, 'd_1')).toMatchObject({ ok: true });
  expect.soft(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ...saved, deal: 'd_1' });
  const damaged = JSON.stringify(saved).slice(0, -1);
  writeFileSync(file, damaged);
  const result = saveOpenedDeal(home, 'd_2');
  const backup = readdirSync(home).find((name) => name.startsWith('cli.json.damaged-'));
  expect.soft(backup && readFileSync(path.join(home, backup), 'utf8')).toBe(damaged);
  expect(result).toMatchObject({ ok: true });
  expect(openedDeal(home)).toMatchObject({ ok: true, value: 'd_2' });
});

test('a deal selection retained after a failed restore is not treated as absent', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cli-current-'));
  const recovery = 'cli.json.recovered-a6599631-4094-4fd5-9fe9-ffe4309297b1';
  writeFileSync(path.join(home, recovery), '{"deal":"d_2"}');
  const read = openedDeal(home);
  if (read.ok) throw new Error('Expected a pending recovery');
  expect(failureParts(read.error).cause).toContain(recovery);
  expect(read).toMatchObject({ ok: false, error: { message: expect.not.stringContaining('punchlist open') } });
  expect(read).toMatchObject({
    ok: false, error: { message: expect.stringContaining('Restore the saved selection from its recovery copy') },
  });
  expect(saveOpenedDeal(home, 'd_3').ok).toBe(false);
  expect(readdirSync(home)).toEqual([recovery]);
});

test('an unreadable recovery backup names the refused file and keeps the recovery copy', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cli-current-'));
  const suffix = 'a6599631-4094-4fd5-9fe9-ffe4309297b1';
  const recovery = path.join(home, `cli.json.recovered-${suffix}`);
  const backup = path.join(home, `cli.json.damaged-${suffix}`);
  writeFileSync(recovery, '{"deal":"d_2"}');
  mkdirSync(backup);
  const result = openedDeal(home);
  if (result.ok) throw new Error('Expected a refused backup read');
  expect(failureParts(result.error).cause).toContain(backup);
  expect(result).toMatchObject({
    ok: false, error: { message: expect.stringContaining('Restore the saved selection from its recovery copy') },
  });
  expect(readFileSync(recovery, 'utf8')).toBe('{"deal":"d_2"}');
});
