// @vitest-environment node
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import type { CatalogDescription } from '../../src/app/catalog';
import type { ActionOutcome } from '../../src/app/dispatchCatalog';
import { run, type CatalogClient } from '../../src/cli/main';
import type { TypedRow } from '../../src/cli/resolve';
import { ok, unavailable, type Result } from '../../src/domain/result';

const text = { type: 'string' };
const describe_ = (name: string, properties: object, required: string[] = []): CatalogDescription => ({
  name, kind: 'action', description: `${name} does its work`, confirms: false,
  inputSchema: { type: 'object', properties, required },
});
const descriptions = [
  describe_('ListDeals', { page: { type: 'integer' } }),
  describe_('ListQuestions', { deal: text, page: { type: 'integer' } }, ['deal']),
  describe_('DeleteDeal', { dealId: text }, ['dealId']),
  describe_('SignIn', { key: text }, ['key']),
];
const rows: TypedRow[] = [
  { name: 'deals', aliases: ['deal'], entries: ['ListDeals'] },
  { name: 'questions', aliases: ['question'], entries: ['ListQuestions'] },
  { name: 'delete deals', aliases: ['delete deal'], entries: ['DeleteDeal'] },
  { name: 'login', aliases: [], entries: ['SignIn'] },
  { name: 'open', aliases: [], entries: ['ListDeals'] },
];
const positionals = { DeleteDeal: ['dealId'] };
const deals = [{ id: 'd_a', name: 'Project Atlas' }, { id: 'd_b', name: 'Project Atlas Holdings' }];
const action = (data: unknown): Result<ActionOutcome> => ok({ kind: 'action', data });

function setup(options: { tty?: boolean; stdin?: string; reply?: (name: string) => Result<ActionOutcome> } = {}) {
  const calls: { name: string; input: unknown }[] = [];
  const confirms: unknown[] = [];
  const stdin = Object.assign(new PassThrough(), { isTTY: options.tty ?? false, setRawMode: () => stdin });
  if (options.stdin !== undefined) stdin.end(options.stdin);
  const out: string[] = [];
  const err: string[] = [];
  const stdout = new PassThrough().on('data', (chunk) => out.push(String(chunk)));
  const stderr = new PassThrough().on('data', (chunk) => err.push(String(chunk)));
  const client: CatalogClient = {
    async dispatch(request) {
      calls.push({ name: request.name, input: request.input });
      if (request.name === 'ListDeals') return action({ items: deals, page: 1, pages: 1, total: 2 });
      return options.reply?.(request.name) ?? action({ items: [], page: 1, pages: 1, total: 0 });
    },
    async confirm(receipt, answer) {
      confirms.push({ receipt, answer });
      return ok({ kind: 'command', opId: 'op_1' });
    },
  };
  const home = mkdtempSync(path.join(tmpdir(), 'cli-main-'));
  const go = (...argv: string[]) => run({
    argv, home, pageSize: 25, rows, descriptions, positionals,
    io: { stdin, stdout, stderr }, connect: async () => ok(client),
  });
  return { go, calls, confirms, out, err, home };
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
  const { go, calls, err } = setup();
  expect(await go('questions')).toBe(1);
  expect(err.join('')).toContain('pass --deal <number or name> or run `punchlist open <deal>`');
  expect(calls.filter(({ name }) => name === 'ListQuestions')).toHaveLength(0);
});

test('open saves the deal for later commands in this program', async () => {
  const { go, calls, home } = setup();
  expect(await go('open', '2')).toBe(0);
  expect(JSON.parse(readFileSync(path.join(home, 'cli.json'), 'utf8'))).toEqual({ deal: 'd_b' });
  expect(await go('questions')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'ListQuestions', input: { deal: 'd_b' } });
});

test('deals prints every deal with its number', async () => {
  const { go, out } = setup();
  expect(await go('deals')).toBe(0);
  expect(out.join('')).toContain('number=2 id=d_b name=Project Atlas Holdings');
});

test('--approve confirms the receipt it names and dispatches nothing else', async () => {
  const { go, confirms, calls } = setup();
  expect(await go('delete', 'deals', '1', '--approve', 'R1')).toBe(0);
  expect(confirms).toEqual([{ receipt: 'R1', answer: { kind: 'approve' } }]);
  expect(calls.filter(({ name }) => name === 'DeleteDeal')).toHaveLength(0);
});

test('a big action with no terminal prints the receipt and exits 3', async () => {
  const preview = (name: string): Result<ActionOutcome> => name === 'DeleteDeal'
    ? ok({ kind: 'confirmation', receipt: 'R9', stage: 'typeDealName', affected: [] }) : action({});
  const { go, calls, out } = setup({ reply: preview });
  expect(await go('delete', 'deals', '2', '--format', 'json')).toBe(3);
  expect(calls.at(-1)).toEqual({ name: 'DeleteDeal', input: { dealId: 'd_b' } });
  expect(out.join('')).toContain('--approve R9');
});

test('at a terminal the stages are answered on the same connection, naming the deal to delete it', async () => {
  const preview = (name: string): Result<ActionOutcome> => name === 'DeleteDeal'
    ? ok({ kind: 'confirmation', receipt: 'R9', stage: 'approve', affected: [] }) : action({});
  const { go, confirms } = setup({ tty: true, stdin: 'y\nProject Atlas Holdings\ny\n', reply: preview });
  expect(await go('delete', 'deals', '2')).toBe(0);
  expect(confirms).toEqual([{ receipt: 'R9', answer: { kind: 'approve' } }]);
});

test('login reads the key from the pipe, sends it once, and prints it nowhere', async () => {
  const { go, calls, out, err, home } = setup({ stdin: 'sk-secret-123\n' });
  expect(await go('login', '--format', 'json')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'SignIn', input: { key: 'sk-secret-123' } });
  expect(out.join('') + err.join('')).not.toContain('sk-secret-123');
  for (const file of readdirSync(home)) expect(readFileSync(path.join(home, file), 'utf8')).not.toContain('sk-secret');
});

test('help prints without connecting, and an unknown command exits 2', async () => {
  const { out, err } = setup();
  const never = () => { throw new Error('connected'); };
  const io = {
    stdin: new PassThrough(),
    stdout: new PassThrough().on('data', (chunk) => out.push(String(chunk))),
    stderr: new PassThrough().on('data', (chunk) => err.push(String(chunk))),
  };
  const base = { home: '/nonexistent', pageSize: 25, rows, descriptions, positionals, io, connect: never as never };
  expect(await run({ ...base, argv: ['--help'] })).toBe(0);
  expect(await run({ ...base, argv: ['questions', '--help'] })).toBe(0);
  expect(out.join('')).toContain('Usage: punchlist questions');
  expect(await run({ ...base, argv: ['nonsense'] })).toBe(2);
  expect(err.join('')).toContain('"nonsense" is not a command');
});

test('a host that cannot be reached is reported with what to do and exit 1', async () => {
  const err: string[] = [];
  const stderr = new PassThrough().on('data', (chunk) => err.push(String(chunk)));
  const io = { stdin: new PassThrough(), stdout: new PassThrough(), stderr };
  const connect = async () => unavailable('Saved settings, a Punchlist folder and LibreOffice are required.');
  const base = { home: '/nonexistent', pageSize: 25, rows, descriptions, positionals, io, connect };
  const code = await run({ ...base, argv: ['deals'] });
  expect(code).toBe(1);
  expect(err.join('')).toContain('LibreOffice are required');
});
