// @vitest-environment node
// The folders a caller types for a new deal, or adds to one, say what they are in the command's help.
import { expect, it } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';

for (const name of ['CreateDeal', 'AddFolders']) {
  it(`${name} describes its folders field`, () => {
    const entry = describeCatalog().find((candidate) => candidate.name === name)!;
    const schema = entry.inputSchema as { properties: { folders: { description?: string } } };
    expect(schema.properties.folders.description).toMatch(/folders/);
  });
}
