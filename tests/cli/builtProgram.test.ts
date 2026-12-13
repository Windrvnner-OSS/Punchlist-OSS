// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { runChild, startChild } from '../processChild';
import {
  closeSync, cpSync, existsSync, mkdirSync, openSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import manifest from '../../package.json';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildCli } from '../../scripts/cli-build.mjs';
import { stopHostsUnder } from './proof/program';
import {
  buildFixture, cleanFixture, fixture, processHost, processTimeout, seed,
  registerLifecycleHostCleanup,
} from '../host/hostLifecycleHarness';

let host: string;
let program: string | undefined;

beforeAll(async () => {
  host = await buildFixture();
  mkdirSync('out', { recursive: true });
  program = mkdtempSync(path.resolve('out/cli-program-'));
  await buildCli(program, { realModel: false });
}, processTimeout);

afterAll(() => {
  cleanFixture(host);
  if (program) rmSync(program, { recursive: true, force: true });
  if (program) rmSync(`${program}-fixture-host`, { recursive: true, force: true });
}, processTimeout);

/** The built program with the fixture host's files laid over it: the CLI replaces a host from another build (#1958). */
function programWithFixtureHost(): string {
  const dir = `${program}-fixture-host`;
  cpSync(program as string, dir, { recursive: true });
  cpSync(host, dir, { recursive: true, force: true, filter: (file) => !file.endsWith('connect.mjs') });
  return dir;
}

function punchlist(home: string, ...argv: string[]) {
  return punchlistIn(program as string, home, ...argv);
}

function punchlistIn(directory: string, home: string, ...argv: string[]) {
  const file = path.join(directory, 'punchlist.mjs');
  return runChild({
    name: `the built CLI command ${argv[0]}`, file: process.execPath, args: [file, ...argv],
    options: { env: { ...process.env, PUNCHLIST_HOME: home } },
  });
}

test.each(['number', 'name', 'id'] as const)('open by %s selects the deal for later commands', async (selector) => {
  const options = fixture();
  const { dealId } = await seed(options);
  await processHost(options, undefined, {}, undefined, host);
  const name = 'Project Journal fixture';
  const references = { number: '1', name, id: dealId };

  const deals = await punchlist(options.home, 'deals', '--format', 'json');
  expect(deals.code).toBe(0);
  expect(JSON.parse(deals.stdout)).toMatchObject({
    ok: true, command: 'deals', data: { items: [{ number: 1, name, id: dealId }], total: 1 },
  });

  const opened = await punchlist(options.home, 'open', references[selector], '--format', 'json');
  expect(opened.code, opened.stderr).toBe(0);
  expect(JSON.parse(opened.stdout)).toMatchObject({
    ok: true, command: 'open', data: { opened: { name, id: dealId } },
  });
  const questions = await punchlist(options.home, 'questions', '--format', 'json');
  expect(questions.code, questions.stderr).toBe(0);
  expect(JSON.parse(questions.stdout)).toMatchObject({
    ok: true, deal: { number: 1, name, id: dealId }, data: { items: [{ text: 'Original' }] },
  });
}, processTimeout);

test('help and a mistyped command need no host and exit 0 and 2', async () => {
  const home = fixture().home;
  const help = await punchlist(home, 'questions', '--help');
  expect(help.code).toBe(0);
  expect(help.stdout).toContain('Usage: punchlist questions');
  expect((await punchlist(home, 'qestions')).code).toBe(2);
}, processTimeout);

test('a deal-scoped command with no deal chosen says how to choose one', async () => {
  const options = fixture();
  await seed(options);
  await processHost(options, undefined, {}, undefined, host);
  const result = await punchlist(options.home, 'questions');
  expect(result.code).toBe(2);
  expect(result.stderr).toContain('punchlist open <deal>');
}, processTimeout);

