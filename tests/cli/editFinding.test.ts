// @vitest-environment node
import { expectOk } from '../expectOk';
import { CreateFinding, EditFinding, FindingBodyInput, FindingEditSnapshot } from '../../src/app/commands/findings';
import { expect, test } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { POSITIONALS } from '../../src/cli/positionals';
import { control } from '../../src/control';
import { fail, notFound } from '../../src/domain/result';
import { twoPcs } from '../app/pcs';
import { action, setup } from './runnerHarness';

const descriptions = describeCatalog();
const snapshot = { title: '  Unrecorded easement ', workstream: 'Legal', body: [' Survey missing ', ' '] };
const target = ['--deal', '1', '--finding-id', 'f_1'];
const runner = () => setup({
  rows: TYPED_NAMES, descriptions, positionals: POSITIONALS,
  reply: ({ name }) => name === 'GetFinding' ? action(snapshot) : undefined,
});

test.each([
  ['--title', 'Access easement', { title: 'Access easement' }],
  ['--workstream', '', { workstream: '' }],
  ['--body', '[]', { body: [] }],
])('edit findings fills the snapshot and changes only %s', async (flag, value, change) => {
  const { go, calls } = runner();
  expect(await go('edit', 'findings', ...target, flag, value)).toBe(0);
  expect(calls.slice(-2)).toEqual([
    { name: 'GetFinding', input: { deal: 'd_a', finding: 'f_1' } },
    { name: 'EditFinding', input: { dealId: 'd_a', findingId: 'f_1', ...snapshot, ...change, base: snapshot } },
  ]);
});

test('edit finding help lists only its snapshot flag', async () => {
  const { go, out } = runner();
  expect(await go('edit', 'findings', '--help')).toBe(0);
  const snapshotShape = '{"title": "string", "workstream": "string", "body": ["string" | [';
  expect(out.join('').match(/^ +--base .*$/gm)).toEqual([
    expect.stringContaining('--base <JSON>'),
  ]);
  expect(out.join('')).toContain(`JSON shape: ${snapshotShape}`);
  expect(out.join('')).toContain('"sources"?:');
});

test('a supplied snapshot fills omitted fields without reading a later version', async () => {
  const { go, calls, wrote } = runner();
  expect(await go('edit', 'findings', ...target, '--base', JSON.stringify(snapshot), '--title', 'Access')).toBe(0);
  expect(wrote('GetFinding')).toHaveLength(0);
  const input = { dealId: 'd_a', findingId: 'f_1', ...snapshot, title: 'Access', base: snapshot };
  expect(calls.at(-1)).toEqual({ name: 'EditFinding', input });
});

test('a missing finding is reported and no edit is sent', async () => {
  const { go, err, wrote } = setup({
    rows: TYPED_NAMES, descriptions, positionals: POSITIONALS,
    reply: ({ name }) => name === 'GetFinding' ? fail(notFound('Finding not found', 'f_1')) : undefined,
  });
  expect(await go('edit', 'findings', ...target, '--title', 'Access')).toBe(1);
  expect(err.join('')).toContain('Finding not found');
  expect(wrote('EditFinding')).toHaveLength(0);
});

test('an overlong title is refused without changing the finding', async () => {
  const { A: { store }, dealId, fid: findingId } = await twoPcs();
  const before = structuredClone(store.get().findings[findingId]);
  const catalog = createCatalogSession(store);
  const { go, err } = setup({ rows: TYPED_NAMES, descriptions, positionals: POSITIONALS, reply: catalog.dispatch });
  const title = 'A'.repeat(control.limits.titleMax + 1);
  try {
    expect(await go('edit', 'findings', '--deal', dealId, '--finding-id', findingId, '--title', title)).toBe(1);
    expect(err.join('')).toContain(`Keep the title under ${control.limits.titleMax} characters`);
    expect(store.get().findings[findingId]).toEqual(before);
  } finally {
    catalog.dispose();
  }
});

test.each([
  { args: ['--base', '[]', '--title', 'Access'] },
  { args: ['--base', JSON.stringify([snapshot]), '--title', 'Access'] },
  { args: ['--base', JSON.stringify(snapshot)] },
])('invalid snapshot or absent edit is refused before any finding read or write (%j)', async ({ args }) => {
  const { go, wrote } = runner();
  expect(await go('edit', 'findings', ...target, ...args)).toBe(2);
  expect(wrote('GetFinding')).toHaveLength(0);
  expect(wrote('EditFinding')).toHaveLength(0);
});

test('CLI body flag needs a nested array for an annotated paragraph', async () => {
  const { go, err, wrote } = runner();
  const body = ['A', { cite: 1 }];
  const invalid = FindingBodyInput.safeParse(body);
  if (invalid.success) throw new Error('Expected a flat citation object to be invalid');
  expect(await go('edit', 'findings', ...target, '--body', JSON.stringify(body))).toBe(2);
  const diagnostic = invalid.error.message.replaceAll('\n', '\\n');
  expect(err.join('')).toContain(diagnostic);
  expect(wrote('EditFinding')).toHaveLength(0);
  expect(await go('edit', 'findings', ...target, '--body', '[["A",{"cite":1}]]')).toBe(0);
  expect(wrote('EditFinding')).toHaveLength(1);
});

test('reads and writes back the exact finding pieces', async () => {
  const { A: { store }, dealId } = await twoPcs();
  const sources = [{ doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1' }];
  const created = await store.dispatch(CreateFinding, {
    dealId, title: 'Terms', workstream: 'Legal', sources, body: [], origin: 'human',
  });
  expectOk(created);
  const findingId = Object.values(store.get().findings).find((record) => record.title === 'Terms')!.id;
  const catalog = createCatalogSession(store);
  const { go, out } = setup({ rows: TYPED_NAMES, descriptions, positionals: POSITIONALS, reply: catalog.dispatch });
  const pieces = '[["A [^2]",{"cite":1}]]';
  const prior = store.get().findings[findingId];
  expect(prior.sources).not.toHaveLength(0);
  try {
    expectOk(await store.dispatch(EditFinding, { ...prior, findingId, body: JSON.parse(pieces) }));
    const before = store.get().findings[findingId];
    const read = await catalog.dispatch({ name: 'GetFinding', input: { deal: dealId, finding: findingId } });
    expect(read).toMatchObject({ ok: true, value: { data: { body: JSON.parse(pieces), sources: before.sources } } });
    expect(await go('edit', 'findings', '--deal', dealId, '--finding-id', findingId, '--body', pieces)).toBe(0);
    expect(store.get().findings[findingId]).toEqual(before);
    expect(out).not.toHaveLength(0);
  } finally {
    catalog.dispose();
  }
});

test('an invalid snapshot reports the exact validation error', async () => {
  const { go, out } = runner();
  const base = { ...snapshot, body: [42] };
  const invalid = FindingEditSnapshot.safeParse(base);
  if (invalid.success) throw new Error('Expected the snapshot to be invalid');
  expect(await go(
    'edit', 'findings', ...target, '--format', 'json', '--base', JSON.stringify(base), '--title', 'Access',
  )).toBe(2);
  expect(JSON.parse(out.join('')).error.message).toContain(invalid.error.message);
});
