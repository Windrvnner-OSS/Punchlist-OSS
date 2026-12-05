// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import type { ConfirmationAnswer } from '../../src/app/actionConfirmation';
import type { ActionOutcome, CatalogRequest } from '../../src/app/dispatchCatalog';
import type { EntryDescription } from '../../src/cli/help';
import { run, type CatalogClient } from '../../src/cli/main';
import type { TypedRow } from '../../src/cli/resolve';
import { fail, invalid, notFound, ok, unavailable, type Failure, type Result } from '../../src/domain/result';

const text = { type: 'string' };
const entry = (name: string, properties: object, required: string[] = []): EntryDescription => ({
  name, description: `${name} does its work`, inputSchema: { type: 'object', properties, required },
});
const descriptions = [
  entry('ListDeals', { page: { type: 'integer' } }),
  entry('GetDeal', { deal: text }, ['deal']),
  entry('ListQuestions', { deal: text, page: { type: 'integer' }, from: text }, ['deal']),
  entry('DeleteQuestion', { dealId: text, questionId: text }, ['dealId', 'questionId']),
  entry('DeleteDeal', { dealId: text }, ['dealId']),
  entry('SignIn', { key: text }, ['key']),
  entry('Join', { dealId: text, on: { type: 'boolean' } }, ['dealId']),
  entry('EditThing', { dealId: text, findingId: text, base: { type: 'object' } }, ['dealId', 'findingId']),
  entry('AttachSelectedFile', { dealId: text }, ['dealId']),
  entry('Undo', { opId: text }, ['opId']),
  { name: 'DealInAnyOf', description: 'x', inputSchema: { anyOf: [{ type: 'object', properties: { deal: text } }] } },
  entry('PreviewIssuesList', { path: text }, ['path']),
  entry('OptionalDeal', { dealId: text }),
  entry('DealStat', { dealId: text }, ['dealId']),
  entry('AppStat', {}),
  entry('AskThing', { dealId: text, allDeals: { type: 'boolean' }, chat: text, message: text }),
  entry('LogRetry', {}),
  entry('ElsewhereRetry', { retry: text }),
  entry('Enable', { dealId: text, on: { type: 'array' } }, ['dealId']),
];
const rows: TypedRow[] = [
  { name: 'deals', aliases: ['deal'], entries: ['ListDeals', 'GetDeal'] },
  { name: 'questions', aliases: ['question'], entries: ['ListQuestions'] },
  {
    name: 'questions by',
    aliases: [],
    entries: ['ListQuestions', 'DeleteQuestion'],
    by: [
      { entry: 'DeleteQuestion', when: { ids: 'one' } },
      { entry: 'ListQuestions', when: { flag: 'preview' } },
      { entry: 'ListQuestions' },
    ],
  },
  { name: 'delete questions', aliases: ['delete question'], entries: ['DeleteQuestion'] },
  { name: 'delete deals', aliases: ['delete deal'], entries: ['DeleteDeal'] },
  { name: 'login', aliases: [], entries: ['SignIn'] },
  { name: 'join', aliases: [], entries: ['Join'] },
  { name: 'enable', aliases: [], entries: ['Enable'] },
  {
    name: 'log', aliases: [], entries: ['AskThing', 'LogRetry'],
    by: [{ entry: 'LogRetry', when: { flag: 'retry' } }, { entry: 'AskThing' }],
  },
  {
    name: 'stat', aliases: [], entries: ['DealStat', 'AppStat'],
    by: [{ entry: 'DealStat', when: { flag: 'deal' } }, { entry: 'AppStat' }],
  },
  { name: 'ask', aliases: [], entries: ['AskThing'] },
  { name: 'import issues', aliases: [], entries: ['PreviewIssuesList'] },
  { name: 'optional', aliases: [], entries: ['OptionalDeal'] },
  { name: 'anyof', aliases: [], entries: ['DealInAnyOf'] },
  { name: 'undo', aliases: [], entries: ['Undo'] },
  { name: 'add docs', aliases: [], entries: ['AttachSelectedFile'] },
  { name: 'edit', aliases: [], entries: ['EditThing'] },
  { name: 'open', aliases: [], entries: ['OpenDeal'], planned: true },
];
const positionals = { Undo: ['opId'], GetDeal: ['deal'], DeleteDeal: ['dealId'], DeleteQuestion: ['questionId'] };
const deals = [
  { id: 'd_a', name: 'Project Atlas' }, { id: 'd_b', name: 'Project Atlas Holdings' },
  ...Array.from({ length: 58 }, (_, at) => ({ id: `d_${at}`, name: `Project ${at}` })),
];
const action = (data: unknown): Result<ActionOutcome> => ok({ kind: 'action', data });
const emptyPage = action({ items: [], page: 1, pages: 1, total: 0 });
const dealPage = (page: number) => action({
  items: deals.slice((page - 1) * 25, page * 25), page, pages: 3, total: deals.length,
});

