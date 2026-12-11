// @vitest-environment node
// What the program that starts the host shows when the start goes wrong (the host process lifecycle): the host's own
// output is kept in a start file and quoted, and a host that never becomes ready ends itself.
import { processDeadlines } from '../setup/processDeadlines';
import childProcess from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { render } from '../../src/cli/output';
import { once } from 'node:events';
import { wedgedStart } from '../../src/host/hostLog';
import { processRunning } from '../../src/backend/processIdentity';
import type { Plugin } from 'vite';
import { resultValue } from '../../src/domain/result';
import { saveSharedFolder } from '../../src/host/folderKeeper';
import { resolveInstall } from '../../src/host/install';
import { ownershipEndpoint } from '../../src/host/ownership';
import type { connectOrStart } from '../../src/host/connect';
import { buildHostFixture } from './buildHostFixture';
import { hostConnectFixturePlugin, ownConnectorStops } from './hostConnectBuildFixture';
import { normalizeFixtureSource, replaceFixtureSource as replace } from './fixtureSource';
import { processTimeout } from './hostLifecycleHarness';
import { forwardOwnedFork, reapAtTestEnd, signalOwnedChild, startChild } from '../processChild';

/** The start time is its five-second least here, as the hello time is in the other launch tests. */
function shortStartPlugin(): Plugin {
  return {
    name: 'short-host-start',
    enforce: 'pre',
    transform(source, id) {
      if (id.endsWith('/src/control.ts')) {
        const text = normalizeFixtureSource(source);
        return replace(text, 'hostStart: time(\n      5 * MINUTE', 'hostStart: time(\n      5 * SECOND');
      }
      if (!id.endsWith('/src/host/main.ts')) return;
      return replace(normalizeFixtureSource(source), 'lifecycle.begin();', `lifecycle.begin();
        if (process.env.PUNCHLIST_TEST_NOISE) {
          process.stderr.write('native module failed to load: libexample.so\\n');
          process.exit(3);
        }
        if (process.env.PUNCHLIST_TEST_HANG) await new Promise(() => setInterval(() => undefined, 1000));`);
    },
  };
}

function modelOutagePlugin(): Plugin {
  return {
    name: 'launch-with-model-outage',
    enforce: 'pre',
    transform(source, id) {
      if (id.endsWith('/src/host/main.ts')) {
        const access = 'const { holder, signin, renewSaved } = hostModelAccess(real, session);';
        return replace(normalizeFixtureSource(source), access, `${access}
          if (process.env.PUNCHLIST_TEST_MODEL_OUTAGE) holder.set('fixture-key');`);
      }
      if (!id.endsWith('/src/host/hostModel.ts')) return;
      return replace(normalizeFixtureSource(source), '  return service;', `
        const outage = process.env.PUNCHLIST_TEST_MODEL_OUTAGE;
        if (outage === 'hang') service.models = () => new Promise(() => {});
        if (outage === 'empty') {
          const models = service.models.bind(service);
          service.models = async () => ({ ...await models(), models: [] });
        }
        if (outage === 'refused') service.models = async () => {
          throw Object.assign(new Error('401: The saved key was refused.'), {
            provider: 'fixture', model: 'listing',
          });
        };
        if (outage === 'cap') service.models = async () => {
          throw Object.assign(new Error('Spend cap reached. Resets at 09:00 UTC.'), {
            code: 'unreachable', reason: 'quota', provider: 'fixture', model: 'listing',
          });
        };
        return service;`);
    },
  };
}

