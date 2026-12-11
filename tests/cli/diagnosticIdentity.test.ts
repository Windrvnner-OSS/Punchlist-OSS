// @vitest-environment node
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { pickQuestion } from '../../src/app/actions/readQuestions';
import type { CatalogRequest } from '../../src/app/dispatchCatalog';
import { describeCatalog } from '../../src/app/catalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { POSITIONALS } from '../../src/cli/positionals';
import { EXIT } from '../../src/cli/output';
import type { Question } from '../../src/domain/model';
import { fail, ok, rejected } from '../../src/domain/result';
import { action, setup } from './runnerHarness';

const formats = ['text', 'json'] as const;
const catalog = { rows: TYPED_NAMES, descriptions: describeCatalog(), positionals: POSITIONALS };
const deal = ['--deal', '1'];

function expectDetails(cli: ReturnType<typeof setup>, format: typeof formats[number], details: object) {
  if (format === 'json') {
    expect(JSON.parse(cli.out.join('')).error).toMatchObject(details);
    return;
  }
  for (const [key, value] of Object.entries(details)) {
    const shown = typeof value === 'string' ? value : JSON.stringify(value);
    expect(cli.err.join('').split('\n')).toContain(`${key}: ${shown}`);
  }
}

const kept = [{ id: 'q_kept', copy: 'version-a' }, { id: 'q_tail', copy: 'version-b' }];
const primary = [{ id: 'q_first' }, { id: 'q_last' }];
const questionCases = [
  { scenario: 'missing read shape', code: 'invalid', active: true },
  { scenario: 'active missing result', code: 'notFound', active: true, live: [] },
  { scenario: 'active ambiguity', code: 'rejected', active: true, live: primary, matches: primary },
  { scenario: 'missing list shape', code: 'invalid', malformed: true, matches: [] },
  { scenario: 'missing result', code: 'notFound', copy: 'version-c', matches: kept },
  { scenario: 'kept-only', code: 'rejected', matches: kept },
  { scenario: 'ambiguous across pages', code: 'rejected', matches: [primary[0], ...kept, primary[1]] },
];

function deletedRows(ambiguous: boolean) {
  const row = (number: string, match: { id: string; copy?: string }) => ({ kind: 'question', number, ...match });
  const unrelated = Array.from({ length: 321 }, (_, index) =>
    row(String(index + 20), { id: `q_unrelated_${index}` }));
  return [
    ...(ambiguous ? [row('4', primary[0])] : []),
    row('4', kept[0]),
    ...unrelated,
    row('4', kept[1]),
    ...(ambiguous ? [row('4', primary[1])] : []),
  ];
}

function questionReply(fixture: typeof questionCases[number]) {
  const rows = deletedRows(fixture.scenario === 'ambiguous across pages');
  return ({ name, input }: CatalogRequest) => {
    if (name === 'GetQuestion') return readQuestion(fixture.live);
    if (name !== 'Deleted') return undefined;
    if (fixture.malformed) return ok({ kind: 'command', opId: 'op_1' } as const);
    const { page } = input as { page: number };
    return action({ items: rows.slice((page - 1) * 25, page * 25), page, pages: 13, total: rows.length });
  };
}

function readQuestion(live?: { id: string }[]) {
  if (!live) return action({});
  const chosen = pickQuestion(live.map(({ id }) => ({ id, n: 4 }) as Question), '4');
  return chosen.ok ? action(chosen.value) : chosen;
}

const formattedCases = questionCases.flatMap((fixture) => formats.map((format) => ({ ...fixture, format })));

test.each(formattedCases)('C3 question lookup preserves reference and copies ($scenario, $format)', async (fixture) => {
  const { active, code, matches, copy, format } = fixture;
  const cli = setup({ ...catalog, reply: questionReply(fixture) });
  const command = active ? ['delete', 'questions', '4'] : ['restore', 'questions', '4'];
  expect(await cli.go(...command, ...deal, ...(copy ? ['--copy', copy] : []), '--format', format)).toBe(EXIT.failed);
  expectDetails(cli, format, {
    code, deal: 'd_a', questionNumber: 4, ...(copy ? { copy } : {}), ...(matches ? { questionMatches: matches } : {}),
  });
  const error = (format === 'json' ? cli.out : cli.err).join('');
  expect(error).not.toMatch(/recordId/);
  expect(cli.wrote(active ? 'DeleteQuestion' : 'RestoreQuestion')).toHaveLength(0);
});

