// @vitest-environment node
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import type { ActionOutcome, CatalogRequest } from '../../src/app/dispatchCatalog';
import { fail, invalid, notFound, ok, unavailable, type Failure, type Result } from '../../src/domain/result';
import { run } from '../../src/cli/main';
import { action, descriptions, positionals, rows, setup } from './runnerHarness';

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

test('open reports the preserved damaged selection on the command error stream', async () => {
  const { go, home, err, out } = setup();
  const original = '{"deal":';
  writeFileSync(path.join(home, 'cli.json'), original);
  expect(await go('open', '1', '--format', 'json')).toBe(0);
  const backup = readdirSync(home).find((name) => name.startsWith('cli.json.damaged-'));
  expect(backup && readFileSync(path.join(home, backup), 'utf8')).toBe(original);
  expect(err.join('')).toContain(path.join(home, backup!));
  expect(err.join('')).toContain('Unexpected end of JSON input');
  expect(JSON.parse(out.join(''))).toMatchObject({ ok: true });
});

test.each(['questions', 'delete'])('%s explains how to bypass or replace a damaged selection', async (command) => {
  const { go, home, err, wrote } = setup();
  const file = path.join(home, 'cli.json');
  const original = '{"deal":';
  writeFileSync(file, original);
  const words = command === 'questions' ? [command] : [command, 'questions', 'q_1'];
  expect(await go(...words)).toBe(1);
  expect.soft(err.join('')).toContain(file);
  expect.soft(err.join('')).toContain('Unexpected end of JSON input');
  expect.soft(err.join('')).toContain('punchlist open <deal>');
  expect.soft(err.join('')).toContain('--deal <number or name>');
  expect(wrote(command === 'questions' ? 'ListQuestions' : 'DeleteQuestion')).toHaveLength(0);
  expect(await go('questions', '--deal', '1')).toBe(0);
  expect(readFileSync(file, 'utf8')).toBe(original);
});

test('a failed open leaves the saved choice as it was, damaged or not', async () => {
  const { go, home } = setup();
  writeFileSync(path.join(home, 'cli.json'), '{"deal":17}');
  expect(await go('open', '99')).toBe(1);
  expect(readFileSync(path.join(home, 'cli.json'), 'utf8')).toBe('{"deal":17}');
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
  const { go, confirms, out, err } = setup({ tty: true, stdin: 'Project Atlas Holdings\ny\n', reply, confirm });
  expect(await go('delete', 'deals', '2')).toBe(0);
  // the question goes to stderr, so `> file` cannot hide it from the person
  expect(err.join('')).toContain('Approve? [y/N]');
  expect(out.join('')).not.toContain('Approve?');
  expect(confirms).toEqual([
    { receipt: 'R1', answer: { kind: 'typeName', name: 'Project Atlas Holdings' } },
    { receipt: 'R2', answer: { kind: 'approve' } },
  ]);
  expect(out.join('')).not.toContain('undo');
});

const isSignInStatus = (request: CatalogRequest) =>
  request.name === 'SignIn' && (request.input as { status?: boolean }).status === true;

test('login reads status before it reads an enabled key from the pipe and never prints the key', async () => {
  const fixture = setup({ stdin: 'sk-secret-123\n', reply(request) {
    if (isSignInStatus(request)) expect(fixture.stdin.readableEnded).toBe(false);
  } });
  const { go, calls, out, err, home } = fixture;
  expect(await go('login', '--format', 'json')).toBe(0);
  expect(calls).toEqual([
    { name: 'SignIn', input: { status: true } },
    { name: 'SignIn', input: { key: 'sk-secret-123' } },
  ]);
  expect(JSON.parse(out.join('')).ok).toBe(true);
  expect(out.join('') + err.join('')).not.toContain('sk-secret-123');
  for (const file of readdirSync(home)) expect(readFileSync(path.join(home, file), 'utf8')).not.toContain('sk-secret');
});

test('login never prints a refused key', async () => {
  const refused = setup({
    stdin: 'sk-secret-456\n',
    reply: ({ input }) => 'key' in (input as object)
      ? fail(invalid('The key sk-secret-456 was not accepted'))
      : undefined,
  });
  expect(await refused.go('login', '--format', 'json')).toBe(1);
  expect(refused.out.join('') + refused.err.join('')).not.toContain('sk-secret-456');
  expect(refused.out.join('')).toContain('not accepted');
});

test('login never prints a refused key, not even in the cause of the failure', async () => {
  const refused = setup({
    stdin: 'sk-secret-789\n',
    reply: ({ input }) => 'key' in (input as object)
      ? fail({ kind: 'failed', message: 'Not accepted', cause: 'HTTP 401: key sk-secret-789 is not valid' })
      : undefined,
  });
  expect(await refused.go('login', '--format', 'json')).toBe(1);
  const shown = refused.out.join('') + refused.err.join('');
  expect(shown).not.toContain('sk-secret-789');
  expect(shown).toContain('HTTP 401: key *** is not valid');
});

