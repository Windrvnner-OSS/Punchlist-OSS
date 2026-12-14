// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { control } from '../../src/control';
import { connectOrStart } from '../../src/host/connect';
import { resolveInstall } from '../../src/host/install';
import * as localSocket from '../../src/host/localSocket';
import { installIdentity } from '../../src/host/ownership';
import { publishPublicHostKey } from '../../src/host/publicHostKey';
import { readFrames, WIRE_VERSION, writeFrame } from '../../src/host/socketFrames';

vi.mock('../../src/control', async (importOriginal) => {
  const module = await importOriginal<typeof import('../../src/control')>();
  return { ...module, control: { ...module.control, host: { ...module.control.host, outsideAccess: true } } };
});

const hostHello = { kind: 'publicHostHello', version: WIRE_VERSION, epoch: 'example epoch', build: 'unbuilt' } as const;
type TestHello = typeof hostHello & { installId: string };

function responseFor(hello: TestHello, challenge: string, key: Buffer) {
  const proof = createHmac('sha256', key)
    .update(JSON.stringify([challenge, hello.version, hello.installId, hello.epoch, hello.build])).digest('hex');
  return { ...hello, proof };
}


test('stop closes the client end when the host answers but never closes its pipe', async () => {
  const home = await mkdtemp(join(tmpdir(), 'punchlist-stop-close-'));
  const [local, remote] = duplexPair();
  const connect = vi.spyOn(localSocket, 'connectLocal').mockResolvedValue(local);
  try {
    const install = resolveInstall({ appData: home, env: {} });
    const hello = { ...hostHello, installId: await installIdentity(install) };
    const key = await publishPublicHostKey(install, hello.installId);
    const places = vi.fn(() => ({ localPath: home }) as ReturnType<typeof install.places>);
    const connecting = connectOrStart({ ...install, places });
    const [chunk] = await once(remote, 'data');
    const client = JSON.parse(chunk.toString()) as { challenge: string };
    remote.write(`${JSON.stringify(responseFor(hello, client.challenge, key))}\n`);
    const connected = await connecting;
    if (!connected.ok) throw new Error('Expected a catalog channel.');
    const receiving = readFrames(remote).next();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stopping = connected.value.stop();
    const { value: request } = await receiving;
    expect(request).toMatchObject({ kind: 'request', method: 'host.stop' });
    // the host first acknowledges the stop (a null payload), then answers once its endpoint is released
    await writeFrame(remote, { kind: 'response', id: request.id, payload: null });
    await writeFrame(remote, { kind: 'response', id: request.id, payload: { ok: true } });
    await vi.advanceTimersByTimeAsync(control.timings.hostHello + 1);
    expect(await stopping).toEqual({ ok: true });
    expect(local.destroyed).toBe(true);
  } finally {
    vi.useRealTimers();
    connect.mockRestore();
    local.destroy();
    remote.destroy();
    await rm(home, { recursive: true, force: true });
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
