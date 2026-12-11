// @vitest-environment node
import { expectOk } from '../expectOk';
import { expect, test } from 'vitest';
import { describeCatalog, hostedEntry, hostedInput } from '../../src/app/catalog';
import { commandParseFailure } from '../../src/app/command';
import { CreateDeal } from '../../src/app/commands/deals';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { POSITIONALS } from '../../src/cli/positionals';
import { ok } from '../../src/domain/result';
import { sessionReply } from '../../src/host/catalogPeer';
import { pc } from '../app/pcs';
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

test('the CLI names the nested flag in a hosted action validation error', async () => {
  const { store } = pc('PC A', 'ada');
  await store.boot();
  expectOk(await store.dispatch(CreateDeal, { name: 'Atlas', folders: [] }));
  const session = createCatalogSession(store);
  try {
    const cli = setup({
      rows: TYPED_NAMES, descriptions: describeCatalog(), positionals: POSITIONALS,
      async reply(request) {
        const result = await sessionReply(session, 'catalog.dispatch', request);
        if (!result.ok) return result;
        if (!('kind' in result.value)) throw new Error('Expected a catalog dispatch outcome');
        return ok(result.value);
      },
    });
    expect(await cli.go(
      'read', 'sheets', '--deal', '1', '--doc', 'Forecast.xlsx', '--doc-id', 'forecast', '--rows', '{"first":0,"last":2}',
    )).toBe(1);
    expect(cli.err.at(-1)).toContain('--rows (first)');
  } finally {
    session.dispose();
  }
});
