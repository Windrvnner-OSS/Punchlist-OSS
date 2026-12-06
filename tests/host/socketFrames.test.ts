import { duplexPair, PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import { handshake, readFrames, WIRE_VERSION, writeFrame } from '../../src/host/socketFrames';

const client = { kind: 'hello', version: WIRE_VERSION, installId: 'install', epoch: null } as const;
const host = { ...client, epoch: 'epoch' };

test('handshake validates install identity and returns the host epoch', async () => {
  const [peer, remote] = duplexPair();
  try {
    const frames = readFrames(peer);
    const next = { kind: 'request', id: 'discovery', method: 'catalog.describe', payload: null } as const;
    remote.write(`${JSON.stringify(host)}\n${JSON.stringify(next)}\n`);
    await expect(handshake(peer, frames, client)).resolves.toEqual(host);
    expect((await frames.next()).value).toEqual(next);
  } finally {
    peer.destroy();
    remote.destroy();
  }
});

test.each([
  ['retired GUI protocol', client, { ...host, version: 3 }],
  ['version', client, { ...host, version: WIRE_VERSION + 1 }],
  ['install ID', client, { ...host, installId: 'other' }],
  ['missing fields', client, { kind: 'hello', version: WIRE_VERSION }],
  ['client epoch', host, host],
  ['missing host epoch', client, client],
  ['empty host epoch', client, { ...host, epoch: '' }],
  ['EOF', client, null],
  ['request before hello', client, { kind: 'request', id: '1', method: 'catalog.describe', payload: null }],
] as const)('rejects handshake with %s', async (_label, local, incoming) => {
  const [peer, remote] = duplexPair();
  try {
    if (incoming) remote.write(`${JSON.stringify(incoming)}\n`);
    else remote.end();
    await expect(handshake(peer, readFrames(peer), local)).rejects.toThrow();
  } finally {
    peer.destroy();
    remote.destroy();
  }
});

test('reads split UTF-8 and coalesced envelopes', async () => {
  const peer = new PassThrough();
  const hello = host;
  const response = { kind: 'response', id: 'unicode', payload: '🙂' };
  const encoded = Buffer.from(`${JSON.stringify(response)}\n${JSON.stringify(hello)}\n`);
  const split = encoded.indexOf(Buffer.from('🙂')) + 1;
  const frames = readFrames(peer);
  const first = frames.next();
  peer.write(encoded.subarray(0, split));
  await new Promise((done) => setImmediate(done));
  peer.end(encoded.subarray(split));
  expect(await first).toEqual({ value: response, done: false });
  expect(await frames.next()).toEqual({ value: hello, done: false });
  expect((await frames.next()).done).toBe(true);
});

test.each([
  ['incomplete', '{"kind":"hello","version":1}', /Incomplete socket frame/],
  ['bad version envelope', '{"kind":"hello","version":"1"}\n', /version/],
  ['unknown method', '{"kind":"request","id":"1","method":"other","payload":null}\n', /method/],
  ['old discovery', '{"kind":"request","id":"1","method":"describe","payload":null}\n', /method/],
  ['raw service call', '{"kind":"request","id":"1","method":"call","payload":null}\n', /method/],
  ['old subscription', '{"kind":"request","id":"1","method":"on","payload":null}\n', /method/],
  ['unsolicited event', '{"kind":"event","topic":"ready","payload":null}\n', /kind/],
  ['invalid bytes', '{"kind":"response","id":"1","payload":null,"bytes":"?"}\n', /base64/],
  ['invalid UTF-8', Buffer.from([0xff, 10]), /UTF-8/i],
])('rejects %s frames', async (_label, encoded, error) => {
  const peer = new PassThrough();
  peer.end(encoded);
  await expect(readFrames(peer).next()).rejects.toThrow(error);
});

test.each([
  ['catalog.describe', null],
  ['catalog.dispatch', { name: 'DeleteQuestion', input: { dealId: 'Project Oak', questionId: 'question' } }],
  ['catalog.confirm', { receipt: 'receipt', answer: { kind: 'cancel' } }],
] as const)('correlates %s requests in socket frames', async (method, payload) => {
  const peer = new PassThrough();
  const request = { kind: 'request', method, payload, id: 'catalog request' } as const;
  await writeFrame(peer, request);
  peer.end();
  expect(await readFrames(peer).next()).toEqual({ value: request, done: false });
});

test.each([0, 4 * 1024 * 1024])('round trips a staged file with %i bytes', async (size) => {
  const [peer, remote] = duplexPair();
  const bytes = Buffer.alloc(size, 0xa7);
  const request = {
    kind: 'request', method: 'catalog.stageFile', payload: { name: 'Données été.xlsx' }, id: 'stage', bytes,
  } as const;
  try {
    const reading = readFrames(peer).next();
    await writeFrame(remote, request);
    const { value } = await reading;
    expect(value).toMatchObject({ kind: 'request', method: request.method, payload: request.payload });
    expect(Buffer.compare(value.bytes, bytes)).toBe(0);
  } finally {
    peer.destroy();
    remote.destroy();
  }
});

test('lifecycle uses the peer’s wire version without relaxing the catalog handshake', async () => {
  const [peer, remote] = duplexPair();
  const differentHost = { ...host, version: WIRE_VERSION + 1 };
  try {
    await writeFrame(remote, differentHost);
    await expect(handshake(peer, readFrames(peer), client, 'lifecycle')).resolves.toEqual(differentHost);
    expect((await readFrames(remote).next()).value).toEqual({ ...client, version: differentHost.version });
  } finally {
    peer.destroy();
    remote.destroy();
  }
});