test('a receipt printed by one run is approved by the next, a separate process', async () => {
  const options = fixture();
  const { questionId } = await seed(options);
  await processHost(options, undefined, {}, undefined, host);
  const same = programWithFixtureHost();
  const punchlist = (...argv: string[]) => punchlistIn(same, options.home, ...argv);

  const described = await punchlist(
    'delete', 'questions', questionId, '--deal', '1', '--format', 'json',
  );
  expect(described.code).toBe(3);
  const { data } = JSON.parse(described.stdout);
  expect(data).toMatchObject({ kind: 'confirmation', affected: [{ id: questionId }] });

  const approved = await punchlist('--approve', data.receipt, '--format', 'json');
  expect(approved.code).toBe(0);
  expect(JSON.parse(approved.stdout).data).toMatchObject({ undo: { command: 'undo' } });
  const again = await punchlist('--approve', data.receipt);
  expect(again.code).toBe(1);
  expect(again.stderr).toContain('without --approve');
}, processTimeout);

/** Run the built program with a hidden-prompt answer on stdin, in a profile that has never been used. */
function punchlistWithInput(appData: string, input: string, ...argv: string[]) {
  const file = path.join(program as string, 'punchlist.mjs');
  // Point every install lookup into the fresh profile.
  const home = path.join(appData, 'Punchlist');
  const env = { ...process.env, APPDATA: appData, LOCALAPPDATA: appData, PUNCHLIST_HOME: home };
  return runChild({
    name: `the built CLI command ${argv[0]}`, file: process.execPath, args: [file, ...argv],
    options: { env }, input,
  });
}

async function seededTeamFolder() {
  const options = fixture();
  await seed(options);
  return options.folder;
}

test.each([
  { state: 'existing', total: 1 },
  { state: 'missing', total: 0 },
])('a fresh profile signs in and sets a $state team folder through the built program', async ({ state, total }) => {
  const appData = mkdtempSync(path.resolve('out/cli-fresh-'));
  const folder = state === 'existing' ? await seededTeamFolder() : path.join(appData, 'new', 'team');
  expect(existsSync(folder)).toBe(state === 'existing');
  const canary = 'sk-canary-9f3a1c7e5b2d';
  try {
    const before = await punchlistWithInput(appData, '', 'deals');
    expect(before.code).not.toBe(0);
    expect(before.stderr).toContain('punchlist team --folder');
    const login = await punchlistWithInput(appData, `${canary}\n`, 'login');
    expect(login.code, login.stderr).toBe(0);
    const team = await punchlistWithInput(appData, '', 'team', '--folder', folder);
    expect(team.code, team.stderr).toBe(0);
    expect(existsSync(folder)).toBe(true);
    const status = await punchlistWithInput(appData, '', 'status', '--format', 'json');
    expect(status.code, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ ok: true, data: { version: manifest.version } });
    for (const run of [before, login, team]) {
      expect(run.stdout + run.stderr).not.toContain(canary);
    }
    const deals = await punchlistWithInput(appData, '', 'deals', '--format', 'json');
    expect(deals.code, deals.stderr).toBe(0);
    expect(JSON.parse(deals.stdout)).toMatchObject({ ok: true, command: 'deals', data: { total } });
  } finally {
    await stopHostsUnder(appData);
    rmSync(appData, { recursive: true, force: true });
  }
}, processTimeout);

function hostBundle(dir: string) {
  return readFileSync(path.join(dir, 'host.mjs'), 'utf8');
}

