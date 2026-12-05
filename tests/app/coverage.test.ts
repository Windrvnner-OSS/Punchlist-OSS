// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { conversations } from './coverage/conversations';
import { dealRecords } from './coverage/dealRecords';
import { display } from './coverage/display';
import { coverageEvidenceProblem, typedCoverageName } from './coverage/evidence';
import { files } from './coverage/files';
import { shell } from './coverage/shell';
import type { CoverageRow } from './coverage/types';

// The number of rows each area has; a row cannot be dropped or added without changing its count.
const AREAS: Record<string, { rows: CoverageRow[]; count: number }> = {
  conversations: { rows: conversations, count: 38 },
  dealRecords: { rows: dealRecords, count: 145 },
  display: { rows: display, count: 79 },
  files: { rows: files, count: 57 },
  shell: { rows: shell, count: 82 },
};
const all = Object.values(AREAS).flatMap(({ rows }) => rows);

test('each area holds the rows its count says', () => {
  for (const [area, { rows, count }] of Object.entries(AREAS)) expect(rows.length, area).toBe(count);
});

test('row ids are unique and start with their area', () => {
  expect(all.map(({ id }) => id).filter((id, index, ids) => ids.indexOf(id) !== index)).toEqual([]);
  for (const [area, { rows }] of Object.entries(AREAS)) {
    for (const { id } of rows) expect(id.startsWith(`${area}#`), id).toBe(true);
  }
});

test('every row says what it covers', () => {
  for (const { id, what } of all) expect(what.trim().length, id).toBeGreaterThan(8);
});

test('a public row names a public command; a later step names a planned one or says what a public one lacks', () => {
  for (const { id, command, step, ruling, gap } of all) {
    if (step === 'display') continue;
    if (!command) {
      expect(step, `${id}: a public row names its command`).not.toBe('public');
      expect(ruling?.trim(), `${id} has no command and no ruling`).toBeTruthy();
      continue;
    }
    const row = typedCoverageName(command);
    expect(row, `${id}: ${command} is not in the typed-name table`).toBeDefined();
    if (step === 'public') {
      expect(row!.planned, `${id}: ${command} is not public yet`).toBeUndefined();
      expect(gap, `${id}: a public row has no gap`).toBeUndefined();
    } else if (!row!.planned) {
      expect(gap?.trim(), `${id}: ${command} is public, so say what step ${step} adds`).toBeTruthy();
    }
  }
});

test('a display row keeps only window state, with the reason, and has no command', () => {
  for (const { id, command, step, reason } of all) {
    if (step !== 'display') continue;
    expect(command, id).toBeUndefined();
    expect(reason?.trim(), id).toBeTruthy();
  }
});

const readTestSource = (file: string) => existsSync(file) ? readFileSync(file, 'utf8') : undefined;

test('each linked test dispatches the row’s hosted catalog entry', () => {
  const problems = all.flatMap((row) => coverageEvidenceProblem(row, readTestSource) ?? []);
  expect(problems).toEqual([]);
});

const membership = shell.find(({ id }) => id === 'shell#A2')!;
const dispatch = "await session.dispatch({ name: 'SetDealMember', input: { dealId, on: true } })";
const setup = `
  import { createCatalogSession } from '../../src/app/dispatchCatalog';
  import { expect, it, test } from 'vitest';
`;
const session = "const session = createCatalogSession(store, { kind: 'desktop' });";
const assertedDispatch = `expect(${dispatch}).toMatchObject({ ok: true });`;
const namedTest = (body: string) => `${setup}test('membership previews removal', async () => { ${body} });`;

test('accepts a typed alias and a catalog dispatch in its named test', () => {
  const alias = { ...membership, command: 'join deal' };
  expect(coverageEvidenceProblem(alias, () => namedTest(session + assertedDispatch))).toBeUndefined();
});

test('allows a spread inside the operation input value', () => {
  const source = namedTest(session + assertedDispatch.replace('input: { dealId', 'input: { ...base, dealId'));
  expect(coverageEvidenceProblem(membership, () => source)).toBeUndefined();
});

test('rejects another typed command even when the same behavior test still exists', () => {
  const problem = coverageEvidenceProblem({ ...membership, command: 'deals' }, readTestSource);
  expect(problem).toEqual(expect.stringContaining('shell#A2'));
});

test.each([
  ['a missing file', undefined],
  ['a different test title', `${setup}it('another behavior', async () => { ${session} ${assertedDispatch} });`],
  ['a comment and bare entry tokens', namedTest("SetDealMember; 'SetDealMember'; // SetDealMember\n")],
  ['direct command dispatch', namedTest('expect(await store.dispatch(SetDealMember, { dealId })).toBe(true);')],
  ['a dispatch inside an unused callback', namedTest(`${session} const run = async () => {
    ${assertedDispatch}
  }; expect(true).toBe(true);`)],
  ['a matching RPC object passed to an unrelated recorder', namedTest(`
    expect(await record(null, {
      method: 'catalog.dispatch', payload: { name: 'SetDealMember', input: { dealId } },
    })).toBe(true);
  `)],
  ['a fake object with a dispatch method', namedTest(`
    const session = { dispatch: () => true }; ${assertedDispatch}
  `)],
  ['a request spread that overrides the entry', namedTest(`
    ${session}
    expect(await session.dispatch({
      name: 'SetDealMember', input: { dealId }, ...{ name: 'ListDeals' },
    })).toMatchObject({ ok: true });
  `)],
  ['a computed field that overrides the entry', namedTest(`
    ${session}
    expect(await session.dispatch({
      name: 'SetDealMember', input: { dealId }, ['name']: 'ListDeals',
    })).toMatchObject({ ok: true });
  `)],
  ['a duplicate field that overrides the entry', namedTest(`
    ${session}
    expect(await session.dispatch({
      name: 'SetDealMember', input: { dealId }, 'name': 'ListDeals',
    })).toMatchObject({ ok: true });
  `)],
  ['a dispatch in an empty spread loop', namedTest(`
    ${session} for (const item of [...[]]) { ${assertedDispatch} }
  `)],
  ['a dispatch after an unconditional continue', namedTest(`
    ${session} for (const item of [1]) { continue; ${assertedDispatch} }
  `)],
  ['an unasserted dispatch followed by an unrelated assertion', namedTest(`
    ${session} ${dispatch}; expect(true).toBe(true);
  `)],
  ['a local fake that shadows the imported factory', namedTest(`
    const createCatalogSession = () => ({ dispatch: () => true });
    ${session} ${assertedDispatch}
  `)],
  ['a dispatch before the named test', `${setup}
    ${session}
    const result = ${dispatch};
    test('membership previews removal', () => { expect(result).toMatchObject({ ok: true }); });
  `],
  ['dispatch in another test', `${namedTest('neverCalled()')}
    it('another', async () => { ${session} ${assertedDispatch} });
  `],
])('rejects evidence with %s', (_case, source) => {
  expect(coverageEvidenceProblem(membership, () => source)).toEqual(expect.stringContaining('shell#A2'));
});