/** A drain that never ends, with a two-second model wait and a one-second stop grace. */
function stuckDrainPlugin(): Plugin {
  return {
    name: 'stuck-host-drain',
    enforce: 'pre',
    transform(source, id) {
      if (id.endsWith('/src/control.ts')) {
        const text = normalizeFixtureSource(source);
        const grace = replace(
          text, 'hostStopGrace: time(\n      30 * SECOND', 'hostStopGrace: time(\n      1 * SECOND',
        );
        const model = replace(grace, 'modelWait: time(\n      2 * MINUTE', 'modelWait: time(\n      2 * SECOND');
        return replace(model, "PCs.',\n      10 * SECOND,", "PCs.',\n      2 * SECOND,");
      }
      if (id.endsWith('/src/host/main.ts')) {
        // A start that holds the endpoint and then never finishes
        const start = 'startBackend({ install, soffice, setupMode, real, machine, holder, signin })';
        const ready = '    lifecycle.ready();';
        const hung = replace(normalizeFixtureSource(source), start,
          `(async () => {
      if (process.env.PUNCHLIST_TEST_HANG_OWNED) await new Promise(() => setInterval(() => undefined, 1000));
      if (process.env.PUNCHLIST_TEST_LINGER) {
        // A dead host's name that is not free for one more start (Windows pipe names), then free
        const marker = process.env.PUNCHLIST_TEST_LINGER;
        const { existsSync, unlinkSync } = await import('node:fs');
        if (existsSync(marker)) {
          unlinkSync(marker);
          throw Object.assign(new Error('The pipe name is still held'), { code: 'EADDRINUSE' });
        }
      }
      return ${start};
    })()`);
        return replace(hung, ready, `${ready}
    if (process.env.PUNCHLIST_TEST_REJECT) {
      setTimeout(() => void Promise.reject(new Error('test rejection text')), 500);
    }`);
      }
      if (!id.endsWith('/src/host/hostTeardown.ts')) return;
      const closing = "step('closing the folder runtime');";
      return replace(normalizeFixtureSource(source), closing, `${closing}
    if (process.env.PUNCHLIST_TEST_STUCK_DRAIN) await new Promise(() => setInterval(() => undefined, 1000));`);
    },
  };
}

let output: string;
let start: typeof connectOrStart;
const roots: string[] = [];
const processAlive = processRunning;
async function until(done: () => boolean, seconds = 60) {
  for (const end = Date.now() + seconds * 1000; !done(); await new Promise((resolve) => setTimeout(resolve, 100))) {
    if (Date.now() > end) throw new Error('waited too long');
  }
}
beforeAll(async () => {
  await fs.mkdir('out', { recursive: true });
  output = await fs.mkdtemp(path.resolve('out/host-launch-'));
  await buildHostFixture(output, [
    hostConnectFixturePlugin(true), shortStartPlugin(), stuckDrainPlugin(), modelOutagePlugin(),
  ]);
  start = (await import(/* @vite-ignore */ pathToFileURL(path.join(output, 'connect.mjs')).href)).connectOrStart;
}, processTimeout);
afterAll(async () => {
  if (output) await fs.rm(output, { recursive: true, force: true });
});
beforeEach(() => onTestFinished(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
}));

function forkObserved(
  file: string | URL, args: readonly string[], options: childProcess.ForkOptions,
  observe?: (child: childProcess.ChildProcess) => void,
) {
  return forwardOwnedFork(file, args, options, (child) => {
    reapAtTestEnd(child, 'the host launcher fixture', 'exit');
    observe?.(child);
  }, false);
}

async function fixture(
  env: Record<string, string>, observe?: (child: childProcess.ChildProcess) => void,
  findPrevious?: (pid: number) => childProcess.ChildProcess | undefined,
) {
  let launched: childProcess.ChildProcess | undefined;
  ownConnectorStops((pid) => launched?.pid === pid ? launched : findPrevious?.(pid));
  vi.spyOn(childProcess, 'fork').mockImplementation((file, args, options) => {
    launched = forkObserved(file, args ?? [], { ...options, env: { ...process.env, ...env } }, observe);
    return launched;
  });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'punchlist-launch-'));
  roots.push(root);
  const soffice = path.join(root, 'soffice');
  await fs.writeFile(soffice, '');
  const shared = path.join(root, 'shared');
  await fs.mkdir(shared);
  const install = { ...resolveInstall({ appData: root, env: {} }), soffice: () => soffice };
  saveSharedFolder(install.places().localPath, shared);
  return install;
}