interface Options {
  tty?: boolean;
  stdin?: string;
  reply?: (request: CatalogRequest) => Result<ActionOutcome> | undefined;
  confirm?: (receipt: string, answer: ConfirmationAnswer) => Result<ActionOutcome>;
}

function setup(options: Options = {}) {
  const calls: CatalogRequest[] = [];
  const staged: { name: string; size: number }[] = [];
  const confirms: { receipt: string; answer: ConfirmationAnswer }[] = [];
  const stdin = Object.assign(new PassThrough(), { isTTY: options.tty ?? false, setRawMode: () => stdin });
  if (options.stdin !== undefined) stdin.end(options.stdin);
  const out: string[] = [];
  const err: string[] = [];
  const stdout = new PassThrough().on('data', (chunk) => out.push(String(chunk)));
  const stderr = new PassThrough().on('data', (chunk) => err.push(String(chunk)));
  const client: CatalogClient = {
    async dispatch(request) {
      calls.push(request);
      const given = options.reply?.(request);
      if (given) return given;
      if (request.name === 'ListDeals') return dealPage((request.input as { page: number }).page);
      return emptyPage;
    },
    async stageFile({ name, bytes }) {
      staged.push({ name, size: bytes.length });
      return ok({ fileGrant: 'grant_1' });
    },
    async confirm(receipt, answer) {
      confirms.push({ receipt, answer });
      return options.confirm?.(receipt, answer) ?? ok({ kind: 'command', opId: 'op_1' });
    },
  };
  const home = mkdtempSync(path.join(tmpdir(), 'cli-main-'));
  const go = (...argv: string[]) => run({
    argv, home, pageSize: 25, rows, descriptions, positionals,
    io: { stdin, stdout, stderr }, connect: async () => ok(client),
  });
  const wrote = (name: string) => calls.filter((call) => call.name === name);
  return { go, calls, confirms, out, err, home, wrote, staged };
}

test('a list runs against the deal named by number and prints the envelope with its label', async () => {
  const { go, calls, out } = setup();
  expect(await go('questions', '--deal', '1', '--format', 'json')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'ListQuestions', input: { deal: 'd_a' } });
  expect(JSON.parse(out.join(''))).toMatchObject({
    ok: true, command: 'questions', deal: { number: 1, name: 'Project Atlas', id: 'd_a' },
  });
});

test('a deal-scoped command with no deal says how to choose one and sends nothing', async () => {
  const { go, err, wrote } = setup();
  expect(await go('questions')).toBe(2);
  expect(err.join('')).toContain('pass --deal <number or name> or run `punchlist open <deal>`');
  expect(wrote('ListQuestions')).toHaveLength(0);
});

test('deals pages like any list, with each deal numbered by its place in the whole list', async () => {
  const { go, out, wrote } = setup();
  expect(await go('deals', '--page', '2')).toBe(0);
  expect(wrote('ListDeals').at(-1)?.input).toEqual({ page: 2 });
  const text = out.join('');
  expect(text).toContain('number=26 id=d_23');
  expect(text).toContain('Page 2 of 3 (60 in all)');
});

test('open takes a list number, saves the id, and later commands use it', async () => {
  const { go, calls, home } = setup();
  expect(await go('open', '2')).toBe(0);
  expect(JSON.parse(readFileSync(path.join(home, 'cli.json'), 'utf8'))).toMatchObject({ deal: 'd_b' });
  expect(await go('questions')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'ListQuestions', input: { deal: 'd_b' } });
});

