// @vitest-environment node
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { ok } from '../../src/domain/result';
import { allDeals, openedDeal, openTarget, resolveDealArg, saveOpenedDeal } from '../../src/cli/current';

const rows = Array.from({ length: 60 }, (_, at) => ({ id: `d_${at}`, name: `Deal ${at}` }));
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
  saveOpenedDeal(home, 'd_7');
  expect(JSON.parse(readFileSync(path.join(home, 'cli.json'), 'utf8'))).toEqual({ deal: 'd_7' });
  if (process.platform !== 'win32') expect(statSync(path.join(home, 'cli.json')).mode & 0o077).toBe(0);
  expect(openedDeal(home)).toEqual({ ok: true, value: 'd_7' });
});

test('no file means no opened deal and a corrupt file is reported, not trusted', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cli-current-'));
  expect(openedDeal(home)).toEqual({ ok: true, value: undefined });
  writeFileSync(path.join(home, 'cli.json'), '{nope');
  expect(openedDeal(home)).toMatchObject({ ok: false, error: { message: expect.stringContaining('cli.json') } });
});

const atlas = [
  { number: 1, id: 'd_a', name: 'Project Atlas' },
  { number: 2, id: 'd_b', name: 'Project Atlas Holdings' },
  { number: 3, id: 'd_c', name: 'Project Atlas' },
];

test('open takes a number, an id or a name that is in the list', () => {
  expect(openTarget('2', atlas)).toMatchObject({ ok: true, value: { id: 'd_b' } });
  expect(openTarget('d_c', atlas)).toMatchObject({ ok: true, value: { id: 'd_c' } });
  expect(openTarget('Project Atlas Holdings', atlas)).toMatchObject({ ok: true, value: { id: 'd_b' } });
});

test('open refuses a name that is not in the list and a name two deals share, listing the matches', () => {
  expect(openTarget('Project Atl', atlas)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  const shared = openTarget('Project Atlas', atlas);
  expect(shared).toMatchObject({
    ok: false, error: { kind: 'rejected', reason: 'ambiguous', matches: [{ id: 'd_a' }, { id: 'd_c' }] },
  });
});

test('the opened deal is saved even when the install home does not exist yet', () => {
  const home = path.join(mkdtempSync(path.join(tmpdir(), 'cli-current-')), 'fresh', 'Punchlist');
  saveOpenedDeal(home, 'd_8');
  expect(openedDeal(home)).toEqual({ ok: true, value: 'd_8' });
});
