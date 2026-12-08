// @vitest-environment node
import { expect, test } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { commandHelp, topHelp, type EntryDescription } from '../../src/cli/help';
import type { TypedRow } from '../../src/cli/resolve';

const rows: TypedRow[] = [
  { name: 'questions', aliases: ['question'], entries: ['ListQuestions', 'GetQuestion'] },
  { name: 'deals', aliases: ['deal'], entries: ['ListDeals'] },
  { name: 'planned things', aliases: [], entries: ['Later'], planned: true },
];
const described = (name: string, description: string, properties: object): EntryDescription => ({
  name, description, inputSchema: { type: 'object', properties },
});
const descriptions = [
  described('ListQuestions', 'List a deal\'s questions by number, a page at a time', {
    deal: { type: 'string', description: 'A deal\'s id or its name' },
    status: { type: 'string', description: 'open, answered, closed or all' },
    page: { type: 'integer', description: 'The page to read, from 1' },
  }),
  described('GetQuestion', 'Read one question by its number or its id', {
    deal: { type: 'string' }, question: { type: 'string', description: 'A question\'s id or its number' },
  }),
  described('ListDeals', 'List the deals the person has', { page: { type: 'integer', description: 'The page' } }),
];
const positionals = { GetQuestion: ['question'] };
const help = (row: TypedRow) => commandHelp(row, descriptions, positionals, 25);

test('the top lists each typed command once, with its singular alias, and skips planned ones', () => {
  const text = topHelp(rows, descriptions);
  expect(text).toContain('questions (question)');
  expect(text.match(/^ +questions/gm)).toHaveLength(1);
  expect(text).not.toContain('planned things');
  expect(text).toContain('--format <text|json>');
});

test('the top help explains repeatable flags and limits positional words to commands that show them', () => {
  expect(topHelp(rows, descriptions)).toMatch(/repeat a flag .* positional words where shown/i);
});

test('a command help shows usage, each flag with its description, and what the entries do', () => {
  const text = help(rows[0]);
  expect(text).toContain('punchlist questions [question] [--status <text>] [--page <number>]');
  expect(text).toMatch(/--status <text> +open, answered, closed or all/);
  expect(text).toContain('Read one question by its number or its id');
  expect(text).toContain('--deal <number or exact name>');
});

test('a list help names the page size and the exit codes are stated', () => {
  const text = help(rows[1]);
  expect(text).toContain('25 rows a page');
  expect(text).toMatch(/Exit codes: 0 done, 1 .*, 2 .*, 3 /);
});

test('no help text is addressed to a model', () => {
  const text = [topHelp(rows, descriptions), help(rows[0]), help(rows[1])].join('\n');
  expect(text).not.toMatch(/\b(you are|assistant|model should|as an ai)\b/i);
});

test('a name with picks shows one usage line for each entry it can run', () => {
  const row: TypedRow = {
    name: 'docs', aliases: [], entries: ['GetQuestion', 'ListDeals'],
    by: [{ entry: 'GetQuestion', when: { ids: 'one' } }, { entry: 'ListDeals' }],
  };
  const text = help(row);
  expect(text).toContain('Usage: punchlist docs [question]');
  expect(text).toContain(': punchlist docs [--page <number>]');
});

test('a pick chosen by a flag shows that flag in its usage and no words that choose another entry', () => {
  const row: TypedRow = {
    name: 'docs', aliases: [], entries: ['GetQuestion', 'ListDeals'],
    by: [
      { entry: 'GetQuestion', when: { ids: 'one' } },
      { entry: 'ListDeals', when: { flag: 'preview' } },
    ],
  };
  const text = help(row);
  expect(text).toContain('punchlist docs --preview [--page <number>]');
  expect(text).not.toMatch(/--preview \[question\]/);
});

test('a boolean selector keeps its words in the usage, and one usage line is never printed twice', () => {
  const row: TypedRow = {
    name: 'docs', aliases: [], entries: ['GetQuestion'],
    by: [
      { entry: 'GetQuestion', when: { flag: 'checklist' } },
      { entry: 'GetQuestion', when: { ids: 'some' } },
    ],
  };
  const text = help(row);
  expect(text).toContain('punchlist docs --checklist [question]');
  expect(text.match(/punchlist docs \[question\]/g)).toHaveLength(1);
});

test('help never shows the sign-in address as a value to type after --callback', () => {
  const login = { name: 'login', aliases: [], entries: ['SignIn'] };
  const signIn = { name: 'SignIn', description: 'Sign in', inputSchema: { type: 'object', properties: {
    key: { type: 'string' }, sso: { type: 'boolean' }, callback: { type: 'string' },
    status: { type: 'boolean' }, logout: { type: 'boolean' },
  } } };
  const text = commandHelp(login, [signIn], {}, 25);
  expect(text).toContain('--callback');
  expect(text).toContain('--logout');
  expect(text).not.toMatch(/--callback <|--key/);
});

test('required flags and nested JSON structure come from the schema', () => {
  const row = { name: 'add deal', entries: ['CreateDeal'], aliases: [] };
  const folders = {
    type: 'array', items: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  };
  const entry = described('CreateDeal', 'Add a deal', { folders, name: { type: 'string' } });
  Object.assign(entry.inputSchema, { required: ['folders', 'name'] });
  const text = commandHelp(row, [entry], {}, 25);
  expect(text).toContain('Usage: punchlist add deal --folders <JSON> --name <text>');
  expect(text).toContain('[{"path": "string"}]');
});

test('JSON dictionary help shows the schema of arbitrary values', () => {
  const row = { name: 'import questions', entries: ['ImportQuestions'], aliases: [] };
  const mapping = { type: 'object', additionalProperties: { anyOf: [{ type: 'integer' }, { type: 'null' }] } };
  const entry = described('ImportQuestions', 'Import a log', { mapping });
  const text = commandHelp(row, [entry], {}, 25);
  expect(text).toContain('{"<key>": integer | null}');
});

test('help prints each alternative set of required flags on its own usage line', () => {
  const row = { name: 'remove issues', entries: ['RemoveIssuesList'], aliases: [] };
  const entry: EntryDescription = {
    name: 'RemoveIssuesList', description: 'Remove listed issues',
    inputSchema: { anyOf: [
      { properties: { list: { type: 'integer' } }, required: ['list'] },
      { properties: { doc: { type: 'string' } }, required: ['doc'] },
    ] },
  };
  const text = commandHelp(row, [entry], { RemoveIssuesList: ['list'] }, 25);
  expect(text).toContain('Usage: punchlist remove issues <list>\n');
  expect(text).toContain(': punchlist remove issues --doc <text>\n');
});

test('no catalog description carries an API-style example that command help would print', () => {
  const texts = (entry: ReturnType<typeof describeCatalog>[number]) => [
    entry.description,
    ...Object.values((entry.inputSchema as { properties?: Record<string, { description?: string }> }).properties ?? {})
      .map((property) => property.description ?? ''),
  ];
  const withExample = describeCatalog().filter((entry) => texts(entry).some((text) => /Example:\s*[`{["]/i.test(text)));
  expect(withExample.map((entry) => entry.name)).toEqual([]);
});