test('open takes a name through the host resolver, so a shared name is refused with its matches', async () => {
  const ambiguous: Failure = {
    kind: 'rejected', reason: 'ambiguous', message: 'More than one deal', matches: [{ id: 'd_a', name: 'A' }],
  };
  const reply = (request: CatalogRequest) => request.name === 'GetDeal' ? fail(ambiguous) : undefined;
  const { go, err, home } = setup({ reply });
  expect(await go('open', 'Project Atlas')).toBe(1);
  expect(err.join('')).toContain('More than one deal');
  expect(readdirSync(home)).toEqual([]);
});

test('open with a number outside the list is refused and is never read as a name', async () => {
  const { go, err, wrote } = setup();
  expect(await go('open', '99')).toBe(1);
  expect(err.join('')).toContain('no deal number 99');
  expect(wrote('GetDeal')).toHaveLength(0);
});

test('open replaces a damaged state file and a failed save is reported', async () => {
  const { go, home } = setup();
  writeFileSync(path.join(home, 'cli.json'), '{"deal":17}');
  expect(await go('questions')).toBe(1);
  expect(await go('open', '1')).toBe(0);
  expect(JSON.parse(readFileSync(path.join(home, 'cli.json'), 'utf8'))).toMatchObject({ deal: 'd_a' });
  const blocked = setup();
  mkdirSync(path.join(blocked.home, 'cli.json'));
  expect(await blocked.go('open', '1')).toBe(1);
  expect(blocked.err.join('')).toContain('cli.json could not be saved');
});

test('a damaged state file does not block commands that need no deal', async () => {
  const { go, home, confirms } = setup({ stdin: 'sk-1\n' });
  writeFileSync(path.join(home, 'cli.json'), '{nope');
  expect(await go('login')).toBe(0);
  expect(await go('--approve', 'R1')).toBe(0);
  expect(confirms).toHaveLength(1);
});

test('--approve confirms the receipt it names, and says what to do when the receipt is gone', async () => {
  const { go, confirms, wrote } = setup();
  expect(await go('--approve', 'R1')).toBe(0);
  expect(confirms).toEqual([{ receipt: 'R1', answer: { kind: 'approve' } }]);
  expect(wrote('DeleteQuestion')).toHaveLength(0);
  const stale = setup({ confirm: () => fail(notFound('Confirmation is no longer available')) });
  expect(await stale.go('--approve', 'R1')).toBe(1);
  expect(stale.err.join('')).toContain('without --approve');
});

test('a big action with no terminal prints the receipt and exits 3', async () => {
  const preview = (request: CatalogRequest): Result<ActionOutcome> | undefined => request.name === 'DeleteQuestion'
    ? ok({ kind: 'confirmation', receipt: 'R9', stage: 'approve', affected: [] }) : undefined;
  const { go, wrote, out } = setup({ reply: preview });
  expect(await go('delete', 'questions', 'q_1', '--deal', '2', '--format', 'json')).toBe(3);
  expect(wrote('DeleteQuestion').at(-1)?.input).toEqual({ dealId: 'd_b', questionId: 'q_1' });
  expect(out.join('')).toContain('--approve R9');
});

test('deleting a deal is refused with no terminal, as JSON, and nothing is sent', async () => {
  const { go, wrote, err, out } = setup();
  expect(await go('delete', 'deals', '2')).toBe(1);
  expect(err.join('')).toContain('needs you at a terminal');
  expect(await go('delete', 'deals', '2', '--format', 'json')).toBe(1);
  expect(JSON.parse(out.join('')).ok).toBe(false);
  expect(wrote('DeleteDeal')).toHaveLength(0);
});

