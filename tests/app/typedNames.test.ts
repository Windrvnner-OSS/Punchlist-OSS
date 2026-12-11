import { expect, test } from 'vitest';
import { mcpEnabled } from '../../src/app/catalogPolicy';
import { describeCatalog } from '../../src/app/catalog';
import { entryFor, TYPED_NAMES } from '../../src/app/typedNames';

const publicNames = describeCatalog().map(({ name }) => name);
const policyNames = new Set(publicNames);
const spellings = TYPED_NAMES.flatMap(({ name, aliases }) => [name, ...aliases]);

test('every public catalog entry is named by exactly one typed name', () => {
  const owners = new Map<string, string[]>();
  for (const { name, entries } of TYPED_NAMES) {
    for (const entry of entries) owners.set(entry, [...(owners.get(entry) ?? []), name]);
  }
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
    const notYet = entries.filter((entry) => !policyNames.has(entry));
    expect(notYet.length > 0, name).toBe(planned === true);
  }
});

test('a preset flag belongs to a spelling of its own row', () => {
  for (const { name, aliases, flags = {} } of TYPED_NAMES) {
    for (const spelling of Object.keys(flags)) expect([name, ...aliases], spelling).toContain(spelling);
  }
});

test('joining and leaving a deal preset opposite values of the one flag', () => {
  const { flags } = rowNamed('join deals');
  expect(flags).toMatchObject({ 'join deals': '--on true', 'leave deals': '--on false' });
});

test('the MCP flag is on unless a command turns it off', () => {
  expect(mcpEnabled('ListQuestions')).toBe(true);
  expect(mcpEnabled('Chat')).toBe(false);
  expect(mcpEnabled('Chats')).toBe(false);
  expect(mcpEnabled('AttachChatFile')).toBe(false);
  // a pasted key and a folder switch never reach the MCP server; the default model does
  expect(mcpEnabled('SignIn')).toBe(false);
  expect(mcpEnabled('TeamFolder')).toBe(false);
  expect(mcpEnabled('StopHost')).toBe(false);
  expect(mcpEnabled('Model')).toBe(true);
  expect(mcpEnabled('NoSuchCommand')).toBe(false);
});

const rowNamed = (name: string) => TYPED_NAMES.find((row) => row.name === name)!;

test('open is available locally and does not name a catalog entry', () => {
  const open = rowNamed('open');
  expect(open.planned).toBeUndefined();
  expect(open.entries).toEqual([]);
});

test('a row that names several public entries says which one each call runs, and none shadows another', () => {
  for (const row of TYPED_NAMES) {
    if (row.entries.length < 2 || row.planned) continue;
    const picked = [...new Set(row.by?.map(({ entry }) => entry))].sort();
    expect(picked, row.name).toEqual([...row.entries].sort());
    for (const pick of row.by ?? []) {
      const { ids = 'none', flag } = pick.when ?? {};
      const use = { ids: ids === 'some' ? 'one' : ids, flags: flag ? [flag] : [] } as const;
      expect(entryFor(row, use), `${row.name}: ${pick.entry}`).toBe(pick.entry);
    }
  }
});

test.each([
  ['docs', { ids: 'one' }, 'GetDocument'],
  ['docs', { ids: 'none', flags: ['query'] }, 'RankDocuments'],
  ['docs', { ids: 'none' }, 'ListDocuments'],
  ['deals', { ids: 'one' }, 'GetDeal'],
  ['mark questions', { ids: 'many' }, 'SetQuestionsStatus'],
  ['mark questions', { ids: 'none', flags: ['set'] }, 'SetQuestionsStatus'],
  ['mark questions', { ids: 'one' }, 'SetQuestionStatus'],
  ['undo imports', { ids: 'none', flags: ['preview'] }, 'PreviewUndoLastImport'],
  ['undo imports', { ids: 'none' }, 'UndoLastImport'],
  ['undo imports', { ids: 'none', flags: ['checklist'] }, 'UndoChecklistImport'],
  ['import items', { ids: 'none', flags: ['read'] }, 'ReadChecklistImport'],
  ['import items', { ids: 'none', flags: ['review'] }, 'ReviewChecklistImport'],
  ['import items', { ids: 'none', flags: ['preview'] }, 'PreviewChecklistImport'],
  ['import items', { ids: 'none' }, 'ApplyChecklistImport'],
  ['import questions', { ids: 'none', flags: ['preview'] }, 'PreviewQaImport'],
  ['close settled', { ids: 'none' }, 'CloseSettledQuestions'],
  ['mark items', { ids: 'one' }, 'MarkItems'],
  ['add unresolved', { ids: 'none', flags: ['preview'] }, 'PreviewUnresolved'],
  ['status', { ids: 'none' }, 'AppStatus'],
  ['status', { ids: 'none', flags: ['deal'] }, 'DealStatus'],
  ['status', { ids: 'none', flags: ['deal', 'indexing'] }, 'IndexingProgress'],
  ['deals', { ids: 'none', flags: ['available'] }, 'ListAvailableDeals'],
  ['items', { ids: 'none', flags: ['offered'] }, 'ListOfferedItems'],
  ['search', { ids: 'none' }, 'SearchDeal'],
  ['search', { ids: 'none', flags: ['all'] }, 'SearchAllDeals'],
] as const)('%s with %j runs %s', (name, use, entry) => {
  expect(entryFor(rowNamed(name), { flags: [], ...use })).toBe(entry);
});
