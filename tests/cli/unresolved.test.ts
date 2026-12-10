// @vitest-environment node
import { expect, it } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { mixedUnresolved } from '../app/unresolvedKit';
import { action, setup } from './runnerHarness';

it('shows every offer and retry point, then prints each result of the one approved batch', async () => {
  const { store, dealId, data, expectedResults } = await mixedUnresolved();
  const catalog = createCatalogSession(store);
  const cli = setup({
    tty: true, stdin: 'yes\n',
    rows: TYPED_NAMES, descriptions: catalog.describe(), confirm: catalog.confirm,
    reply: (request) => request.name === 'PreviewUnresolved' ? action(data) : catalog.dispatch(request),
  });
  try {
    expect(await cli.go('add', 'unresolved', '--deal', dealId)).toBe(0);
    expect(cli.wrote('ApplyUnresolved')).toEqual([{ name: 'ApplyUnresolved', input: { dealId, ...data } }]);
    expect(cli.confirms).toEqual([{ receipt: expect.any(String), answer: { kind: 'approve' } }]);
    // The list under the approval question is part of the prompt, so it is on stderr.
    const shown = cli.err.join('');
    for (const link of data.links) {
      expect(shown).toContain(link.point);
      expect(shown).toContain(link.questionId);
      expect(shown).toContain(JSON.stringify(link.fingerprint));
    }
    expect(shown).toContain(data.out[0].key);
    const output = cli.out.join('');
    const body = output.slice(output.indexOf('\n{\n') + 1);
    const printed = JSON.parse(body);
    expect(printed).toMatchObject({ added: 1, linked: 2 });
    expect(printed.results).toEqual(expectedResults());
  } finally {
    catalog.dispose();
  }
});
