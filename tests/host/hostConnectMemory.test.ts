import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expectOk } from '../expectOk';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair, type Duplex } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { connectOrStart } from '../../src/host/connect';
import { resolveInstall } from '../../src/host/install';
import * as localSocket from '../../src/host/localSocket';
import { installIdentity } from '../../src/host/ownership';
import { publishPublicHostKey } from '../../src/host/publicHostKey';
import { readFrames, WIRE_VERSION, writeFrame } from '../../src/host/socketFrames';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

vi.mock('../../src/control', async (importOriginal) => {
  const module = await importOriginal<typeof import('../../src/control')>();
  return { ...module, control: { ...module.control, host: { ...module.control.host, outsideAccess: true } } };
});

test('a quiet in-memory connection reports busy and is closed', async () => {
  const home = await mkdtemp(join(tmpdir(), 'punchlist-connect-memory-'));
  const [peer, remote] = duplexPair();
  const connect = vi.spyOn(localSocket, 'connectLocal').mockResolvedValue(peer);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const install = resolveInstall({ appData: home, env: {} });
    const places = vi.fn(() => ({ localPath: home }) as ReturnType<typeof install.places>);
    const result = connectOrStart({ ...install, places });
    expect((await readFrames(remote).next()).value).toMatchObject({ kind: 'publicClientHello' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await Promise.race([result, Promise.resolve('still waiting')])).toMatchObject({
      ok: false, error: { kind: 'rejected', reason: 'busy' },
    });
    expect(peer.destroyed).toBe(true);
    expect(places).toHaveBeenCalledTimes(1); // only the wedged-start lookup; no launch preflight
  } finally {
    vi.useRealTimers();
    connect.mockRestore();
    peer.destroy();
    remote.destroy();
    await rm(home, { recursive: true, force: true });
  }
}, processTimeout);

const hostHello = { kind: 'publicHostHello', version: WIRE_VERSION, epoch: 'example epoch', build: 'unbuilt' } as const;
type TestHello = typeof hostHello & { installId: string };

function responseFor(hello: TestHello, challenge: string, key: Buffer) {
  const proof = createHmac('sha256', key)
    .update(JSON.stringify([challenge, hello.version, hello.installId, hello.epoch, hello.build])).digest('hex');
  return { ...hello, proof };
}

async function withPublicProbe(
  route: (
    probe: () => {
      result: ReturnType<typeof connectOrStart>;
      peer: ReturnType<typeof duplexPair>[1];
      first: Promise<{ kind: string; challenge?: string }>;
    },
    hello: TestHello,
    key: Buffer,
  ) => Promise<void>,
  publish = true,
) {
  const home = await mkdtemp(join(tmpdir(), 'punchlist-auth-memory-'));
  const peers: Duplex[] = [];
  const install = resolveInstall({ appData: home, env: {} });
  const hello = { ...hostHello, installId: await installIdentity(install) };
  const connect = vi.spyOn(localSocket, 'connectLocal');
  const places = vi.fn(() => ({ localPath: home }) as ReturnType<typeof install.places>);
  const probe = () => {
    const [local, peer] = duplexPair();
    peers.push(local, peer);
    connect.mockResolvedValueOnce(local);
    const first = once(peer, 'data').then(([chunk]) => JSON.parse(chunk.toString()));
    return { peer, first, result: connectOrStart({ ...install, places }) };
  };
  try {
    const key = publish ? await publishPublicHostKey(install, hello.installId) : Buffer.alloc(32);
    await route(probe, hello, key);
    expect(places).not.toHaveBeenCalled();
  } finally {
    connect.mockRestore();
    for (const peer of peers) peer.destroy();
    await rm(home, { recursive: true, force: true });
  }
}

test('a legacy hello does not expose an outside catalog connection', async () => {
  await withPublicProbe(async (probe, hello) => {
    const attempt = probe();
    await attempt.first;
    attempt.peer.write(`${JSON.stringify({ ...hello, kind: 'hello' })}\n`);
    expect(await attempt.result).toMatchObject({ ok: false, error: { reason: 'unavailable' } });
  });
});

test('a matching proof admits catalog dispatch and every connection uses a fresh challenge', async () => {
  await withPublicProbe(async (probe, hello, key) => {
    const first = probe();
    const client = await first.first;
    expect(client).toMatchObject({ kind: 'publicClientHello', challenge: expect.stringMatching(/^[a-f0-9]{64}$/) });
    first.peer.write(`${JSON.stringify(responseFor(hello, client.challenge!, key))}\n`);
    const connected = await first.result;
    expectOk(connected);
    if (!connected.ok) throw new Error('Expected an authorized catalog channel.');
    const receiving = readFrames(first.peer).next();
    const description = connected.value.catalog.describe();
    const request = (await receiving).value;
    expect(request).toMatchObject({ kind: 'request', method: 'catalog.describe', payload: null });
    await writeFrame(first.peer, { kind: 'response', id: request.id, payload: { ok: true, value: [] } });
    await expect(description).resolves.toEqual({ ok: true, value: [] });
    await connected.value.close();

    const next = probe();
    const nextClient = await next.first;
    expect(nextClient.challenge).not.toBe(client.challenge);
    next.peer.write(`${JSON.stringify(responseFor(hello, client.challenge!, key))}\n`);
    expect(await next.result).toMatchObject({ ok: false, error: { reason: 'unavailable' } });

    const fresh = probe();
    const freshClient = await fresh.first;
    fresh.peer.write(JSON.stringify(responseFor(hello, freshClient.challenge!, key)) + '\n');
    const accepted = await fresh.result;
    expectOk(accepted);
    if (accepted.ok) await accepted.value.close();
  });
});

test.each(['missing proof', 'wrong proof', 'changed host epoch', 'missing local record'] as const)(
  'rejects %s before providing a catalog channel',
  async (condition) => {
    await withPublicProbe(async (probe, hello, key) => {
      const attempt = probe();
      const client = await attempt.first;
      const response = responseFor(hello, client.challenge!, key);
      const variants = {
        'missing proof': hello,
        'wrong proof': { ...response, proof: '00'.repeat(32) },
        'changed host epoch': { ...response, epoch: 'different epoch' },
        'missing local record': response,
      };
      attempt.peer.write(JSON.stringify(variants[condition]) + '\n');
      expect(await attempt.result).toMatchObject({ ok: false, error: { reason: 'unavailable' } });
    }, condition !== 'missing local record');
  },
);
