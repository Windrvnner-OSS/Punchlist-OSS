import { expect, test } from 'vitest';
import { catalogPolicy, hostedPolicy, mcpEnabled } from '../../src/app/catalogPolicy';
import { TYPED_NAMES } from '../../src/app/typedNames';

const policyNames = new Set(catalogPolicy.map(([name]) => name));
const isPublic = (entry: string) => hostedPolicy(entry) !== undefined;
const spellings = TYPED_NAMES.flatMap(({ name, aliases }) => [name, ...aliases]);

test('every public catalog entry is named by exactly one typed name', () => {
  const owners = new Map<string, string[]>();
  for (const { name, entries } of TYPED_NAMES) {
    for (const entry of entries) owners.set(entry, [...(owners.get(entry) ?? []), name]);
  }
  const publicNames = catalogPolicy.map(([entry]) => entry).filter(isPublic);
  expect(publicNames.filter((entry) => !owners.has(entry))).toEqual([]);
  expect([...owners].filter(([, names]) => names.length > 1)).toEqual([]);
});

test('no typed name or alias is used twice, singular and plural included', () => {
  const lower = spellings.map((spelling) => spelling.toLowerCase());
  expect(lower.filter((spelling, index) => lower.indexOf(spelling) !== index)).toEqual([]);
});

test('a typed name or alias is at most two plain words', () => {
  for (const spelling of spellings) expect(spelling, spelling).toMatch(/^[a-z][a-z-]*( [a-z][a-z-]*)?$/);
});

test('a planned row has an entry that is not public yet, and every other row has none', () => {
  for (const { name, entries, planned } of TYPED_NAMES) {
    const notYet = entries.filter((entry) => !isPublic(entry));
    expect(notYet.length > 0, name).toBe(planned === true);
  }
});

test('an entry the table names exists, unless its row is planned for a later step', () => {
  for (const { name, entries, planned } of TYPED_NAMES) {
    if (!planned) expect(entries.filter((entry) => !policyNames.has(entry)), name).toEqual([]);
  }
});

test('a preset flag belongs to a spelling of its own row', () => {
  for (const { name, aliases, flags = {} } of TYPED_NAMES) {
    for (const spelling of Object.keys(flags)) expect([name, ...aliases], spelling).toContain(spelling);
  }
});

test('the MCP flag is on unless a command turns it off', () => {
  expect(mcpEnabled('ListQuestions')).toBe(true);
  expect(mcpEnabled('Ask')).toBe(false);
  expect(mcpEnabled('NoSuchCommand')).toBe(false);
});
