// @vitest-environment node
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
  const snapshotShape = '{"title": "string", "workstream": "string", "body": ["string"]}';
  expect(out.join('').match(/^ +--base .*$/gm)).toEqual([
    expect.stringContaining('--base <JSON>'),
  ]);
  expect(out.join('')).toContain(`JSON shape: ${snapshotShape}`);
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