function expectHostVersion(dir: string) {
  const version = hostBundle(dir).match(/^\s*(?:var|let|const) APP_VERSION = ("[^"]*");/m)?.[1];
  expect(version, dir).toBe(JSON.stringify(manifest.version));
}

test('the program host and standalone test host embed the package version', () => {
  expectHostVersion(program as string);
  expectHostVersion(host);
});

test('the shipped build selects the configured model service and the test build the stand-in', async () => {
  const shipped = mkdtempSync(path.resolve('out/cli-shipped-'));
  try {
    await buildCli(shipped);
    expect(hostBundle(shipped)).toContain('var realBuild = () => true;');
    expectHostVersion(shipped);
    expect(hostBundle(program as string)).toContain('var realBuild = () => false;');
  } finally {
    rmSync(shipped, { recursive: true, force: true });
  }
}, processTimeout);

test('version prints the build version without connecting to a host', async () => {
  const result = await punchlist(fixture().home, '--version');
  expect(result).toMatchObject({ code: 0, stdout: `${manifest.version}\n`, stderr: '' });
}, processTimeout);

/** Run the built program with its output piped into `reader`, reporting the program's own exit status. */
function throughPipe(reader: string, ...argv: string[]) {
  const file = path.join(program as string, 'punchlist.mjs');
  const script = `set -o pipefail; node "$0" "$@" | ${reader}`;
  const env = { ...process.env, PUNCHLIST_HOME: fixture().home };
  return runChild({
    name: 'the built CLI through a pipe', file: 'bash', args: ['-c', script, file, ...argv],
    options: { env, stdio: ['ignore', 'ignore', 'pipe'] },
  }).then(({ code, stderr }) => ({ code, stderr }));
}

test.skipIf(process.platform === 'win32')('a reader that closed the pipe ends the program with exit 0', async () => {
  const argv = ['deals', '--no-such-flag', '--format', 'json'];
  // the same command with a reader that stays: the program's own failure status
  expect((await throughPipe('cat >/dev/null', ...argv)).code).toBe(2);
  expect(await throughPipe('true', ...argv)).toEqual({ code: 0, stderr: '' });
}, processTimeout);

test.skipIf(process.platform === 'win32')('a full disk is one error line with the real cause and exit 1', async () => {
  const full = openSync('/dev/full', 'w');
  try {
    const result = await runChild({
      name: 'the built CLI writing to a full disk', file: process.execPath,
      args: [path.join(program!, 'punchlist.mjs'), '--version'],
      options: { env: { ...process.env, PUNCHLIST_HOME: fixture().home }, stdio: ['ignore', full, 'pipe'] },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Could not write the result to standard output: ');
    expect(result.stderr).toContain('ENOSPC');
    expect(result.stderr).not.toContain('Unhandled');
  } finally {
    closeSync(full);
  }
}, processTimeout);

test.skipIf(process.platform === 'win32')('Ctrl-C says Interrupted and exits 130', async () => {
  const appData = mkdtempSync(path.resolve('out/cli-interrupt-'));
  try {
    const home = path.join(appData, 'Punchlist');
    const terminal = path.join(appData, 'terminal.cjs');
    writeFileSync(terminal, 'process.stdin.isTTY = process.stderr.isTTY = true; process.stdin.setRawMode = () => {};');
    const file = path.join(program!, 'punchlist.mjs');
    let seen = '';
    let ready!: () => void;
    const prompt = new Promise<void>((resolve) => { ready = resolve; });
    // The preloaded terminal makes the real login prompt visible even with piped stdio.
    const child = startChild({
      name: 'the built CLI waiting for login input', file: process.execPath, args: ['-r', terminal, file, 'login'],
      options: { env: { ...process.env, PUNCHLIST_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] },
      onOutput(stream, chunk) {
        if (stream !== 'stderr') return;
        seen += chunk;
        if (seen.includes('API key: ')) ready();
      },
    });
    try {
      const waiting = await Promise.race([prompt.then(() => true), child.result.then(() => false)]);
      expect(waiting).toBe(true);
      await child.stop('sigint');
      const result = await child.result;
      expect(result.stderr).toContain('Interrupted.');
      expect(result.code).toBe(130);
    } finally {
      await child.stop('hard');
    }
  } finally {
    await stopHostsUnder(appData);
    rmSync(appData, { recursive: true, force: true });
  }
}, processTimeout);

test('--version works beside other words and flags', async () => {
  const result = await punchlist(fixture().home, 'deals', '--version', '--format', 'json');
  expect(result).toMatchObject({ code: 0, stdout: `${manifest.version}\n`, stderr: '' });
}, processTimeout);

registerLifecycleHostCleanup();
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
