// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Duplex } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { connectIfRunning } from '../../src/host/connect';
import { resolveInstall } from '../../src/host/install';
import { connectLocal } from '../../src/host/localSocket';
import { processTimeout } from '../deadlines';
import { readFrames, writeFrame } from '../../src/host/socketFrames';

vi.mock('../../src/control', async (load) => {
  const original = await load<typeof import('../../src/control')>();
  return { ...original, control: { ...original.control, host: { ...original.control.host, outsideAccess: true } } };
});
vi.mock('../../src/host/localSocket', async (load) => ({
  ...await load<typeof import('../../src/host/localSocket')>(),
  connectLocal: vi.fn(),
}));
vi.mock('../../src/host/publicHello', () => ({
  receivePublicHello: async () => ({ installId: 'fixture', epoch: 'fixture' }),
}));

const explicitFailure = {
  ok: false, error: { kind: 'unreachable', message: 'Cannot drain', reason: 'quota', cause: 'Provider detail' },
};

test.each([
  { scenario: 'an explicit failure', reply: explicitFailure, expected: explicitFailure },
  {
    scenario: 'an acknowledgment followed by a closed connection',
    reply: null,
    expected: {
      ok: false,
      error: {
        kind: 'rejected',
        reason: 'unavailable',
        message: expect.stringContaining(
          'ended without confirming that it stopped (The Punchlist host connection closed.)',
        ),
      },
    },
  },
])('host stop reports $scenario', async ({ reply, expected }) => {
  const home = await mkdtemp(path.join(tmpdir(), 'punchlist-stop-'));
  const [client, host] = linkedStreams();
  vi.mocked(connectLocal).mockResolvedValue(client);
  try {
    const connection = await connectIfRunning(resolveInstall({ appData: home, env: {} }));
    if (!connection?.ok) throw new Error(JSON.stringify(connection));
    const stopped = connection.value.stop();
    for await (const frame of readFrames(host, 4096)) {
      if (frame.kind !== 'request') throw new Error('Expected a stop request');
      expect(frame.method).toBe('host.stop');
      await writeFrame(host, { kind: 'response', id: frame.id, payload: reply });
      if (reply === null) client.push(null);
      expect(await stopped).toEqual(expected);
      return;
    }
    throw new Error('Connection closed before the stop request');
  } finally {
    client.destroy();
    host.destroy();
    await rm(home, { recursive: true, force: true });
  }
}, processTimeout);

function linkedStreams(): [Duplex, Duplex] {
  const client = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      host.push(chunk);
      done();
    },
  });
  const host = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      client.push(chunk);
      done();
    },
  });
  return [client, host];
}