test.each([
  { signedIn: false, sso: true, apiKey: 'true' },
  { signedIn: false, sso: 'true', apiKey: false },
  { signedIn: false, sso: true },
  undefined,
])('login shows status without prompting for a key when given %j', async (data) => {
  const { go, calls, out, err, stdin } = setup({ stdin: 'sk-unused\n', tty: true, reply: () => action(data) });
  expect(await go('login', '--format', 'json')).toBe(0);
  expect(calls).toEqual([{ name: 'SignIn', input: { status: true } }]);
  expect(JSON.parse(out.join(''))).toMatchObject({ ok: true, command: 'login' });
  expect(JSON.parse(out.join('')).data).toEqual(data);
  expect(err.join('')).toBe('');
  expect(stdin.readableEnded).toBe(false);
});

test('login shows a status refusal without prompting', async () => {
  const { go, calls, out, err, stdin } = setup({
    stdin: 'sk-unused\n', tty: true, reply: () => fail(invalid('Sign-in status could not be read.')),
  });
  expect(await go('login', '--format', 'json')).toBe(1);
  expect(calls).toEqual([{ name: 'SignIn', input: { status: true } }]);
  expect(JSON.parse(out.join('')).error.message).toBe('Sign-in status could not be read.');
  expect(err.join('')).toBe('');
  expect(stdin.readableEnded).toBe(false);
});

test('login --status does not ask for a key even when key sign-in is enabled', async () => {
  const { go, calls, out, err, stdin } = setup({ stdin: 'sk-unused\n', tty: true });
  expect(await go('login', '--status', '--format', 'json')).toBe(0);
  expect(calls).toEqual([{ name: 'SignIn', input: { status: true } }]);
  expect(JSON.parse(out.join('')).data.apiKey).toBe(true);
  expect(err.join('')).toBe('');
  expect(stdin.readableEnded).toBe(false);
});

test('login starts account-only single sign-on without prompting for a key', async () => {
  const { go, calls, err, stdin } = setup({
    stdin: 'sk-unused\n',
    tty: true,
    reply: ({ input }) => action({ signedIn: 'sso' in (input as object), sso: true, apiKey: false }),
  });
  expect(await go('login', '--format', 'json')).toBe(0);
  expect(calls).toEqual([
    { name: 'SignIn', input: { status: true } },
    { name: 'SignIn', input: { sso: true } },
  ]);
  expect(err.join('')).not.toContain('API key:');
  expect(stdin.readableEnded).toBe(false);
});

test('login --sso starts the account sign-in and says where to go next, without reading a key', async () => {
  const link = 'https://auth.example.test/authorize?state=abc';
  const reply = () => ok({ kind: 'action' as const, data: { signedIn: false, sso: true, link } });
  const { go, calls, out, err } = setup({ stdin: '', reply });
  expect(await go('login', '--sso', '--format', 'json')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'SignIn', input: { sso: true } });
  expect(JSON.parse(out.join('')).data.link).toBe(link);
  expect(err.join('')).toContain('punchlist login --callback');
});

test('login --callback reads the pasted address from the pipe and prints it nowhere, even in a refusal', async () => {
  const address = 'http://127.0.0.1:1455/auth/callback?code=secret-code-1&state=s';
  const { go, calls, out, err } = setup({ stdin: `${address}\n` });
  expect(await go('login', '--callback', '--format', 'json')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'SignIn', input: { callback: address } });
  expect(out.join('') + err.join('')).not.toContain('secret-code-1');
  const refused = setup({
    stdin: `${address}\n`, reply: () => fail(invalid(`The address ${address} was not accepted`)),
  });
  expect(await refused.go('login', '--callback', '--format', 'json')).toBe(1);
  expect(refused.out.join('') + refused.err.join('')).not.toContain('secret-code-1');
});

test('login --logout signs out without reading a key', async () => {
  const reply = () => ok({ kind: 'action' as const, data: { signedIn: false, sso: true } });
  const { go, calls, out, err } = setup({ stdin: '', reply });
  expect(await go('login', '--logout', '--format', 'json')).toBe(0);
  expect(calls).toEqual([{ name: 'SignIn', input: { logout: true } }]);
  expect(JSON.parse(out.join('')).data.signedIn).toBe(false);
  expect(err.join('')).not.toContain('API key:');
  expect(await go('login', '--logout', '--sso')).toBe(2);
});

test('login takes one way at a time, and the address is never an argument', async () => {
  const { go, calls } = setup({ stdin: '' });
  expect(await go('login', '--sso', '--callback')).toBe(2);
  expect(await go('login', '--callback=http://x.test/?code=c')).toBe(2);
  expect(calls).toEqual([]);
});