/** The start mark of whichever host is starting in `localPath` (`host.starting.<pid>.json`), or its path pattern. */
const startMarks = (localPath: string) => readdirSync(localPath)
  .filter((name) => /^host\.starting\.\d+\.json$/.test(name));
const startMark = (localPath: string, pid?: number) => path.join(localPath, `host.starting.${pid ?? 'none'}.json`);
const hostLogs = (localPath: string) => readdirSync(localPath).filter((name) => /^host\.[^.]+\.log$/.test(name));

test('a host that dies before its own code runs: the failure quotes what it printed and names the folder', async () => {
  const install = await fixture({ PUNCHLIST_TEST_NOISE: '1' });
  const result = await start(install);
  expect(result.ok).toBe(false);
  const text = JSON.stringify(result);
  expect(text).toContain('native module failed to load: libexample.so');
  expect(JSON.parse(text).error.message).toContain(install.places().localPath);
  expect(hostLogs(install.places().localPath)).toHaveLength(1);
}, processTimeout);

test.each([
  ['hang', 'no answer yet'],
  ['empty', 'offers no models.'],
  ['refused', 'fixture (listing): 401: The saved key was refused.'],
  ['cap', 'Spend cap reached. Resets at 09:00 UTC.'],
])('the launcher gets a hello during a model outage (%s)', async (outage, message) => {
  const install = await fixture({ PUNCHLIST_TEST_MODEL_OUTAGE: outage });
  const connection = resultValue(await start(install));
  try {
    expect(await connection.catalog.dispatch({ name: 'ListDeals', input: {} })).toMatchObject({ ok: true });
    const status = await connection.catalog.dispatch({ name: 'AppStatus', input: {} });
    expect(status).toMatchObject({ ok: true, value: { data: {
      connection: { down: true, modelWhy: expect.stringContaining(message) },
      models: [],
    } } });
    const output = render('status', null, status, 'text');
    expect(output.code).toBe(0);
    expect(output.text).toContain(message);
    if (outage === 'cap') expect(output.text).toContain('fixture (listing)');
  } finally {
    await connection.stop();
  }
}, processTimeout);

test('a host that never becomes ready is ended at the start time, then killed, and the failure says so', async () => {
  const install = await fixture({ PUNCHLIST_TEST_HANG: '1' });
  const began = Date.now();
  const result = await start(install);
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).toContain('did not say hello');
  expect(Date.now() - began).toBeLessThan(60_000);
  const [log] = hostLogs(install.places().localPath);
  const pid = JSON.parse(readFileSync(path.join(install.places().localPath, log), 'utf8').split('\n')[0]).pid;
  await until(() => !processAlive(pid));
}, processTimeout);

test('a start whose endpoint name lingers after a host died is tried again and succeeds', async () => {
  const marker = path.join(os.tmpdir(), `punchlist-linger-${process.pid}-${Date.now()}`);
  await fs.writeFile(marker, '');
  const install = await fixture({ PUNCHLIST_TEST_LINGER: marker });
  const connection = resultValue(await start(install));
  expect(existsSync(marker)).toBe(false);
  await connection.stop();
}, processTimeout);

test('a connection closed before hello is tried again until the endpoint is free, then the host starts', async () => {
  const install = await fixture({});
  const endpoint = await ownershipEndpoint(install);
  await fs.mkdir(path.dirname(endpoint), { recursive: true, mode: 0o700 });
  // What a host that is ending (or still starting) does to a client: it accepts the connection and drops it
  const dying = createServer((peer) => peer.destroy());
  await new Promise<void>((done) => dying.listen(endpoint, done));
  setTimeout(() => dying.close(), 700);
  const connection = resultValue(await start(install));
  await connection.stop();
}, processTimeout);