test('at a terminal a deal delete is answered stage by stage on one connection, with no Undo offered', async () => {
  const stage = (name: 'typeDealName' | 'deleteFinal', receipt: string): Result<ActionOutcome> =>
    ok({ kind: 'confirmation', receipt, stage: name, affected: [] });
  const confirm = (receipt: string): Result<ActionOutcome> =>
    receipt === 'R1' ? stage('deleteFinal', 'R2') : ok({ kind: 'command', opId: 'op_9' });
  const reply = (request: CatalogRequest) => request.name === 'DeleteDeal' ? stage('typeDealName', 'R1') : undefined;
  const { go, confirms, out } = setup({ tty: true, stdin: 'Project Atlas Holdings\ny\n', reply, confirm });
  expect(await go('delete', 'deals', '2')).toBe(0);
  expect(confirms).toEqual([
    { receipt: 'R1', answer: { kind: 'typeName', name: 'Project Atlas Holdings' } },
    { receipt: 'R2', answer: { kind: 'approve' } },
  ]);
  expect(out.join('')).not.toContain('undo');
});

test('login reads the key from the pipe, prompts on stderr, and prints it nowhere, even in a refusal', async () => {
  const { go, calls, out, err, home } = setup({ stdin: 'sk-secret-123\n' });
  expect(await go('login', '--format', 'json')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'SignIn', input: { key: 'sk-secret-123' } });
  expect(JSON.parse(out.join('')).ok).toBe(true);
  expect(out.join('') + err.join('')).not.toContain('sk-secret-123');
  for (const file of readdirSync(home)) expect(readFileSync(path.join(home, file), 'utf8')).not.toContain('sk-secret');
  const refused = setup({
    stdin: 'sk-secret-456\n', reply: () => fail(invalid('The key sk-secret-456 was not accepted')),
  });
  expect(await refused.go('login', '--format', 'json')).toBe(1);
  expect(refused.out.join('') + refused.err.join('')).not.toContain('sk-secret-456');
  expect(refused.out.join('')).toContain('not accepted');
});

test('what cannot be understood is a usage error and sends nothing', async () => {
  const cases = [
    ['questions', '--help', '--bogus=x'], ['deals', '--bogus=x'], ['login', '--key', 'dummy'],
    ['questions', '--bogus', 'x', '--deal', '1'], ['questions', '--format', 'xml'], ['questions', '--deal'],
    ['questions', '--from', '--deal', '1'],
  ];
  for (const argv of cases) {
    const { go, calls } = setup();
    expect(await go(...argv), argv.join(' ')).toBe(2);
    expect(calls, argv.join(' ')).toEqual([]);
  }
});

test('with --format json a usage error is the error envelope too', async () => {
  const { go, out } = setup();
  expect(await go('nonsense', '--format', 'json')).toBe(2);
  expect(JSON.parse(out.join(''))).toMatchObject({ ok: false, error: { code: 'invalid' } });
  const flagless = setup();
  expect(await flagless.go('questions', '--from', '--format', 'json')).toBe(2);
  expect(JSON.parse(flagless.out.join('')).ok).toBe(false);
});

test('help prints without connecting for the top, a command, help <command>, and refuses an unknown one', async () => {
  const out: string[] = [];
  const err: string[] = [];
  const io = {
    stdin: new PassThrough(),
    stdout: new PassThrough().on('data', (chunk) => out.push(String(chunk))),
    stderr: new PassThrough().on('data', (chunk) => err.push(String(chunk))),
  };
  const never = () => { throw new Error('connected'); };
  const base = { home: '/nonexistent', pageSize: 25, rows, descriptions, positionals, io, connect: never as never };
  expect(await run({ ...base, argv: ['--help'] })).toBe(0);
  expect(out.join('')).toContain('open <deal>');
  out.length = 0;
  expect(await run({ ...base, argv: ['questions', '--help'] })).toBe(0);
  expect(out.join('')).toContain('Usage: punchlist questions');
  out.length = 0;
  expect(await run({ ...base, argv: ['help', 'questions'] })).toBe(0);
  expect(out.join('')).toContain('Usage: punchlist questions');
  expect(await run({ ...base, argv: ['help', 'nonsense'] })).toBe(2);
  expect(await run({ ...base, argv: ['nonsense'] })).toBe(2);
  expect(err.join('')).toContain('"nonsense" is not a command');
});

test('a host that cannot be reached is reported with what to do and exit 1', async () => {
  const err: string[] = [];
  const stderr = new PassThrough().on('data', (chunk) => err.push(String(chunk)));
  const io = { stdin: new PassThrough(), stdout: new PassThrough(), stderr };
  const connect = async () => unavailable('Saved settings, a Punchlist folder and LibreOffice are required.');
  const base = { home: '/nonexistent', pageSize: 25, rows, descriptions, positionals, io, connect };
  expect(await run({ ...base, argv: ['deals'] })).toBe(1);
  expect(err.join('')).toContain('LibreOffice are required');
});

