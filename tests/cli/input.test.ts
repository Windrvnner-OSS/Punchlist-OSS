// @vitest-environment node
import { chained } from '../../src/domain/errors';
import { expect, test, vi } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { POSITIONALS } from '../../src/cli/positionals';
import { parseArgv } from '../../src/cli/argv';
import {
  allowedFlagNames, booleanFlagNames, buildInput, chooseRequest, type InputSpec,
} from '../../src/cli/input';

const schemas = new Map(describeCatalog().map((entry) => [entry.name, entry.inputSchema]));
const schemaOf = (name: string) => schemas.get(name)!;
// A list schema shaped like the filtered lists step 3 adds, for the flags the current lists do not have yet.
const filtered = {
  type: 'object',
  properties: {
    deal: { type: 'string' }, status: { type: 'string' }, workstream: { type: 'string' },
    from: { type: 'string' }, page: { type: 'integer' }, preview: { type: 'boolean' }, ids: { type: 'array' },
  },
  required: ['deal'],
};
const names = new Set(['preview']);

function build(schema: object, argv: string[], spec: InputSpec = {}, deal?: string) {
  const parsed = parseArgv(argv, { booleans: names, short: {} });
  if (!parsed.ok) throw chained(parsed.error.message, parsed.error);
  return buildInput(schema, parsed.value, spec, deal);
}

test('the deal slot is filled from the resolved deal, whichever name the schema uses', () => {
  expect(build(schemaOf('ListQuestions'), [], {}, 'd_1')).toEqual({ ok: true, value: { deal: 'd_1' } });
  expect(build(schemaOf('SearchDeal'), ['--query', 'lease'], {}, 'd_1'))
    .toEqual({ ok: true, value: { dealId: 'd_1', query: 'lease' } });
});

test('a flag fills the property of the same name, kebab-cased, and a number flag is a number', () => {
  const result = build(filtered, ['--workstream', 'Tax', '--from', 'Lender A', '--page', '2'], {}, 'd_1');
  expect(result).toEqual({ ok: true, value: { deal: 'd_1', workstream: 'Tax', from: 'Lender A', page: 2 } });
});

test('a number flag that is not a number is refused', () => {
  expect(build(filtered, ['--page', 'two'], {}, 'd_1')).toMatchObject({
    ok: false, error: { kind: 'invalid', message: expect.stringContaining('--page') },
  });
});

test('a flag that is no property is refused and the valid flags are named', () => {
  const result = build(schemaOf('ListQuestions'), ['--colour', 'red'], {}, 'd_1');
  expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('--page') } });
  expect(JSON.stringify(result)).toContain('--colour');
});

test('positionals fill properties in order: one word each, the last quoted text last', () => {
  const spec = { positionals: ['questionId', 'response'] };
  expect(build(schemaOf('SetResponse'), ['q_1', 'the text'], spec, 'd_1')).toEqual({
    ok: true, value: { dealId: 'd_1', questionId: 'q_1', response: 'the text' },
  });
});

test('an array positional takes the words between the scalars around it', () => {
  expect(build(filtered, ['4', '9', '12', 'closed'], { positionals: ['ids', 'status'] }, 'd_1')).toEqual({
    ok: true, value: { deal: 'd_1', ids: ['4', '9', '12'], status: 'closed' },
  });
});

test('a word with no property to take it is refused', () => {
  expect(build(schemaOf('ListQuestions'), ['extra'], {}, 'd_1')).toMatchObject({
    ok: false, error: { message: expect.stringContaining('extra') },
  });
});

test('a flag the row presets is applied and a boolean flag sets true', () => {
  expect(build(filtered, ['--preview'], { flags: { status: 'open' } }, 'd_1')).toEqual({
    ok: true, value: { deal: 'd_1', status: 'open', preview: true },
  });
});

test('the boolean flag names come from the schemas', () => {
  expect(booleanFlagNames([filtered])).toEqual(new Set(['preview']));
});

const text = { type: 'string' };
const listAndGet = [
  { name: 'ListQuestions', inputSchema: { properties: { deal: text, page: { type: 'integer' } }, required: ['deal'] } },
  { name: 'GetQuestion', inputSchema: { properties: { deal: text, question: text }, required: ['deal', 'question'] } },
];
const positionals = { GetQuestion: ['question'] };

function choose(argv: string[]) {
  const parsed = parseArgv(argv, { booleans: names, short: {} });
  if (!parsed.ok) throw chained(parsed.error.message, parsed.error);
  return chooseRequest(listAndGet, parsed.value, positionals, {}, 'd_1');
}

test('with no word the list entry is chosen and with an id the read of one is chosen', () => {
  expect(choose([])).toEqual({ ok: true, value: { name: 'ListQuestions', input: { deal: 'd_1' } } });
  expect(choose(['12'])).toEqual({ ok: true, value: { name: 'GetQuestion', input: { deal: 'd_1', question: '12' } } });
});