test('C3 question lookup keeps the number on a direct missing read', async () => {
  const cli = setup({
    ...catalog,
    reply: ({ name }) => {
      if (name !== 'GetQuestion') return undefined;
      const result = pickQuestion([], '4');
      return result.ok ? action(result.value) : result;
    },
  });
  expect(await cli.go('questions', '4', ...deal, '--format', 'json')).toBe(EXIT.failed);
  expectDetails(cli, 'json', { code: 'notFound', questionNumber: 4 });
  expect(JSON.parse(cli.out.join('')).error).not.toHaveProperty('recordId');
});

const editCases = [
  { scenario: 'no fields', args: [], code: 'invalid', exit: EXIT.usage, message: 'Supply at least one' },
  { scenario: 'bad body', args: ['--body', '[42]'], code: 'invalid', exit: EXIT.usage, message: '--body needs' },
  {
    scenario: 'missing snapshot', args: ['--title', 'Access'], code: 'rejected',
    exit: EXIT.failed, message: 'The finding read did not return',
  },
  {
    scenario: 'bad base', args: ['--title', 'Access', '--base', '{}'], code: 'invalid',
    exit: EXIT.usage, message: '--base needs',
  },
];

test.each(editCases)('C3 finding edit names its target ($scenario)', async (fixture) => {
  const { scenario, args, code, exit, message } = fixture;
  for (const format of formats) {
    const cli = setup({ ...catalog, reply: ({ name }) => name === 'GetFinding' ? action(null) : undefined });
    expect(await cli.go('edit', 'findings', ...deal, '--finding-id', 'f_easement', ...args, '--format', format))
      .toBe(exit);
    const output = (format === 'json' ? cli.out : cli.err).join('');
    const headline = format === 'json' ? JSON.parse(output).error.message : output;
    expect(headline).toContain(message);
    if (scenario !== 'no fields') expect(headline).toContain('"path"');
    expectDetails(cli, format, { code, dealId: 'd_a', findingId: 'f_easement' });
    expect(cli.wrote('EditFinding')).toHaveLength(0);
  }
});

test.each([
  { docId: 'doc_partial' },
  { doc: 'Executed terms.pdf' },
])('C3 partial attachment names file and returned id (%j)', async (partial) => {
  for (const format of formats) {
    const cli = setup({
      reply: ({ name }) => name === 'AttachChatFile'
        ? action({ ...partial, fileGrant: 'reply_secret', bytes: 'reply_bytes' }) : undefined,
    });
    const file = path.join(cli.home, 'Terms with spaces.pdf');
    writeFileSync(file, 'staged_bytes');
    expect(await cli.go('tell', ...deal, '--message', 'Summarize', '-f', file, '--format', format)).toBe(EXIT.failed);
    expectDetails(cli, format, { code: 'invalid', path: file, dealId: 'd_a', ...partial });
    const output = [...cli.out, ...cli.err].join('');
    expect(output).not.toMatch(/grant_1|reply_secret|reply_bytes|staged_bytes/);
    expect(cli.wrote('Chat')).toHaveLength(0);
  }
});

test.each(formats)('C3 ask names the path when the host refuses staging (%s)', async (format) => {
  const message = 'No more files may be staged';
  const cli = setup({ ...catalog, stageFile: async () => fail(rejected(message)) });
  const file = path.join(cli.home, 'Terms with spaces.pdf');
  writeFileSync(file, 'staged_bytes');
  expect(await cli.go('ask', ...deal, '--message', 'Summarize', '-f', file, '--format', format)).toBe(EXIT.failed);
  expect((format === 'json' ? cli.out : cli.err).join('')).toContain(message);
  expectDetails(cli, format, { code: 'rejected', path: file });
  expect(cli.wrote('AttachChatFile')).toHaveLength(0);
  expect(cli.wrote('Chat')).toHaveLength(0);
});
