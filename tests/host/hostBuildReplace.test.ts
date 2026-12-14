// @vitest-environment node
// #1958: a CLI from build Y, run against a host left running by build X (same home folder), must not be answered by X.
// Two real host builds are made, the second differing only by a trailing comment in the host's main module.
import childProcess, { type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { forwardOwnedFork, signalOwnedChild } from '../processChild';
import { processTimeout } from '../deadlines';
import { resultValue } from '../../src/domain/result';
import { resolveInstall } from '../../src/host/install';
import { saveSharedFolder } from '../../src/host/folderKeeper';
import type { connectOrStart } from '../../src/host/connect';
import { buildHostFixture } from './buildHostFixture';
import { hostConnectFixturePlugin } from './hostConnectBuildFixture';

const children: ChildProcess[] = [];
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

let output: string;
let buildX: typeof connectOrStart;
let buildY: typeof connectOrStart;

async function build(name: string, changed: boolean) {
  const outDir = path.join(output, name);
  const differs = {
    name: 'different-build',
    transform(source: string, id: string) {
      if (changed && id.endsWith('/src/host/main.ts')) return `${source}\n// a different build\n`;
    },
  };
  await buildHostFixture(outDir, [hostConnectFixturePlugin(true), differs]);
  return (await import(/* @vite-ignore */ pathToFileURL(path.join(outDir, 'connect.mjs')).href)).connectOrStart;
}

beforeAll(async () => {
  await fs.mkdir('out', { recursive: true });
  output = await fs.mkdtemp(path.resolve('out/zz1958-'));
  buildX = await build('x', false);
  buildY = await build('y', true);
}, processTimeout);

afterAll(async () => {
  // stop only the hosts this test started
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) signalOwnedChild(child, 'SIGKILL');
  }
  if (output) await fs.rm(output, { recursive: true, force: true });
}, processTimeout);

test('#1958 a host left running by another build is replaced, not attached to', async () => {
  const spawn = vi.spyOn(childProcess, 'fork').mockImplementation((file, args, options) => {
    const stdio: ('ignore' | 'pipe' | 'ipc')[] = ['ignore', 'ignore', 'pipe', 'ipc'];
    const child = forwardOwnedFork(file, args ?? [], { ...options, stdio }, undefined, false);
    children.push(child);
    return child;
  });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'punchlist-1958-'));
  const soffice = path.join(root, 'soffice');
  await fs.writeFile(soffice, '');
  const shared = path.join(root, 'shared');
  await fs.mkdir(shared);
  const install = { ...resolveInstall({ appData: root, env: {} }), soffice: () => soffice };
  saveSharedFolder(install.places().localPath, shared);

  const first = resultValue(await buildX(install));
  const launchedByX = spawn.mock.calls.map(([file]) => String(file));
  expect(launchedByX).toHaveLength(1);
  expect(launchedByX[0]).toContain(`${path.sep}x${path.sep}`);

  // the second build, same home folder, while X's host is still running
  const second = resultValue(await buildY(install));
  const launches = spawn.mock.calls.map(([file]) => String(file));
  // correct behavior: build Y's host is started (and X's host stopped), so the second command is not served by X
  expect(launches.some((file) => file.includes(`${path.sep}y${path.sep}`))).toBe(true);
  expect(second.epoch).not.toBe(first.epoch);
  await second.close();
  await first.close();
}, processTimeout);
