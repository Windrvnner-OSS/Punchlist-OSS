import { PROVIDER } from '../../src/control';
import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { duplexPair, PassThrough, type Duplex } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';
import { processTimeout } from '../deadlines';
import { describeCatalog } from '../../src/app/catalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { run } from '../../src/cli/main';
import { POSITIONALS } from '../../src/cli/positionals';
import { stopHost } from '../../src/cli/stopHost';
import { ok, resultValue } from '../../src/domain/result';
import { connectOrStart, type HostConnection } from '../../src/host/connect';
import { resolveInstall } from '../../src/host/install';
import { publishPublicHostKey } from '../../src/host/publicHostKey';
import { connectLocal } from '../../src/host/localSocket';
import { installIdentity } from '../../src/host/ownership';
import { readFrames, WIRE_VERSION, writeFrame } from '../../src/host/socketFrames';
import { hostStopPeer } from '../../src/host/stopPeer';
import { answerAsHost } from './publicHelloHost';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

vi.mock('../../src/host/localSocket', () => ({ connectLocal: vi.fn() }));
vi.mock('../../src/control', async (original) => {
  const exports = await original<typeof import('../../src/control')>();
  return { ...exports, control: { ...exports.control, host: { ...exports.control.host, outsideAccess: true } } };
});

const sockets: Duplex[] = [];
const homes: string[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  vi.resetAllMocks();
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
}, processTimeout);

async function fixture() {
  const home = await mkdtemp(path.join(tmpdir(), 'punchlist-stop-'));
  homes.push(home);
  const install = resolveInstall({ appData: home, env: { PUNCHLIST_HOME: home } });
  const installId = await installIdentity(install);
  return { install, installId, key: await publishPublicHostKey(install, installId) };
}

function connection() {
  const [client, server] = duplexPair();
  sockets.push(client, server);
  vi.mocked(connectLocal).mockResolvedValueOnce(client);
  return server;
}

async function serveStop(server: Duplex, home: { installId: string; key: Buffer }, version: number) {
  const frames = readFrames(server);
  const hello = await answerAsHost(home.key, home.installId, server, frames, { epoch: 'old-host', version });
  expect(hello.lifecycle).toBe(true);
  const { value } = await frames.next();
  if (value?.kind !== 'request' || value.method !== 'host.stop') throw new Error('Expected host.stop');
  const stop = hostStopPeer(async () => {}, () => false);
  await stop.request(server, value);
  await stop.finish(ok(undefined));
}

test('stop stops an authenticated host reporting a different catalog version', async () => {
  const home = await fixture();
  const [result] = await Promise.all([
    stopHost(home.install, false),
    serveStop(connection(), home, WIRE_VERSION + 1),
  ]);
  expect(result).toEqual(ok({ host: 'stopped' }));
});

test('restart succeeds when another host is already listening after the drain', async () => {
  const home = await fixture();
  const stopping = serveStop(connection(), home, WIRE_VERSION);
  const server = connection();
  const replacement = answerAsHost(home.key, home.installId, server, readFrames(server), {
    epoch: 'replacement', version: WIRE_VERSION,
  });
  const [result] = await Promise.all([stopHost(home.install, true), stopping, replacement]);
  expect(result).toEqual(ok({ host: 'restarted' }));
});

test('a request-scoped wait frame prints one stderr line before the JSON reply', async () => {
  const { install, installId, key } = await fixture();
  const server = connection();
  const frames = readFrames(server);
  const ready = answerAsHost(key, installId, server, frames, { epoch: 'host', version: WIRE_VERSION });
  const output: string[] = [];
  const stderr: string[] = [];
  let caller: HostConnection | undefined;
  const code = run({
    argv: ['status', '--format', 'json'], home: install.home, pageSize: 25,
    rows: TYPED_NAMES, descriptions: describeCatalog(), positionals: POSITIONALS,
    io: {
      stdin: new PassThrough(),
      stdout: new PassThrough().on('data', (line) => output.push(String(line))),
      stderr: new PassThrough().on('data', (line) => stderr.push(String(line))),
    },
    async connect(onPause) {
      caller = resultValue(await connectOrStart(install, onPause));
      return ok(caller.catalog);
    },
  });
  try {
    await ready;
    const { value } = await frames.next();
    if (value?.kind !== 'request') throw new Error('Expected a catalog request');
    await writeFrame(server, { kind: 'waitingForSignIn', id: 'unrelated' });
    await writeFrame(server, { kind: 'waitingForSignIn', id: value.id });
    await expect.poll(() => stderr).toEqual([
      `Waiting for ${PROVIDER} sign-in. Run punchlist login in another terminal or press Ctrl-C.\n`,
    ]);
    expect(output).toEqual([]);
    await writeFrame(server, {
      kind: 'response', id: value.id, payload: { ok: true, value: { kind: 'action', data: {} } },
    });
    expect(await code).toBe(0);
    expect(JSON.parse(output.join(''))).toMatchObject({ ok: true });
  } finally {
    await caller?.close();
    server.destroy();
    await code;
  }
});
