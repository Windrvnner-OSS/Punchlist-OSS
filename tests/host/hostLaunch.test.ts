// @vitest-environment node
// What the program that starts the host shows when the start goes wrong (the host process lifecycle): the host's own
// output is kept in a start file and quoted, and a host that never becomes ready ends itself.
import childProcess from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import type { Plugin } from 'vite';
import { resultValue } from '../../src/domain/result';
import { saveSharedFolder } from '../../src/host/folderKeeper';
import { resolveInstall } from '../../src/host/install';
import type { connectOrStart } from '../../src/host/connect';
import { buildHostFixture } from './buildHostFixture';
import { hostConnectFixturePlugin } from './hostConnectBuildFixture';
import { normalizeFixtureSource, replaceFixtureSource as replace } from './fixtureSource';
import { processTimeout } from './hostLifecycleHarness';

/** The start time is its five-second least here, as the hello time is in the other launch tests. */
function shortStartPlugin(): Plugin {
  return {
    name: 'short-host-start',
    enforce: 'pre',
    transform(source, id) {
      if (id.endsWith('/src/control.ts')) {
        const text = normalizeFixtureSource(source);
        return replace(text, 'hostStart: time(\n      2 * MINUTE', 'hostStart: time(\n      5 * SECOND');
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

/** A drain that never ends, and a stop time of eleven seconds (the least `modelWait`, ten, plus a one-second grace). */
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
        return replace(grace, 'modelWait: time(\n      2 * MINUTE', 'modelWait: time(\n      10 * SECOND');
      }
      if (id.endsWith('/src/host/main.ts')) {
        // A start that holds the endpoint and then never finishes
        const start = 'return await startBackend({ install, soffice, setupMode, real, machine, holder, signin });';
        return replace(normalizeFixtureSource(source), start,
          `if (process.env.PUNCHLIST_TEST_HANG_OWNED) await new Promise(() => setInterval(() => undefined, 1000));
    return startBackend({ install, soffice, setupMode, real, machine, holder, signin });`);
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
const realFork = childProcess.fork;
const processAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(done: () => boolean, seconds = 60) {
  for (const end = Date.now() + seconds * 1000; !done(); await new Promise((resolve) => setTimeout(resolve, 100))) {
    if (Date.now() > end) throw new Error('waited too long');
  }
}
beforeAll(async () => {
  await fs.mkdir('out', { recursive: true });
  output = await fs.mkdtemp(path.resolve('out/host-launch-'));
  await buildHostFixture(output, [hostConnectFixturePlugin(true), shortStartPlugin(), stuckDrainPlugin()]);
  start = (await import(/* @vite-ignore */ pathToFileURL(path.join(output, 'connect.mjs')).href)).connectOrStart;
}, 60_000);
afterAll(async () => {
  if (output) await fs.rm(output, { recursive: true, force: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture(env: Record<string, string>) {
  const fork = realFork;
  vi.spyOn(childProcess, 'fork').mockImplementation((file, args, options) =>
    fork(file, args, { ...options, env: { ...process.env, ...env } }));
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

const hostLogs = (localPath: string) => readdirSync(localPath).filter((name) => /^host\.[^.]+\.log$/.test(name));

test('a host that dies before its own code runs: the failure quotes what it printed and names the folder', async () => {
  const install = await fixture({ PUNCHLIST_TEST_NOISE: '1' });
  const result = await start(install);
  expect(result.ok).toBe(false);
  const text = JSON.stringify(result);
  expect(text).toContain('native module failed to load: libexample.so');
  expect(text).toContain(install.places().localPath);
  expect(hostLogs(install.places().localPath)).toHaveLength(1);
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

test('a launcher ends a host whose start never finished and starts a working one', async () => {
  const install = await fixture({});
  const { localPath } = install.places();
  const wedged = realFork(path.join(output, 'host.mjs'), [install.home, install.soffice() as string], {
    execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: true,
    env: { ...process.env, PUNCHLIST_TEST_HANG_OWNED: '1' },
  });
  wedged.unref();
  await until(() => existsSync(path.join(localPath, 'host.starting.json')));
  // Past its start time (five seconds and the one-second hello in this build) and still silent
  await new Promise((resolve) => setTimeout(resolve, 7_000));
  const connection = resultValue(await start(install));
  await connection.close();
  expect(processAlive(wedged.pid as number)).toBe(false);
  expect(existsSync(path.join(localPath, 'host.starting.json'))).toBe(false);
}, processTimeout);

test('a second host that loses the endpoint leaves the wedged host\'s start mark alone', async () => {
  const install = await fixture({});
  const { localPath } = install.places();
  const mark = path.join(localPath, 'host.starting.json');
  const spawn = (extra: Record<string, string>) => realFork(
    path.join(output, 'host.mjs'), [install.home, install.soffice() as string],
    { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: true, env: { ...process.env, ...extra } },
  );
  const wedged = spawn({ PUNCHLIST_TEST_HANG_OWNED: '1' });
  wedged.unref();
  await until(() => existsSync(mark));
  const before = readFileSync(mark, 'utf8');
  const loser = spawn({});
  await new Promise((resolve) => loser.once('exit', resolve));
  expect(readFileSync(mark, 'utf8')).toBe(before);
  expect(JSON.parse(before).pid).toBe(wedged.pid);
  process.kill(wedged.pid as number, 'SIGKILL');
}, processTimeout);

test('a drain that never ends is abandoned at the stop time and stop host says it ended unconfirmed', async () => {
  const install = await fixture({ PUNCHLIST_TEST_STUCK_DRAIN: '1' });
  const connection = resultValue(await start(install));
  const stopped = await connection.stop();
  expect(stopped.ok).toBe(false);
  expect(JSON.stringify(stopped)).toContain('ended without confirming');
  expect(JSON.stringify(stopped)).toContain(install.places().localPath);
  expect(JSON.stringify(stopped)).toContain('host.<id>.log');
  const events = hostLogs(install.places().localPath)
    .map((name) => readFileSync(path.join(install.places().localPath, name), 'utf8')).join('\n');
  expect(events).toContain('"event":"stopTimeout"');
  expect(events).toContain('closing the folder runtime');
}, processTimeout);