test('a flag with no command is a usage error, not the help page', async () => {
  const { go, err } = setup();
  expect(await go('--bogus=x')).toBe(2);
  expect(err.join('')).toContain('Unknown flag --bogus');
});

test('--approve with a command is refused, since the receipt alone names the action', async () => {
  const { go, confirms } = setup();
  expect(await go('deals', '--approve', 'R1')).toBe(2);
  expect(confirms).toEqual([]);
});

test('--base is sent with the write, and must be a whole number', async () => {
  const { go, wrote } = setup();
  expect(await go('delete', 'questions', 'q1', '--deal', '1', '--base', '4')).toBe(0);
  expect(wrote('DeleteQuestion')[0].base).toBe(4);
  expect(await go('delete', 'questions', 'q1', '--deal', '1', '--base', 'x')).toBe(2);
});

test('a typed name with picks runs the entry its words and flags fit', async () => {
  const { go, calls } = setup();
  expect(await go('questions', 'by', '--deal', '1')).toBe(0);
  expect(calls.at(-1)?.name).toBe('ListQuestions');
  expect(await go('questions', 'by', 'q1', '--deal', '1')).toBe(0);
  expect(calls.at(-1)?.name).toBe('DeleteQuestion');
});

test('a flag that only selects the entry is accepted, and --help beats --approve', async () => {
  const { go, calls, confirms } = setup();
  expect(await go('questions', 'by', '--preview', '--deal', '1')).toBe(0);
  expect(calls.at(-1)?.name).toBe('ListQuestions');
  expect(await go('--approve', 'R1', '--help')).toBe(0);
  expect(confirms).toEqual([]);
});

test('the last --format wins, for the receipt style as for the answer', async () => {
  const { go, out } = setup();
  expect(await go('questions', '--deal', '1', '--format', 'text', '--format', 'json')).toBe(0);
  expect(JSON.parse(out.join('')).ok).toBe(true);
});

test('a flag that is on or off for one command and a list for another is read by the command typed', async () => {
  const { go, wrote } = setup();
  expect(await go('enable', '--deal', '1', '--on=item_1')).toBe(0);
  expect(wrote('Enable')[0].input).toMatchObject({ on: ['item_1'] });
  expect(await go('join', '--deal', '1', '--on=false')).toBe(0);
  expect(wrote('Join')[0].input).toMatchObject({ on: false });
});

test('--approve with --deal or --base is refused, never half applied', async () => {
  const { go, confirms } = setup();
  expect(await go('--approve', 'R1', '--deal', 'd_a')).toBe(2);
  expect(await go('--approve', 'R1', '--base', '999')).toBe(2);
  expect(confirms).toHaveLength(0);
});

test('a valued flag typed before the command is not mistaken for a boolean of another command', async () => {
  const { go, calls } = setup();
  expect(await go('--on', 'i_1', 'enable', '--deal', '1')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'Enable', input: { dealId: 'd_a', on: ['i_1'] } });
});

test('an entry with its own base input takes --base as that input, not as a revision', async () => {
  const { go, calls } = setup();
  const snapshot = '{"title":"Old"}';
  expect(await go('edit', '--deal', '1', '--finding-id', 'f_1', '--base', snapshot)).toBe(0);
  const input = { dealId: 'd_a', findingId: 'f_1', base: { title: 'Old' } };
  expect(calls.at(-1)).toEqual({ name: 'EditThing', input });
});

test('--file stages the file with the host and sends its grant with the request', async () => {
  const { go, calls, staged, home } = setup();
  const file = path.join(home, 'plan.pdf');
  writeFileSync(file, 'pdf bytes');
  expect(await go('add', 'docs', '--deal', '1', '--file', file)).toBe(0);
  expect(staged).toEqual([{ name: 'plan.pdf', size: 9 }]);
  expect(calls.at(-1)).toEqual({ name: 'AttachSelectedFile', input: { dealId: 'd_a' }, fileGrant: 'grant_1' });
});