test('when no entry takes the words the last refusal is returned', () => {
  expect(choose(['1', '2'])).toMatchObject({ ok: false, error: { message: expect.stringContaining('"2"') } });
});

test('a secret property is never a flag, so a key cannot be typed into the command line', () => {
  const login = { properties: { key: text }, required: ['key'] };
  expect(allowedFlagNames([login])).toEqual(new Set());
  expect(build(login, ['--key', 'sk-secret'])).toMatchObject({ ok: false });
});

test('the allowed flags are the properties of the entries, kebab-cased, without the deal slot', () => {
  expect(allowedFlagNames([filtered, schemaOf('SearchDeal')])).toEqual(
    new Set(['status', 'workstream', 'from', 'page', 'preview', 'ids', 'query']),
  );
});

test('a schema with anyOf choices takes the flags of every choice, and JSON text is taken as JSON', () => {
  const schema = {
    type: 'object',
    anyOf: [{ properties: { path: { type: 'string' } } }, { properties: { folders: { type: 'array' } } }],
    properties: { deal: { type: 'string' } },
  };
  const flags = new Map([['path', ['/tmp/a.xlsx']], ['folders', ['[]']]]);
  const parsed = { words: [], flags, booleans: new Set<string>() };
  expect(buildInput(schema, parsed, {}, 'd_1')).toEqual({
    ok: true, value: { deal: 'd_1', path: '/tmp/a.xlsx', folders: [] },
  });
});

test('bulk status turns each typed id into a set entry with the status given', () => {
  const schema = { properties: { dealId: { type: 'string' }, set: { type: 'array' } }, required: ['dealId', 'set'] };
  const parsed = { words: ['q1', 'q2'], flags: new Map(), booleans: new Set<string>() };
  const entries = [{ name: 'SetQuestionsStatus', inputSchema: schema }];
  const built = chooseRequest(entries, parsed, {}, { status: 'closed' }, 'd_1');
  expect(built).toEqual({
    ok: true,
    value: { name: 'SetQuestionsStatus', input: { dealId: 'd_1', set: [
      { questionId: 'q1', status: 'closed' }, { questionId: 'q2', status: 'closed' },
    ] } },
  });
});

test('an explicit false is kept, and a flag also given by words is refused', () => {
  const schema = { properties: { on: { type: 'boolean' }, text: { type: 'string' } } };
  const off = { words: [], flags: new Map([['on', ['false']]]), booleans: new Set<string>() };
  expect(buildInput(schema, off)).toEqual({ ok: true, value: { on: false } });
  const twice = { words: ['a'], flags: new Map([['text', ['b']]]), booleans: new Set<string>() };
  expect(buildInput(schema, twice, { positionals: ['text'] })).toMatchObject({ ok: false });
});

test('a preset that names an array property takes the typed words as its values (enable items)', () => {
  const parsed = parseArgv(['i_1', 'i_2'], { booleans: names, short: {} });
  if (!parsed.ok) throw new Error('parse');
  const result = chooseRequest(
    [{ name: 'SetItemsOff', inputSchema: schemaOf('SetItemsOff') }], parsed.value, {}, { on: 'true' }, 'd_1',
  );
  expect(result).toEqual({ ok: true, value: { name: 'SetItemsOff', input: { dealId: 'd_1', on: ['i_1', 'i_2'] } } });
});

test('typed ids and an explicit --set are refused together, never one silently dropped', () => {
  const parsed = parseArgv(['q_1', '--status', 'open', '--set', '[{"questionId":"q_2","status":"closed"}]'], {
    booleans: names, short: {},
  });
  if (!parsed.ok) throw new Error('parse');
  const entries = [{ name: 'SetQuestionsStatus', inputSchema: schemaOf('SetQuestionsStatus') }];
  expect(chooseRequest(entries, parsed.value, {}, {}, 'd_1')).toMatchObject({
    ok: false, error: { message: expect.stringContaining('--set') },
  });
});

test('an object flag whose schema is an anyOf is sent as an object, and integer lists as numbers', () => {
  const reading = '{"source":{"kind":"paste","text":"One"},"reads":[]}';
  const review = build(schemaOf('ReviewChecklistImport'), ['--reading', reading, '--layer', 'broad']);
  expect(review).toMatchObject({ ok: true, value: { reading: JSON.parse(reading) } });
  const preview = build(schemaOf('PreviewChecklistImport'), ['--bring-in', '2', '--bring-in', '[3, 4]']);
  expect(preview).toMatchObject({ ok: true, value: { bringIn: [2, 3, 4] } });
  expect(build(schemaOf('PreviewChecklistImport'), ['--bring-in', 'x'])).toMatchObject({ ok: false });
});

