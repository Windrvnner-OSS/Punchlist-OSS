import { duplexPair, PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import { handshake, readFrames, WIRE_VERSION, writeFrame } from '../../src/host/socketFrames';

test('handshake rejects a different wire version', async () => {
  const [peer, remote] = duplexPair();
  try {
    await writeFrame(remote, { kind: 'hello', version: WIRE_VERSION + 1 });
    await expect(handshake(peer, readFrames(peer))).rejects.toThrow(/wire version/i);
  } finally {
    peer.destroy();
    remote.destroy();
  }
});

test('reads split UTF-8 and coalesced envelopes', async () => {
  const peer = new PassThrough();
  const hello = { kind: 'hello', version: WIRE_VERSION };
  const event = { kind: 'event', topic: 'ready', payload: '🙂' };
  const encoded = Buffer.from(`${JSON.stringify(event)}\n${JSON.stringify(hello)}\n`);
  const split = encoded.indexOf(Buffer.from('🙂')) + 1;
  const frames = readFrames(peer);
  const first = frames.next();
  peer.write(encoded.subarray(0, split));
  await new Promise((done) => setImmediate(done));
  peer.end(encoded.subarray(split));
  expect(await first).toEqual({ value: event, done: false });
  expect(await frames.next()).toEqual({ value: hello, done: false });
  expect((await frames.next()).done).toBe(true);
});

test.each([
  ['incomplete', '{"kind":"hello","version":1}', /Incomplete socket frame/],
  ['bad version envelope', '{"kind":"hello","version":"1"}\n', /version/],
  ['unknown method', '{"kind":"request","id":"1","method":"other","payload":null}\n', /method/],
  ['invalid bytes', '{"kind":"response","id":"1","payload":null,"bytes":"?"}\n', /base64/],
  ['invalid UTF-8', Buffer.from([0xff, 10]), /UTF-8/i],
])('rejects %s frames', async (_label, encoded, error) => {
  const peer = new PassThrough();
  peer.end(encoded);
  await expect(readFrames(peer).next()).rejects.toThrow(error);
});
