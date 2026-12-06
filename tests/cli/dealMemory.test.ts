// @vitest-environment node
import { readFileSync, rmSync } from 'node:fs';
import { expect, it } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { POSITIONALS } from '../../src/cli/positionals';
import { emptyDeal, make } from '../app/dealKit';
import { setup } from './runnerHarness';

async function memoryCli(onTestFinished: (cleanup: () => void) => void) {
  const made = make();
  const dealId = await emptyDeal(made);
  const session = createCatalogSession(made.store);
  onTestFinished(() => session.dispose());
  const cli = setup({
    rows: TYPED_NAMES, positionals: POSITIONALS, descriptions: describeCatalog(), reply: session.dispatch,
    confirm: session.confirm,
  });
  onTestFinished(() => rmSync(cli.home, { recursive: true, force: true }));
  return { ...cli, store: made.store, dealId };
}

/** Removing a party asks first: run it, then approve the receipt it printed (exit 3, then 0). */
async function removeParty(
  { go, out }: Pick<Awaited<ReturnType<typeof memoryCli>>, 'go' | 'out'>, dealId: string, line: string, ...more: string[]
) {
  expect(await go('remove', 'parties', line, '--deal', dealId, ...more)).toBe(3);
  const receipt = /"receipt": "([^"]+)"/.exec(out.join(''))?.[1] ?? '';
  expect(receipt).not.toBe('');
  return go('--approve', receipt);
}

it('reads full topics by line and includes raw memory in the deal read', async ({ onTestFinished }) => {
  const cli = await memoryCli(onTestFinished);
  const { go, out, dealId } = cli;
  expect(await go('memory', '--deal', dealId, '--format', 'json')).toBe(0);
  expect(JSON.parse(out.at(-1)!)).toMatchObject({ data: { rev: expect.any(Number), memory: [] } });
  expect(await go('edit', 'memory', 'parties', '--text', 'Heading\n', '--deal', dealId)).toBe(0);
  expect(await go('add', 'parties', '--role', 'Target', '--name', 'A-B: C — D', '--deal', dealId)).toBe(0);
  expect(await go('memory', 'parties', '--deal', dealId)).toBe(0);
  expect(out.at(-1)).toMatch(/\nrev=\d+\n/);
  expect(out.at(-1)).toContain('1  Heading\n2  - Target: A-B: C — D');
  expect(await go('edit', 'parties', '2', '--role', 'Target', '--name', 'E', '--deal', dealId)).toBe(0);
  expect(await go('deals', dealId)).toBe(0);
  expect(out.at(-1)).toContain('"text": "Heading\\n- Target: E"');
  expect(await removeParty(cli, dealId, '2')).toBe(0);
});

it('runs the documented deal memory examples against the public CLI', async ({ onTestFinished }) => {
  const cli = await memoryCli(onTestFinished);
  const { go, out, store, dealId } = cli;
  const design = readFileSync(new URL('../../docs/design.md', import.meta.url), 'utf8');
  const section = design.split('## Deal memory\n')[1]?.split('\n## ')[0] ?? '';
  const examples = section.match(/^punchlist .+$/gm) ?? [];
  expect(examples).toHaveLength(5);
  for (const example of examples) {
    const args = example.match(/"[^"]*"|[^\s"]+/g)!.slice(1).map((word) => word.replace(/^"|"$/g, ''));
    if (args[0] === 'remove') expect(await removeParty(cli, dealId, args[2]), example).toBe(0);
    else expect(await go(...args, '--deal', dealId), example).toBe(0);
  }
  expect(out.join('')).toContain('2  - Target: North-West Holdings');
  expect(store.get().deals[dealId].memory[0].text).toBe('# Deal parties\n');
});

it('keeps existing counterparty input handling for edit deals', async ({ onTestFinished }) => {
  const { go, store, dealId } = await memoryCli(onTestFinished);
  expect(await go('edit', 'deals', '--counterparty', '  North-West Holdings  ', '--deal', dealId)).toBe(0);
  expect(store.get().deals[dealId].counterparty).toBe('North-West Holdings');
});

it('points a missing memory topic at the list of topics', async ({ onTestFinished }) => {
  const { go, err, dealId } = await memoryCli(onTestFinished);
  expect(await go('memory', 'nope', '--deal', dealId)).toBe(1);
  expect(err.at(-1)).toContain('Memory topic not found');
  expect(err.at(-1)).toContain('punchlist memory');
});

it('numbers interior empty lines but not the empty segment after the last newline', async ({ onTestFinished }) => {
  const { go, out, dealId } = await memoryCli(onTestFinished);
  expect(await go('edit', 'memory', 'parties', '--text', 'Heading\r\n\r\nLast\r\n', '--deal', dealId)).toBe(0);
  expect(await go('memory', 'parties', '--deal', dealId)).toBe(0);
  expect(out.at(-1)).toContain('1  Heading\n2  \n3  Last');
  expect(out.at(-1)).not.toContain('\n4  ');
});

it('refuses removal against an old memory revision and accepts the current revision', async ({ onTestFinished }) => {
  const cli = await memoryCli(onTestFinished);
  const { go, out, err, dealId } = cli;
  const read = async () => {
    expect(await go('memory', 'parties', '--deal', dealId, '--format', 'json')).toBe(0);
    return JSON.parse(out.at(-1)!).data;
  };
  const edit = (text: string) => go('edit', 'memory', 'parties', '--text', text, '--deal', dealId);
  expect(await edit('Heading\n- Target: Before\n')).toBe(0);
  const old = await read();
  expect(await edit('Heading\n- Target: After\n')).toBe(0);
  expect(await go('remove', 'parties', '2', '--deal', dealId, '--base', String(old.rev))).toBe(1);
  expect(err.at(-1)).toContain('Changed elsewhere');
  const current = await read();
  expect(current.memory).toEqual([{ topic: 'parties', text: 'Heading\n- Target: After\n' }]);
  expect(await removeParty(cli, dealId, '2', '--base', String(current.rev))).toBe(0);
});
