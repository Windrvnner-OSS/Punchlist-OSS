import { duplexPair } from 'node:stream';
import { expect, test } from 'vitest';
import { ok } from '../../src/domain/result';
import { readFrames } from '../../src/host/socketFrames';
import { hostStopPeer } from '../../src/host/stopPeer';

test('another stop succeeds without waiting for the first stop to drain', async () => {
  const [client, server] = duplexPair();
  const [second, otherServer] = duplexPair();
  const stop = hostStopPeer(async () => {}, () => false);
  const request = { kind: 'request', method: 'host.stop', id: 'stop', payload: null } as const;
  try {
    await stop.request(server, request);
    expect((await readFrames(client).next()).value).toMatchObject({ payload: null });
    await stop.request(otherServer, request);
    expect((await readFrames(second).next()).value).toMatchObject({
      payload: { ok: true, value: 'alreadyStopping' },
    });
    await stop.finish(ok(undefined));
  } finally {
    for (const socket of [client, server, second, otherServer]) socket.destroy();
  }
});