test('a launcher ends a host whose start never finished and starts a working one', async () => {
  let wedged: childProcess.ChildProcess | undefined;
  const install = await fixture({}, undefined, (pid) => wedged?.pid === pid ? wedged : undefined);
  const { localPath } = install.places();
  wedged = forkObserved(path.join(output, 'host.mjs'), [install.home, install.soffice() as string], {
    execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: true,
    env: { ...process.env, PUNCHLIST_TEST_HANG_OWNED: '1' },
  });
  const exited = once(wedged, 'exit');
  await Promise.race([
    until(() => startMarks(localPath).length === 1),
    exited.then(([code, signal]) => {
      throw new Error('The wedged host exited before writing its start marker: ' + JSON.stringify({ code, signal }));
    }),
  ]);
  const file = path.join(localPath, startMarks(localPath)[0]);
  const mark = JSON.parse(readFileSync(file, 'utf8')) as { pid: number; start: string; at: string };
  const markedAt = Date.parse(mark.at);
  const least = process.platform === 'win32' ? 10_000 : 5_000;
  expect(mark.pid).toBe(wedged.pid);
  expect(wedgedStart(localPath, new Date(markedAt + least - 1), least)).toBeNull();
  expect(processAlive(mark.pid)).toBe(true);
  expect(wedgedStart(localPath, new Date(markedAt + least + 1), least)).toEqual({ pid: mark.pid, start: mark.start });
  // Give the bundled launcher the same old mark without waiting for real time to pass.
  const aged = { ...mark, at: new Date(Date.now() - processTimeout).toISOString() };
  writeFileSync(file, JSON.stringify(aged));
  const connection = resultValue(await start(install));
  await connection.close();
  await exited;
  expect(processAlive(mark.pid)).toBe(false);
  expect(startMarks(localPath)).toEqual([]);
}, processTimeout);

test('a second host that loses the endpoint leaves the wedged host\'s start mark alone', async () => {
  const install = await fixture({});
  const { localPath } = install.places();
  const spawn = (extra: Record<string, string>) => forkObserved(
    path.join(output, 'host.mjs'), [install.home, install.soffice() as string],
    { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: true, env: { ...process.env, ...extra } },
  );
  const wedged = spawn({ PUNCHLIST_TEST_HANG_OWNED: '1' });
  wedged.unref();
  await until(() => startMarks(localPath).length === 1);
  const mark = path.join(localPath, startMarks(localPath)[0]);
  const before = readFileSync(mark, 'utf8');
  const loser = spawn({});
  await new Promise((resolve) => loser.once('exit', resolve));
  expect(readFileSync(mark, 'utf8')).toBe(before);
  expect(JSON.parse(before).pid).toBe(wedged.pid);
  signalOwnedChild(wedged, 'SIGKILL');
}, processTimeout);

/** A host forked straight to a log file, as the launcher forks it, for tests that signal it themselves. */
function forkLogged(install: ReturnType<typeof resolveInstall>, env: Record<string, string>) {
  const { localPath } = install.places();
  const file = path.join(localPath, 'direct.log');
  const fd = openSync(file, 'a');
  const child = forkObserved(path.join(output, 'host.mjs'), [install.home, install.soffice() as string], {
    execArgv: [], stdio: ['ignore', fd, fd, 'ipc'], detached: true, env: { ...process.env, ...env },
  });
  closeSync(fd);
  child.unref();
  return { child, text: () => readFileSync(file, 'utf8') };
}
const exitOf = (child: childProcess.ChildProcess) => new Promise<number | null>((resolve) => {
  child.once('exit', (code) => resolve(code));
});

// Windows ends a process at SIGTERM without running its handler (Node docs): the process still ends, but there is no
// drain and no log line from it, so the log assertions below are for the platforms that deliver the signal.
const signalDrains = process.platform !== 'win32';

