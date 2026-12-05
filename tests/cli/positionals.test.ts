// @vitest-environment node
import { expect, test } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { POSITIONALS } from '../../src/cli/positionals';

test('every positional names a property its public entry really has', () => {
  const schemas = new Map(describeCatalog('outside').map((entry) => [entry.name, entry.inputSchema]));
  for (const [entry, names] of Object.entries(POSITIONALS)) {
    const properties = (schemas.get(entry) as { properties?: object } | undefined)?.properties;
    expect(properties, `${entry} is public`).toBeDefined();
    for (const name of names) expect(properties, `${entry}.${name}`).toHaveProperty(name);
  }
});

test('search takes its query as a word whichever scope the flags pick', () => {
  expect(POSITIONALS.SearchAllDeals).toEqual(POSITIONALS.SearchDeal);
});

test('chats takes the saved chat to read as a word', () => {
  expect(POSITIONALS.Chats).toEqual(['chat']);
});
