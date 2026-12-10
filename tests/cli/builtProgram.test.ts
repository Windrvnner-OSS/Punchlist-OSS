// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import manifest from '../../package.json';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildCli } from '../../scripts/cli-build.mjs';
import { noted } from '../../src/ports/errorNotes';
import { waitForHostsToExit } from './proof/program';
import {
  buildFixture, cleanFixture, fixture, processHost, processTimeout, seed,
} from '../host/hostLifecycleHarness';

const execute = promisify(execFile);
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
});

function punchlist(home: string, ...argv: string[]) {
  const file = path.join(program as string, 'punchlist.mjs');
  return execute('node', [file, ...argv], { env: { ...process.env, PUNCHLIST_HOME: home } })
    .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }))
    .catch((error: { code: number; stdout: string; stderr: string }) => error);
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

  const described = await punchlist(
    options.home, 'delete', 'questions', questionId, '--deal', '1', '--format', 'json',
  );
  expect(described.code).toBe(3);
  const { data } = JSON.parse(described.stdout);
  expect(data).toMatchObject({ kind: 'confirmation', affected: [{ id: questionId }] });

  const approved = await punchlist(options.home, '--approve', data.receipt, '--format', 'json');
  expect(approved.code).toBe(0);
  expect(JSON.parse(approved.stdout).data).toMatchObject({ undo: { command: 'undo' } });
  const again = await punchlist(options.home, '--approve', data.receipt);
  expect(again.code).toBe(1);
  expect(again.stderr).toContain('without --approve');
}, processTimeout);

/** Run the built program with a hidden-prompt answer on stdin, in a profile that has never been used. */
function punchlistWithInput(appData: string, input: string, ...argv: string[]) {
  const file = path.join(program as string, 'punchlist.mjs');
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    // every place the program could look for an install points into the fresh profile, never the person's own
    const home = path.join(appData, 'Punchlist');
    const env = { ...process.env, APPDATA: appData, LOCALAPPDATA: appData, PUNCHLIST_HOME: home };
    const child = spawn('node', [file, ...argv], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

/** The program starts its host and leaves it running, so a test that started one stops it by its profile folder. */
async function stopHostsStartedIn(profile: string) {
  if (process.platform === 'win32') {
    const match = `$_.CommandLine -like '*${profile}*' -and $_.ProcessId -ne $PID`;
    const stop = 'ForEach-Object { Stop-Process -Id $_.ProcessId -Force }';
    const command = `Get-CimInstance Win32_Process | Where-Object { ${match} } | ${stop}`;
    await execute('powershell', ['-NoProfile', '-Command', command]).catch((error) =>
      noted(error, 'a failure this test lets happen'),
    );
    return;
  }
  await execute('pkill', ['-f', profile]).catch((error) => noted(error, 'a failure this test lets happen'));
  await waitForHostsToExit(execute, profile);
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
    await stopHostsStartedIn(appData);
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

/** Spawn the built program, giving the test the child's real stdio. */
function spawnProgram(home: string, stdio: Parameters<typeof spawn>[2]['stdio'], ...argv: string[]) {
  const file = path.join(program as string, 'punchlist.mjs');
  return spawn('node', [file, ...argv], { env: { ...process.env, PUNCHLIST_HOME: home }, stdio });
}

function exited(child: ReturnType<typeof spawn>) {
  return new Promise<{ code: number | null; stderr: string }>((resolve) => {
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

/** Run the built program with its output piped into `reader`, reporting the program's own exit status. */
function throughPipe(reader: string, ...argv: string[]) {
  const file = path.join(program as string, 'punchlist.mjs');
  const script = `set -o pipefail; node "$0" "$@" | ${reader}`;
  const env = { ...process.env, PUNCHLIST_HOME: fixture().home };
  return exited(spawn('bash', ['-c', script, file, ...argv], { env, stdio: ['ignore', 'ignore', 'pipe'] }));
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
    const result = await exited(spawnProgram(fixture().home, ['ignore', full, 'pipe'], '--version'));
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
    const child = spawn(process.execPath, ['-r', terminal, file, 'login'], {
      env: { ...process.env, PUNCHLIST_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    // The preloaded terminal makes the real login prompt visible even with piped stdio.
    const done = exited(child);
    let seen = '';
    const prompt = 'API key: ';
    const waiting = new Promise<boolean>((resolve) => {
      child.stderr?.on('data', (chunk) => {
        seen += String(chunk);
        if (seen.includes(prompt)) resolve(true);
      });
      void done.then(() => resolve(false));
    });
    try {
      expect(await waiting).toBe(true);
      child.kill('SIGINT');
      const result = await done;
      expect(result.stderr).toContain('Interrupted.');
      expect(result.code).toBe(130);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await done;
    }
  } finally {
    await stopHostsStartedIn(appData);
    rmSync(appData, { recursive: true, force: true });
  }
}, processTimeout);

test('--version works beside other words and flags', async () => {
  const result = await punchlist(fixture().home, 'deals', '--version', '--format', 'json');
  expect(result).toMatchObject({ code: 0, stdout: `${manifest.version}\n`, stderr: '' });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