test('SIGTERM to a host held in its start ends it at the stop bound, the step in its log', async () => {
  const install = await fixture({});
  const { child, text } = forkLogged(install, { PUNCHLIST_TEST_HANG_OWNED: '1' });
  await until(() => startMarks(install.places().localPath).length === 1);
  signalOwnedChild(child, 'SIGTERM');
  const code = await exitOf(child);
  if (!signalDrains) return expect(processAlive(child.pid as number)).toBe(false);
  expect(code).toBe(1);
  expect(text()).toContain('"event":"stopTimeout"');
  expect(text()).toContain('starting the backend');
}, processTimeout);

test('SIGTERM to a ready host ends it, and the endpoint is free for the next host', async () => {
  let launched: childProcess.ChildProcess | undefined;
  const install = await fixture({}, (child) => { launched = child; });
  const first = resultValue(await start(install));
  const { localPath } = install.places();
  const [log] = hostLogs(localPath);
  const pid = JSON.parse(readFileSync(path.join(localPath, log), 'utf8').split('\n')[0]).pid;
  expect(launched?.pid).toBe(pid);
  signalOwnedChild(launched!, 'SIGTERM');
  await until(() => !processAlive(pid));
  if (signalDrains) expect(readFileSync(path.join(localPath, log), 'utf8')).toContain('"event":"stopped"');
  await first.close();
  const second = resultValue(await start(install));
  await second.stop();
}, processTimeout);

test('an unhandled rejection in a ready host is logged with its text and drained', async () => {
  const install = await fixture({ PUNCHLIST_TEST_REJECT: '1' });
  const connection = resultValue(await start(install));
  const { localPath } = install.places();
  const [log] = hostLogs(localPath);
  const pid = JSON.parse(readFileSync(path.join(localPath, log), 'utf8').split('\n')[0]).pid;
  await until(() => !processAlive(pid));
  const text = readFileSync(path.join(localPath, log), 'utf8');
  expect(text).toMatch(/"event":"fatal".*test rejection text/);
  expect(text).toContain('"event":"stopped"');
  await connection.close();
}, processTimeout);

test('a stale start mark naming an unrelated live process never gets that process ended', async () => {
  const install = await fixture({});
  const { localPath } = install.places();
  const bystander = startChild({
    name: 'the unrelated live process', file: process.execPath,
    args: ['-e', 'setInterval(() => undefined, 1000)'], options: { stdio: 'ignore' },
  });
  try {
    await fs.mkdir(localPath, { recursive: true });
    await fs.writeFile(startMark(localPath, bystander.pid),
      JSON.stringify({ pid: bystander.pid, at: new Date(Date.now() - 3_600_000).toISOString() }));
    const connection = resultValue(await start(install));
    await connection.stop();
    expect(processAlive(bystander.pid as number)).toBe(true);
  } finally {
    await bystander.stop('hard');
  }
}, processTimeout);


test('a fork that fails leaves no log descriptor open and says why', async () => {
  const install = await fixture({});
  vi.spyOn(childProcess, 'fork').mockImplementation(() => { throw new Error('fork refused for test'); });
  const openFiles = () => existsSync('/proc/self/fd') ? readdirSync('/proc/self/fd').length : 0; // Linux only
  const before = openFiles();
  const result = await start(install);
  expect(JSON.stringify(result)).toContain('fork refused for test');
  expect(openFiles()).toBe(before);
}, processTimeout);

test('a drain that never ends is abandoned at the stop time and stop host says it ended unconfirmed', async () => {
  const install = await fixture({ PUNCHLIST_TEST_STUCK_DRAIN: '1' });
  const connection = resultValue(await start(install));
  const stopped = await connection.stop();
  expect(stopped.ok).toBe(false);
  expect(JSON.stringify(stopped)).toContain('ended without confirming');
  expect((stopped as { error: { message: string } }).error.message).toContain(install.places().localPath);
  expect(JSON.stringify(stopped)).toContain('host.<id>.log');
  const events = hostLogs(install.places().localPath)
    .map((name) => readFileSync(path.join(install.places().localPath, name), 'utf8')).join('\n');
  expect(events).toContain('"event":"stopTimeout"');
  expect(events).toContain('closing the folder runtime');
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