test('a file command asks for --file when none is given, and a command with no file refuses it', async () => {
  const { go, err, wrote, staged, home } = setup();
  expect(await go('add', 'docs', '--deal', '1')).toBe(2);
  expect(err.join('')).toContain('--file');
  expect(wrote('AttachSelectedFile')).toHaveLength(0);
  const file = path.join(home, 'x.txt');
  writeFileSync(file, 'x');
  expect(await go('questions', '--deal', '1', '--file', file)).toBe(2);
  expect(staged).toHaveLength(0);
  expect(await go('add', 'docs', '--deal', '1', '--file', file + '.missing')).toBe(1);
});

test('arguments a command cannot use are refused instead of ignored', async () => {
  const { go, calls, confirms, home } = setup();
  const file = path.join(home, 'a.txt');
  writeFileSync(file, 'a');
  expect(await go('--approve', 'R1', '--file', file)).toBe(2);
  expect(await go('open', '1', 'extra')).toBe(2);
  expect(await go('open', '1', '--base', '3')).toBe(2);
  expect(await go('undo', 'op_1', '--deal', '1')).toBe(2);
  expect(confirms).toHaveLength(0);
  expect(calls.filter((call) => call.name !== 'ListDeals')).toHaveLength(0);
});

test('a deal slot inside an anyOf is filled from the opened deal', async () => {
  const { go, calls } = setup();
  expect(await go('anyof', '--deal', '1')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'DealInAnyOf', input: { deal: 'd_a' } });
});

test('--file and --path naming different files are refused, and a false selector selects nothing', async () => {
  const { go, staged, home } = setup();
  const file = path.join(home, 'a.txt');
  writeFileSync(file, 'a');
  expect(await go('add', 'docs', '--deal', '1', '--file', file, '--path', 'other.txt')).toBe(2);
  expect(staged).toHaveLength(0);
  expect(await go('questions', '--deal', '1', '--preview=false')).toBe(0);
});

test('login and open take no stray arguments, and --deal is refused where no deal applies', async () => {
  const { go, calls } = setup({ stdin: 'sk-1\n' });
  expect(await go('login', 'extra')).toBe(2);
  expect(await go('login', '--deal', '1')).toBe(2);
  expect(await go('open', '1', '--deal', '2')).toBe(2);
  expect(await go('undo', 'op_1', '--deal', '1')).toBe(2);
  expect(calls.filter((call) => call.name === 'SignIn' || call.name === 'Undo')).toHaveLength(0);
});

test('an issues-list file is staged before it is dispatched, with --file or --path', async () => {
  const { go, calls, staged, home } = setup();
  const file = path.join(home, 'issues.xlsx');
  writeFileSync(file, 'x');
  expect(await go('import', 'issues', '--file', file)).toBe(0);
  expect(await go('import', 'issues', '--path', file)).toBe(0);
  expect(staged).toHaveLength(2);
  expect(calls.at(-1)).toMatchObject({ name: 'PreviewIssuesList', fileGrant: 'grant_1' });
});

test('a command whose deal is optional runs with no deal chosen', async () => {
  const { go, calls } = setup();
  expect(await go('optional')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'OptionalDeal', input: {} });
});

test('--deal picks the deal entry of a name that also has an app entry, and -s names a chat', async () => {
  const { go, calls } = setup();
  expect(await go('stat', '--deal', '1')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'DealStat', input: { dealId: 'd_a' } });
  expect(await go('stat')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'AppStat', input: {} });
  expect(await go('ask', '--deal', '1', '-s', '3', '--message', 'Continue')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'AskThing', input: { dealId: 'd_a', chat: '3', message: 'Continue' } });
});

test('an all-deals question does not pick up the opened deal', async () => {
  const { go, calls } = setup();
  expect(await go('open', '1')).toBe(0);
  expect(await go('ask', '--all-deals', '--message', 'What changed?')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'AskThing', input: { allDeals: true, message: 'What changed?' } });
});

test('a selector flag is judged against its own command only, not every command in the catalog', async () => {
  const { go, calls } = setup();
  expect(await go('log', '--retry')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'LogRetry', input: {} });
});
