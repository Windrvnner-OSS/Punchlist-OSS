// @vitest-environment node
import { expect, test } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { propertiesOf } from '../../src/cli/input';
import { POSITIONALS } from '../../src/cli/positionals';

test('every positional names a property its public entry really has', () => {
  const schemas = new Map(describeCatalog().map((entry) => [entry.name, entry.inputSchema]));
  for (const [entry, names] of Object.entries(POSITIONALS)) {
    const schema = schemas.get(entry);
    if (!schema) throw new Error(`${entry} is not public`);
    for (const name of names) expect(propertiesOf(schema), `${entry}.${name}`).toHaveProperty(name);
  }
});

test('search takes its query as a word whichever scope the flags pick', () => {
  expect(POSITIONALS.SearchAllDeals).toEqual(POSITIONALS.SearchDeal);
});

test('chats takes the saved chat to read as a word', () => {
  expect(POSITIONALS.Chats).toEqual(['chat']);
});

test('model, question edit and finding review take their target as a word', () => {
  expect(POSITIONALS).toMatchObject({
    Model: ['model'], EditQuestionField: ['questionId'], ReviewFinding: ['findingId'],
  });
});