test('undo imports takes the checklist handle as one word', () => {
  const parsed = parseArgv(['h_1,h_2'], { booleans: names, short: {} });
  if (!parsed.ok) throw new Error('parse');
  const entries = [{ name: 'UndoChecklistImport', inputSchema: schemaOf('UndoChecklistImport') }];
  const result = chooseRequest(entries, parsed.value, { UndoChecklistImport: ['handle'] }, {});
  expect(result).toEqual({ ok: true, value: { name: 'UndoChecklistImport', input: { handle: 'h_1,h_2' } } });
});

test('a list of numbers refuses JSON values that are not numbers', () => {
  expect(build(schemaOf('PreviewChecklistImport'), ['--bring-in', '[null,true]'])).toMatchObject({ ok: false });
});

test('JSON strings are not numbers in a number list, though typed text is', () => {
  expect(build(schemaOf('PreviewChecklistImport'), ['--bring-in', '["1"]'])).toMatchObject({ ok: false });
  expect(build(schemaOf('PreviewChecklistImport'), ['--bring-in', '1'])).toMatchObject({ ok: true });
});

test('a flag may supply a positional property the words leave out', () => {
  const entries = [{ name: 'SetResponse', inputSchema: schemaOf('SetResponse') }];
  const parsed = parseArgv(['q_1', '--response', 'Answer'], { booleans: names, short: {} });
  if (!parsed.ok) throw new Error('parse');
  const spec = { SetResponse: ['questionId', 'response'] };
  expect(chooseRequest(entries, parsed.value, spec, {}, 'd_1')).toMatchObject({
    ok: true, value: { input: { questionId: 'q_1', response: 'Answer' } },
  });
  const bare = parseArgv(['q_1'], { booleans: names, short: {} });
  if (!bare.ok) throw new Error('parse');
  expect(chooseRequest(entries, bare.value, spec, {}, 'd_1')).toMatchObject({ ok: false });
});

test('mark questions --seen takes the question ids as words', () => {
  const parsed = parseArgv(['q_1', 'q_2'], { booleans: names, short: {} });
  if (!parsed.ok) throw new Error('parse');
  const entries = [{ name: 'MarkQuestionsSeen', inputSchema: schemaOf('MarkQuestionsSeen') }];
  const result = chooseRequest(entries, parsed.value, { MarkQuestionsSeen: ['questions'] }, {}, 'd_1');
  expect(result).toMatchObject({ ok: true, value: { input: { dealId: 'd_1', questions: ['q_1', 'q_2'] } } });
});

test('a workstream flag is accepted for question creation', () => {
  expect(build(schemaOf('CreateQuestion'), ['--text', 'Which permit applies?', '--workstream', 'Tax'], {}, 'd_1'))
    .toEqual({ ok: true, value: { dealId: 'd_1', text: 'Which permit applies?', workstream: 'Tax' } });
});

test('a checklist ask origin is read as a JSON object', () => {
  const origin = { kind: 'checklist', itemId: 'direct' };
  const argv = ['--text', 'Which permit applies?', '--ask-origin', JSON.stringify(origin)];
  expect(build(schemaOf('CreateQuestion'), argv, {}, 'd_1')).toEqual({
    ok: true, value: { dealId: 'd_1', text: 'Which permit applies?', askOrigin: origin },
  });
});

test('a typed word for a number property is a number, and one that is not a number is refused', () => {
  const spec = { positionals: ['noticeId'] };
  expect(build(schemaOf('DismissNotice'), ['12'], spec)).toEqual({ ok: true, value: { noticeId: 12 } });
  expect(build(schemaOf('DismissNotice'), ['twelve'], spec)).toMatchObject({ ok: false });
  // a number too long to be exact is refused, never rounded onto a different record
  expect(build(schemaOf('DismissNotice'), ['3.00000000000000001'], spec)).toMatchObject({ ok: false });
  expect(build(filtered, ['--page', '2.0000000000000000001'], {}, 'd_1')).toMatchObject({ ok: false });
});

test('an object flag never takes only the first object from a supplied array', () => {
  const schema = { properties: { range: { type: 'object' } } };
  expect(build(schema, ['--range', '[{"start":1},{"start":2}]'])).toMatchObject({
    ok: false, error: { message: expect.stringContaining('--range') },
  });
});

test('remove issues takes the displayed list number as a numeric positional', () => {
  const parsed = parseArgv(['7'], { booleans: names, short: {} });
  if (!parsed.ok) throw new Error('parse');
  const entries = [{ name: 'RemoveIssuesList', inputSchema: schemaOf('RemoveIssuesList') }];
  expect(chooseRequest(entries, parsed.value, POSITIONALS, {}, 'd_1')).toMatchObject({
    ok: true, value: { input: { list: 7 } },
  });
});

test('a positional integer is validated once', () => {
  const integer = vi.spyOn(Number, 'isInteger');
  try {
    const result = build(filtered, ['321'], { positionals: ['page'] });
    const checks = integer.mock.calls.filter(([value]) => value === 321);
    expect(result).toEqual({ ok: true, value: { page: 321 } });
    expect(checks).toHaveLength(1);
  } finally {
    integer.mockRestore();
  }
});
