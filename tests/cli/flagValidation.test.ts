// @vitest-environment node
import { expect, test } from 'vitest';
import { describeCatalog, hostedEntry, hostedInput } from '../../src/app/catalog';
import { commandParseFailure } from '../../src/app/command';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { POSITIONALS } from '../../src/cli/positionals';
import { setup } from './runnerHarness';

test('a catalog refusal names the malformed structured flag', async () => {
  const cli = setup({
    rows: TYPED_NAMES, descriptions: describeCatalog(), positionals: POSITIONALS,
    reply({ name, input }) {
      const entry = hostedEntry(name);
      if (!entry || name !== 'CreateDeal') return undefined;
      const parsed = hostedInput(entry).safeParse(input);
      if (!parsed.success) return commandParseFailure(parsed.error);
    },
  });
  expect(await cli.go('add', 'deal', '--name', 'Sample', '--folders', '/room')).toBe(1);
  expect(cli.err.at(-1)).toContain('--folders');
  expect(await cli.go('add', 'deal', '--name', 'Sample', '--folders', '{"label":"Main"}')).toBe(1);
  expect(cli.err.at(-1)).toContain('--folders (0.path)');
});
