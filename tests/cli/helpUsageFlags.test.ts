// @vitest-environment node
// Every flag a usage line shows is described in the same help's Flags table.
import { expect, test } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { commandHelp } from '../../src/cli/help';
import { POSITIONALS } from '../../src/cli/positionals';

const flagsIn = (text: string) => new Set(text.match(/--[a-z][a-z-]*/g) ?? []);

test('every flag in a usage line has a row in the Flags table of that command help', () => {
  const descriptions = describeCatalog();
  const disagreements: string[] = [];
  for (const row of TYPED_NAMES) {
    if (row.planned) continue;
    const lines = commandHelp(row, descriptions, POSITIONALS, 25).split('\n');
    const table = lines.slice(lines.indexOf('Flags:') + 1).map((line) => line.trim().split(/\s/)[0]);
    const usage = lines.filter((line) => /^(Usage|\s+): punchlist/.test(line));
    const repeated = table.filter((flag, at) => flag.startsWith('--') && table.indexOf(flag) !== at);
    for (const flag of repeated) disagreements.push(`${row.name}: ${flag} listed twice`);
    for (const flag of flagsIn(usage.join('\n'))) {
      if (!table.includes(flag)) disagreements.push(`${row.name}: ${flag}`);
    }
  }
  expect(disagreements).toEqual([]);
});