test('what cannot be understood is a usage error and sends nothing', async () => {
  const cases = [
    ['questions', '--help', '--bogus=x'], ['deals', '--bogus=x'], ['login', '--key', 'dummy'],
    ['login', '--callback', 'not-an-argument'],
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
  expect(JSON.parse(out.join(''))).toMatchObject({
    ok: false,
    error: { code: 'notFound', message: expect.stringContaining('"nonsense" is not a command') },
  });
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
  const openLines = out.join('').split('\n').filter((line) => /^ +open\b/.test(line));
  expect(openLines).toEqual([expect.stringMatching(/^ +open <deal> +Use a deal/)]);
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

test('an unknown flag typed last is reported as unknown, with exit 2', async () => {
  const { go, err } = setup();
  expect(await go('deals', '--bogus')).toBe(2);
  expect(err.join('')).toContain('Unknown flag --bogus');
  expect(err.join('')).not.toContain('needs a value');
});

test('-format json is refused, so a script cannot silently get text', async () => {
  const { go, err, out } = setup();
  expect(await go('deals', '-format', 'json')).toBe(2);
  expect(err.join('')).toContain('-format is not a flag');
  expect(out.join('')).toBe('');
});

test('a usage mistake points to the named command\'s help, with no placeholder in the line', async () => {
  const { go, err } = setup();
  expect(await go('deals', '--bogus', 'x')).toBe(2);
  expect(err.join('')).toContain('punchlist deals --help');
  expect(err.join('')).not.toContain('<command>');
  err.length = 0;
  expect(await go('--bogus=x')).toBe(2);
  expect(err.join('')).not.toContain('<command>');
});

test('a trailing flag that another command takes is unknown to this one, not a flag needing a value', async () => {
  const { go, err } = setup();
  expect(await go('deals', '--format')).toBe(2);
  expect(err.join('')).toContain('--format needs a value');
  err.length = 0;
  expect(await go('deals', '--from')).toBe(2);
  expect(err.join('')).toContain('Unknown flag --from');
  expect(err.join('')).toContain('punchlist deals --help');
});

test('an unknown trailing flag keeps what was typed and the command, also as JSON', async () => {
  const { go, err, out } = setup();
  expect(await go('deals', '-V')).toBe(2);
  expect(err.join('')).toContain('Unknown flag -V');
  expect(await go('deals', '--format', 'json', '--from')).toBe(2);
  expect(JSON.parse(out.join('')).command).toBe('deals');
});

test('an unknown short flag given a value keeps its typed form', async () => {
  const { go, err } = setup();
  expect(await go('deals', '-V', 'x')).toBe(2);
  expect(err.join('')).toContain('Unknown flag -V.');
});

test('with stderr redirected the question is asked on stdout when that is the terminal', async () => {
  const { go, out, err, confirms } = setup({
    tty: true, stderrTty: false, stdoutTty: true, stdin: 'y\n', reply: askFirst,
    confirm: () => ok({ kind: 'canceled' }),
  });
  expect(await go('delete', 'questions', 'q_1', '--deal', '2')).toBe(0);
  expect(out.join('')).toContain('Approve? [y/N]');
  expect(err.join('')).not.toContain('Approve?');
  expect(confirms).toHaveLength(1);
});

test('with no terminal to show it on, nothing is asked: the receipt is printed and the exit is 3', async () => {
  const { go, confirms, err } = setup({
    tty: true, stderrTty: false, stdoutTty: false, stdin: 'y\n', reply: askFirst,
  });
  expect(await go('delete', 'questions', 'q_1', '--deal', '2')).toBe(3);
  expect(confirms).toHaveLength(0);
  expect(err.join('')).not.toContain('Approve?');
});

test('a deal delete with no terminal to show its questions on is refused', async () => {
  const { go, err } = setup({ tty: true, stderrTty: false, stdoutTty: false });
  expect(await go('delete', 'deals', '2')).toBe(1);
  expect(err.join('')).toContain('needs you at a terminal');
});

test('an unknown flag keeps the dashes it was typed with', async () => {
  const { go, err } = setup();
  expect(await go('deals', '--V', 'x')).toBe(2);
  expect(err.join('')).toContain('Unknown flag --V.');
  err.length = 0;
  expect(await go('deals', '-V', 'x')).toBe(2);
  expect(err.join('')).toContain('Unknown flag -V.');
});

function askFirst(request: CatalogRequest): Result<ActionOutcome> | undefined {
  return request.name === 'DeleteQuestion'
    ? ok({ kind: 'confirmation', receipt: 'R9', stage: 'approve', affected: [] }) : undefined;
}

test('an unknown flag typed before any command keeps its typed form', async () => {
  const { go, err } = setup();
  expect(await go('-V', 'x')).toBe(2);
  expect(err.join('')).toContain('Unknown flag -V.');
});

test('--approve with a short flag names the flag as typed', async () => {
  const { go, err } = setup();
  expect(await go('--approve', 'R1', '-f', 'a.pdf')).toBe(2);
  expect(err.join('')).toContain('-f does not apply');
});

test('a login key prompt that no terminal can show is refused, not asked blind', async () => {
  const { go, err, calls } = setup({ tty: true, stderrTty: false, stdoutTty: false, stdin: 'sk-x\n' });
  expect(await go('login')).toBe(2);
  expect(err.join('')).toContain('No terminal can show the prompt');
  expect(calls.some((call) => (call.input as { key?: string }).key !== undefined)).toBe(false);
});

test('a file flag on a command that reads none is named as typed', async () => {
  const { go, err } = setup();
  expect(await go('deals', '-f', 'a.pdf')).toBe(2);
  expect(err.join('')).toContain('drop -f');
});
